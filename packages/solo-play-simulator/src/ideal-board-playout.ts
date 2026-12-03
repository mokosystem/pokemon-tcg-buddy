/**
 * 理想の盤面(GLOSSARY.md)に近づく手を選ぶ、試し回し(GLOSSARY.md)の手順。探索(search-policy.ts)が候補の手を比べるときに、
 * 候補の手を行った複製をこの手順で勝敗が決まるまで進める。実際の対戦の手は探索が選び、この手順は禁止の決まりにしない
 * (Issue 77 の決定事項「理想の盤面を入力にして、開発責任者と進める(2026-11-27)」)。
 *
 * 番の中では、次の順で手を選ぶ。どれも選べなくなったら、攻撃役(GLOSSARY.md)をバトル場に出してからワザを使う。
 * 1. バトル場でだけ使える、山札を引く特性を使う
 * 2. 手札から、理想の盤面に足りないポケモンと、そのための進化のカードを場に出す
 * 3. 手札のエネルギーを、理想の盤面に書かれたワザに足りない攻撃役につける
 * 4. 手札のエネルギーをつける特性を使う
 * 5. 残りの行動(トレーナーズ、進化、特性など)を乱数で選ぶ。エネルギーをつける手、にげる手、バトル場を入れ替えるカードは
 *    ここでは選ばない
 *
 * 効果の中の選択(山札から何を手札に加えるか、何をトラッシュするか、エネルギーを誰につけるか)も、足りないものから選ぶ。
 */

import {
  chooseActiveDraw,
  holdsDrawUsableOnceActive,
} from "./active-draw-ability.ts";
import { calculateAttackDamage } from "./attack-damage.ts";
import {
  calculateOpponentAttackDamage,
  countPrizesForKnockOut,
  countPrizesForOpponentFieldDamage,
} from "./battle-style-solo-play-rules.ts";
import {
  canPlayTrainerIfInHand,
  listUsableAttacksOfActive,
} from "./card-effects.ts";
import {
  type Attack,
  CardCategory,
  type PokemonType,
} from "./card-record-schema.ts";
import {
  entersBenchFromHandByAbility,
  hasAbilityTriggeredWhenPlacedOnBench,
  listDeckSearchPicksWhenPlacedOnBench,
  listPokemonRequiredInPlayByAbilities,
} from "./card-traits.ts";
import {
  type Card,
  isBasicPokemon,
  isEnergy,
  isPokemon,
  matchesCardFilter,
} from "./cards.ts";
import { matchesPokemonFilter } from "./conditions.ts";
import {
  calculateMaxHp,
  calculateRetreatCost,
  countEmptyBenchSlots,
  listEnergyUnits,
  listOwnEnergiesWorkingAsTypes,
  type UsableAttack,
} from "./continuous-effects.ts";
import {
  type CardChoiceRequest,
  type EffectChoices,
  type EffectContext,
  firstCandidateChoices,
  type PokemonChoiceRequest,
} from "./effect-choices.ts";
import { findCardEffects } from "./effect-operations.ts";
import { advanceBattleStyleSoloPlay, type PlayingPolicy } from "./engine.ts";
import {
  type AttackEnergyShortfall,
  type IdealBoardGuide,
  isDiscardedAtEndOfOwnTurn,
  type MissingAttacker,
} from "./ideal-board-guide.ts";
import {
  type ActionOf,
  listAvailableAbilityActions,
  listAvailableActions,
  listAvailableHandActions,
  listAvailableRetreatActions,
  type PlayerAction,
  performAction,
} from "./player-actions.ts";
import { createSeededRandom } from "./random.ts";
import {
  classifyOnceInTurnKind,
  type GameState,
  type PokemonInPlay,
} from "./state.ts";

type DiscardsForDamage = NonNullable<CardChoiceRequest["discardsForDamage"]>;

/** 番の中で同じ行動を繰り返していないかの歯止め。1 つの番の行動はカードの枚数と番に 1 回の制限で有限になる。 */
const MAX_ACTIONS_PER_TURN = 200;

function hasOperation(card: Card, operations: readonly string[]): boolean {
  return findCardEffects(card, "whenPlayed").some(({ effect }) =>
    effect.steps.some(({ operation }) => operations.includes(operation))
  );
}

/** 使うとバトル場のポケモンが替わるカードか(入れ替える、場のポケモンを手札に戻す)。 */
function repositionsOwnPokemon(card: Card): boolean {
  return hasOperation(card, [
    "switchActiveWithBench",
    "returnPokemonToHand",
    "returnSelfToDeck",
  ]);
}

/** 使うときに、手札のカードをトラッシュするカードか。 */
function discardsFromHandWhenPlayed(card: Card): boolean {
  return hasOperation(card, ["discardFromHand"]);
}

/** 使うときに、手札をすべて山札に戻すカードか。 */
function shufflesHandIntoDeck(card: Card): boolean {
  return hasOperation(card, ["shuffleHandIntoDeck"]);
}

/** 使っても何も起きないトレーナーズか(対戦風の一人回しで扱わない効果だけを持つカード)。 */
function hasNoEffectWhenPlayed(card: Card): boolean {
  return (
    "cardEffects" in card.record &&
    !isEnergy(card) &&
    card.record.cardEffects.length === 0
  );
}

/** 使うとバトル場とベンチのポケモンを入れ替えるだけのカードか。 */
function onlySwitchesActive(card: Card): boolean {
  return findCardEffects(card, "whenPlayed").some(
    ({ effect }) =>
      effect.steps.length === 1 &&
      effect.steps[0]?.operation === "switchActiveWithBench"
  );
}

/** card を使うときの、山札を探して手札に加える効果の、条件と上限の並び。 */
function listDeckSearchPicks(card: Card) {
  return findCardEffects(card, "whenPlayed")
    .flatMap(({ effect }) => effect.steps)
    .flatMap((step) =>
      step.operation === "searchDeckIntoHand" ? step.picks : []
    );
}

/**
 * energy を手札からつけると、場の攻撃役のだれかが、理想の盤面に書かれたワザを、この番にバトル場で使えるようになるか
 * (canAttackFromActiveThisTurn)。
 */
function makesAttackerInPlayReadyThisTurn(
  guide: IdealBoardGuide,
  state: GameState,
  energy: Card
): boolean {
  const context = { choices: firstCandidateChoices, state };
  return guide
    .listAttackEnergyShortfalls(state)
    .some(
      ({ attackName, pokemon, unpaidCount }) =>
        unpaidCount > 0 &&
        guide.countUnpaidAfterAttaching(state, pokemon, attackName, energy) ===
          0 &&
        canAttackFromActiveThisTurn(context, pokemon)
    );
}

/**
 * この番にワザを使える攻撃役がおらず、手札のエネルギーを 1 枚つけても使えるようにならないか。手札からつけられるのは番に 1 回
 * (docs/pokemon-tcg/basic-rules.md 72 行)なので、1 枚で足りるエネルギー(1 枚で 2 個ぶん以上として働くエネルギーなど)を
 * 山札から加えられれば、この番にワザを使える。この番にもう手札からつけたときと、手札のエネルギーをつける特性を使える
 * とき(手札のエネルギーを何枚でもつけられる)は偽。
 */
function lacksEnergyForAttackOfTurn(
  guide: IdealBoardGuide,
  state: GameState
): boolean {
  if (state.hasAttachedEnergy || listReadyAttackers(guide, state).length > 0) {
    return false;
  }
  const context = { choices: firstCandidateChoices, state };
  return !(
    listAvailableAbilityActions(context).some((action) =>
      attachesEnergyFromHand(state, action)
    ) ||
    state.hand.some(
      (card) =>
        isEnergy(card) && makesAttackerInPlayReadyThisTurn(guide, state, card)
    )
  );
}

/**
 * カード card を使うと、山札から手札に加えられるカードのうち、今ほしいカードの枚数。ほしいカードは、理想の盤面に足りない
 * カード(手札に無い分)と、攻撃役のワザのために場にほしいエネルギー(countEnergiesWantedInPlay。手札のエネルギーで足りない分)と、
 * 手札のエネルギーではこの番にワザを使えないときの、つければこの番にワザを使えるエネルギー 1 枚
 * (lacksEnergyForAttackOfTurn)。山札を探して手札に加える効果だけを数える。山札とサイドのどちらにあるかは見ない。
 */
function countWantedCardsSearchedBy(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): number {
  const picks = listDeckSearchPicks(card);
  if (picks.length === 0) {
    return 0;
  }
  const wantedPieces = guide.listPiecesToAcquire(state);
  // ほしいエネルギーの枚数は、エネルギーの候補に初めて出会ったときに数える(試し回しの中で何度も呼ばれるため)
  let wantedEnergyCount: number | undefined;
  let wantsEnergyForAttackOfTurn: boolean | undefined;
  /** candidate がほしいカードなら、ほしいカードから 1 枚ぶんを除いて真を返す。 */
  const takesIfWanted = (candidate: Card): boolean => {
    const pieceIndex = wantedPieces.indexOf(candidate.name);
    if (pieceIndex >= 0) {
      wantedPieces.splice(pieceIndex, 1);
      return true;
    }
    if (!isEnergy(candidate)) {
      return false;
    }
    wantsEnergyForAttackOfTurn ??= lacksEnergyForAttackOfTurn(guide, state);
    if (
      wantsEnergyForAttackOfTurn &&
      makesAttackerInPlayReadyThisTurn(guide, state, candidate)
    ) {
      wantsEnergyForAttackOfTurn = false;
      return true;
    }
    wantedEnergyCount ??= Math.max(0, countEnergiesStillWanted(guide, state));
    if (wantedEnergyCount > 0) {
      wantedEnergyCount -= 1;
      return true;
    }
    return false;
  };
  // プレイヤーは、山札全体を見るまで、ほしいカードが山札にあるかサイドにあるかを知らない。その間は、山札の中身で
  // 使うカードを変えないように、山札とサイドから数える(探索が見えていないカードを混ぜ直すのと同じ理由)
  const unseenCards = state.listCardsPossiblyInDeck();
  let count = 0;
  for (const pick of picks) {
    let picked = 0;
    for (const candidate of unseenCards) {
      if (picked >= pick.maxCount) {
        break;
      }
      if (
        matchesCardFilter(candidate, pick.filter) &&
        takesIfWanted(candidate)
      ) {
        picked += 1;
      }
    }
    count += picked;
  }
  return count;
}

/** card の特性のうち、場で使って、手札のエネルギーを場のポケモンにつけるものの名前。 */
function listAbilitiesAttachingEnergyFromHand(card: Card): string[] {
  if (card.record.category !== CardCategory.Pokemon) {
    return [];
  }
  return card.record.abilities
    .filter(
      ({ translation }) =>
        translation?.kind === "activatedInPlay" &&
        translation.effect.steps.some(({ operation }) =>
          operation.startsWith("attachEnergyFromHand")
        )
    )
    .map(({ name }) => name);
}

/** 手札のエネルギーを場のポケモンにつける特性か。 */
function attachesEnergyFromHand(
  state: GameState,
  action: ActionOf<"useAbility">
): boolean {
  const card = state.listPokemonInPlay()[action.pokemonIndex]?.card;
  return (
    card !== undefined &&
    listAbilitiesAttachingEnergyFromHand(card).includes(action.abilityName)
  );
}

/**
 * 次の自分の番の終わりまでに、手札から場につけられるエネルギーの枚数。手札からつけられるのは番に 1 回
 * (docs/pokemon-tcg/basic-rules.md 72 行)なので、この番の残りと次の番で 2 枚まで。手札のエネルギーをつける特性を持つ
 * ポケモンが場にいれば、枚数を限らない。
 */
function countEnergiesAttachableByNextTurn(state: GameState): number {
  const hasEnergyAbility = state
    .listPokemonInPlay()
    .some(({ card }) => listAbilitiesAttachingEnergyFromHand(card).length > 0);
  if (hasEnergyAbility) {
    return Number.POSITIVE_INFINITY;
  }
  return state.hasAttachedEnergy ? 1 : 2;
}

function sumUnpaid(shortfalls: readonly AttackEnergyShortfall[]): number {
  return shortfalls.reduce((total, { unpaidCount }) => total + unpaidCount, 0);
}

/** これから場に出る攻撃役(まだ場にいない攻撃役のうち、進化の系統のポケモンが場にいるもの)と、進化させる場のポケモン。 */
interface AttackerUnderConstruction {
  readonly attackName: string;
  readonly card: Card;
  readonly pokemon: PokemonInPlay;
}

/** これから場に出る攻撃役を並べる。場のポケモン 1 匹は、攻撃役 1 匹ぶんにだけ数える。 */
function listAttackersUnderConstruction(
  guide: IdealBoardGuide,
  state: GameState
): AttackerUnderConstruction[] {
  const claimed = new Set<PokemonInPlay>();
  return guide.listMissingAttackers(state).flatMap(({ attackName, card }) => {
    const pokemon = state
      .listPokemonInPlay()
      .find(
        (candidate) =>
          !claimed.has(candidate) &&
          (card.evolvesFrom === candidate.name ||
            card.basicPokemonOfEvolutionLine === candidate.name)
      );
    if (pokemon === undefined) {
      return [];
    }
    claimed.add(pokemon);
    return [{ attackName, card, pokemon }];
  });
}

/** これから場に出る攻撃役のワザに足りないエネルギーの個数の合計。進化させるポケモンについているエネルギーは、払える分に数える。 */
function sumUnpaidOfAttackersUnderConstruction(
  guide: IdealBoardGuide,
  state: GameState
): number {
  return listAttackersUnderConstruction(guide, state).reduce(
    (total, { attackName, card, pokemon }) => {
      const unpaidCount = guide.countUnpaidIfInPlayWith(
        state,
        card,
        attackName,
        pokemon.energies
      );
      return total + (Number.isFinite(unpaidCount) ? unpaidCount : 0);
    },
    0
  );
}

/** card のワザ attackName のダメージが、トラッシュしたエネルギーの枚数で決まる形なら、その形。そうでなければ undefined。 */
function findDamagePerDiscardedEnergy(card: Card, attackName: string) {
  if (!("attacks" in card.record)) {
    return;
  }
  const damage = card.record.attacks.find(
    ({ name }) => name === attackName
  )?.damage;
  return damage?.kind === "perEnergyDiscardedFromOwnPokemon"
    ? damage
    : undefined;
}

/** 相手のバトル場のダメージに、1 枚あたり damagePerCard のダメージを count 枚ぶん足したとき、番の終わりに取れるサイドの枚数。 */
function countPrizesWithDiscards(
  state: GameState,
  damagePerCard: number,
  count: number
): number {
  return Math.min(
    countPrizesForOpponentFieldDamage(
      state.opponentFieldDamage.active + count * damagePerCard
    ),
    state.prizes.length
  );
}

/**
 * トラッシュした枚数でダメージが決まるワザで、取れるサイドが、choosableCount 枚をトラッシュしたときと同じになる、
 * いちばん少ない枚数。サイドを 1 枚も取れないときは、ダメージを持ち越すために choosableCount を返す。
 */
function countDiscardsForMostPrizes(
  state: GameState,
  damagePerCard: number,
  choosableCount: number
): number {
  const mostPrizes = countPrizesWithDiscards(
    state,
    damagePerCard,
    choosableCount
  );
  if (mostPrizes === 0) {
    return choosableCount;
  }
  let neededCount = 0;
  while (
    countPrizesWithDiscards(state, damagePerCard, neededCount) < mostPrizes
  ) {
    neededCount += 1;
  }
  return neededCount;
}

/** 自分の場のポケモンについているエネルギーのうち、types のいずれかとして働くカードの枚数。 */
function countEnergiesInPlayWorkingAs(
  state: GameState,
  types: readonly PokemonType[]
): number {
  return listOwnEnergiesWorkingAsTypes(state, types).reduce(
    (total, { energies }) => total + energies.length,
    0
  );
}

/** トラッシュした枚数でダメージが決まるワザのために、場にあとほしいエネルギーの枚数と、そのエネルギーのタイプ。 */
interface FuelShortfall {
  readonly count: number;
  readonly types: readonly PokemonType[];
}

/** デッキの枚数。場につけられるエネルギーは、これより多くならない。 */
const MOST_ENERGIES_IN_PLAY = 60;

/**
 * 攻撃役のワザのうち、トラッシュしたエネルギーの枚数でダメージが決まるもののために、場にあとほしいエネルギー。1 回の番に
 * 取れるサイドがいちばん多くなる枚数に、場のエネルギーが足りない分を数える(そのワザは、自分の場のどのポケモンについている
 * エネルギーでもトラッシュできる)。足りていれば undefined。attackers が "inPlayOrUnderConstruction" なら、場にいる
 * 攻撃役と、これから場に出る攻撃役のワザを数える(手に入れるカードを選ぶとき)。"inPlay" なら、場にいる攻撃役のワザだけを
 * 数える(場につけるとき。攻撃役が場に出る前につけたエネルギーは、つけたポケモンがきぜつすると失う)。
 */
function findFuelShortfall(
  guide: IdealBoardGuide,
  state: GameState,
  attackers:
    | "inPlay"
    | "inPlayOrUnderConstruction" = "inPlayOrUnderConstruction"
): FuelShortfall | undefined {
  const attacks = [
    ...guide
      .listAttackEnergyShortfalls(state)
      // 場につけるエネルギーは、ワザを使う前にきぜつする攻撃役のためには数えない(この番にワザを使えず、次の相手の
      // 攻撃できぜつするバトルポケモン)。つけたエネルギーは、ほかの攻撃役が自分のワザに使えない
      .filter(
        ({ pokemon, unpaidCount }) =>
          attackers !== "inPlay" ||
          unpaidCount === 0 ||
          pokemon !== state.active ||
          survivesNextOpponentAttack(state, pokemon)
      )
      .map(({ attackName, pokemon }) => ({ attackName, card: pokemon.card })),
    ...(attackers === "inPlay"
      ? []
      : listAttackersUnderConstruction(guide, state)),
  ];
  let largest: FuelShortfall | undefined;
  for (const { attackName, card } of attacks) {
    const damage = findDamagePerDiscardedEnergy(card, attackName);
    if (damage === undefined || damage.unit <= 0) {
      continue;
    }
    const count =
      countDiscardsForMostPrizes(state, damage.unit, MOST_ENERGIES_IN_PLAY) -
      countEnergiesInPlayWorkingAs(state, damage.energyTypes);
    if (count > (largest?.count ?? 0)) {
      largest = { count, types: damage.energyTypes };
    }
  }
  return largest;
}

/** エネルギー energy を自分の場のポケモンのどれかにつけると、types のいずれかとして働くか。つけてから数え、すぐ外す。 */
function worksAsEnergyOfTypes(
  state: GameState,
  energy: Card,
  types: readonly PokemonType[]
): boolean {
  const before = countEnergiesInPlayWorkingAs(state, types);
  return state.listPokemonInPlay().some((holder) => {
    holder.energies.push(energy);
    const after = countEnergiesInPlayWorkingAs(state, types);
    holder.energies.pop();
    return after > before;
  });
}

/**
 * 攻撃役のワザのために、場にあとほしいエネルギーの枚数。場の攻撃役とこれから場に出る攻撃役の、ワザに足りない個数の合計と、
 * トラッシュした枚数でダメージが決まるワザのために足りない枚数(findFuelShortfall)の、大きいほう(ワザのエネルギーは、
 * トラッシュする分にも数えられるので、足さない)。
 */
function countEnergiesWantedInPlay(
  guide: IdealBoardGuide,
  state: GameState
): number {
  return Math.max(
    sumUnpaid(guide.listAttackEnergyShortfalls(state)) +
      sumUnpaidOfAttackersUnderConstruction(guide, state),
    findFuelShortfall(guide, state)?.count ?? 0
  );
}

/**
 * 攻撃役のエネルギーの進み具合。攻撃役と、まだ場にいない攻撃役へ進化するポケモンについているエネルギーの枚数から、
 * トラッシュした枚数でダメージが決まるワザのために足りない枚数を引く。エネルギーをつける特性を使うと大きくなるかで、
 * 使う意味があるかを見る。
 */
function measureEnergyProgress(
  guide: IdealBoardGuide,
  state: GameState
): number {
  return (
    countEnergiesOnAttackers(guide, state) -
    (findFuelShortfall(guide, state, "inPlay")?.count ?? 0)
  );
}

/** 理想の盤面に書かれたワザのエネルギーが足りていて、この番にワザを使える攻撃役。 */
function listReadyAttackers(
  guide: IdealBoardGuide,
  state: GameState
): AttackEnergyShortfall[] {
  return guide
    .listAttackEnergyShortfalls(state)
    .filter(
      ({ pokemon, unpaidCount }) =>
        unpaidCount === 0 && pokemon.turnUnableToAttack !== state.turn
    );
}

/** pokemon がバトル場で次の相手の攻撃を受けても、きぜつしないか。 */
function survivesNextOpponentAttack(
  state: GameState,
  pokemon: PokemonInPlay
): boolean {
  return (
    calculateMaxHp(state, pokemon) - pokemon.damage >
    calculateOpponentAttackDamage(state.opponentTurnCount + 1)
  );
}

/**
 * pokemon が次の相手の攻撃を受けても、その次の相手の攻撃で残るかどうかが変わらないか。受ける前から次の次の攻撃で
 * 残らないポケモンは、受けても失うものが無い。
 */
function keepsLaterSurvivalAfterNextAttack(
  state: GameState,
  pokemon: PokemonInPlay
): boolean {
  const hpLeft = calculateMaxHp(state, pokemon) - pokemon.damage;
  const nextDamage = calculateOpponentAttackDamage(state.opponentTurnCount + 1);
  const laterDamage = calculateOpponentAttackDamage(
    state.opponentTurnCount + 2
  );
  return hpLeft <= laterDamage || hpLeft - nextDamage > laterDamage;
}

/**
 * pokemon をバトル場に出すと失うもの。fallsInActive は、バトル場に出たまま次の相手の攻撃できぜつするか。losesNothingInActive は、
 * いつでもベンチに下げられて、バトル場に置いたまま攻撃を受けても失うものが無いか。
 */
function measureLossInActive(
  state: GameState,
  pokemon: PokemonInPlay
): {
  readonly fallsInActive: boolean;
  readonly losesNothingInActive: boolean;
} {
  const survives = survivesNextOpponentAttack(state, pokemon);
  const retreatsForFree = calculateRetreatCost(state, pokemon) === 0;
  // 相手の番にバトル場に出したポケモンは、次の自分の番ににげれば相手の攻撃を受けない。にげるエネルギーが要ってバトル場に出たまま、
  // 次の相手の攻撃できぜつするポケモンだけが、きぜつする。自分の番にバトル場に出したポケモンは、にげる前に攻撃を受ける
  const leavesBeforeNextAttack =
    state.turnOwner === "opponent" && retreatsForFree;
  return {
    fallsInActive: !(survives || leavesBeforeNextAttack),
    losesNothingInActive:
      survives &&
      retreatsForFree &&
      keepsLaterSurvivalAfterNextAttack(state, pokemon),
  };
}

/**
 * バトル場に出たまま次の相手の攻撃できぜつするポケモン pokemon の、失うものの大きさ(小さい順に先に出す)。取られるサイドの枚数、
 * ついているエネルギーの枚数(きぜつすると、エネルギーも失う)、きぜつすると攻撃役を作れなくなるか
 * (losesMeansToBuildAttackersAsWall)の順に比べる。
 */
function rateLossOfFallingInActive(
  state: GameState,
  pokemon: PokemonInPlay
): number[] {
  return [
    countPrizesForKnockOut(pokemon.card),
    pokemon.energies.length,
    losesMeansToBuildAttackersAsWall(state, pokemon) ? 1 : 0,
  ];
}

/**
 * バトル場に出したいポケモンを、出したい順に並べる。エネルギーの足りた攻撃役(理想の盤面に近い条件が先)、あと 1 個で
 * 足りる攻撃役、の順。それ以外は、これから使う攻撃役として失えないポケモン(ideal-board-guide.ts の
 * isNeededForAttackers)を後に回す(にげるエネルギーが 0 で、攻撃を受けても、きぜつせず、その次の攻撃で残るかどうかも
 * 変わらないポケモンは除く)。次に、バトル場に出たまま次の相手の攻撃できぜつするポケモン(にげるエネルギーが要り、
 * 攻撃を受けると残らない)を後に回し、その中では失うものの小さいポケモン(rateLossOfFallingInActive)を先に選ぶ。残りは、バトル場にいると
 * 書かれたポケモン、エネルギーの多いポケモンの順に選ぶ。相手の番(バトルポケモンがきぜつした後)に出す、にげる
 * エネルギーが 0 のポケモンは、次の自分の番にベンチに下げられるので、きぜつするかでは比べない(2026-12-02 に、きぜつ
 * するかと取られるサイドだけで並べると、試し回しの手順だけの勝ちが先攻 62.2 % から 48.9 % に下がることを確かめた)。
 * 自分の番に出すポケモンは、番の終わりにバトル場にいれば次の相手の攻撃を受けるので、にげるエネルギーを見ない。
 */
function rankAsNewActive(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PokemonInPlay[]
): PokemonInPlay[] {
  const shortfalls = guide.listAttackEnergyShortfalls(state);
  const keyOf = (pokemon: PokemonInPlay): number[] => {
    const own = shortfalls.filter((entry) => entry.pokemon === pokemon);
    const ready = own.filter(({ unpaidCount }) => unpaidCount === 0);
    const closest = Math.min(
      Number.POSITIVE_INFINITY,
      ...own.map(({ unpaidCount }) => unpaidCount)
    );
    const { fallsInActive, losesNothingInActive } = measureLossInActive(
      state,
      pokemon
    );
    // あと 1 個で足りる攻撃役は、次の自分の番に手札からつければワザを使える(その前にきぜつしなければ)
    const attacksNextTurn = closest <= 1 && !fallsInActive;
    return [
      ready.length > 0 ? 0 : 1,
      -Math.max(-1, ...ready.map(({ boardIndex }) => boardIndex)),
      attacksNextTurn ? 0 : 1,
      // これから使う攻撃役として失えないポケモンは、バトル場に出して攻撃を受けると損をするなら後に回す(にげれば受けないが、
      // にげられるのは番に 1 回で、攻撃役をバトル場に出すのに使いたい)
      !attacksNextTurn &&
      guide.isNeededForAttackers(state, pokemon) &&
      !losesNothingInActive
        ? 1
        : 0,
      ...(fallsInActive
        ? [1, ...rateLossOfFallingInActive(state, pokemon)]
        : [0, 0, 0, 0]),
      guide.isWantedInActive(pokemon.name) ? 0 : 1,
      -pokemon.energies.length,
    ];
  };
  return sortByKeys(candidates, keyOf);
}

/**
 * 自分の番に、ベンチポケモン pokemon をバトル場に出すと、バトル場でだけ使える山札を引く特性を使えて、その後、エネルギーを
 * トラッシュせずににげられるか。にげるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 79 行)なので、この番にまだにげて
 * いないとき。引いた後に、バトル場に出すポケモンを、にげて選び直せる。
 */
function drawsInActiveAndLeavesForFree(
  state: GameState,
  pokemon: PokemonInPlay
): boolean {
  return (
    state.turnOwner !== "opponent" &&
    !state.hasRetreated &&
    calculateRetreatCost(state, pokemon) === 0 &&
    holdsDrawUsableOnceActive(
      { choices: firstCandidateChoices, state },
      pokemon
    )
  );
}

/**
 * カードの効果でバトル場に出すポケモンを、出したい順に並べる。エネルギーの足りた攻撃役がいなければ、バトル場に出ると山札を
 * 引けて、引いた後ににげられるポケモン(drawsInActiveAndLeavesForFree)を先に選ぶ。失うものは無く(バトル場に出すポケモンは、
 * にげて選び直せる)、引いたカードを得る。残りは rankAsNewActive の順。
 */
function rankAsNewActiveByEffect(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PokemonInPlay[]
): PokemonInPlay[] {
  const ranked = rankAsNewActive(guide, state, candidates);
  const ready = listReadyAttackers(guide, state);
  if (ready.some(({ pokemon }) => candidates.includes(pokemon))) {
    return ranked;
  }
  return sortByKeys(ranked, (pokemon) => [
    drawsInActiveAndLeavesForFree(state, pokemon) ? 0 : 1,
  ]);
}

/** 並びの順を保ったまま、キーの小さい順に並べる。キーは先頭から比べる。 */
function sortByKeys<T>(
  items: readonly T[],
  keyOf: (item: T) => readonly number[]
): T[] {
  return items
    .map((item, index) => ({ index, item, key: keyOf(item) }))
    .sort((left, right) => {
      for (let position = 0; position < left.key.length; position += 1) {
        const difference =
          (left.key[position] ?? 0) - (right.key[position] ?? 0);
        if (difference !== 0) {
          return difference;
        }
      }
      return left.index - right.index;
    })
    .map(({ item }) => item);
}

/** まだ場にいない攻撃役へ進化する、場のポケモン。 */
function listPokemonEvolvingIntoMissingAttackers(
  guide: IdealBoardGuide,
  state: GameState
): PokemonInPlay[] {
  const missingAttackers = guide.listMissingAttackers(state);
  return state
    .listPokemonInPlay()
    .filter((pokemon) =>
      missingAttackers.some(
        ({ card }) =>
          card.evolvesFrom === pokemon.name ||
          card.basicPokemonOfEvolutionLine === pokemon.name
      )
    );
}

/** エネルギーをつけたいポケモンを、つけたい順に並べる。足りない個数が少ない攻撃役から。 */
function rankAsEnergyRecipient(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PokemonInPlay[]
): PokemonInPlay[] {
  const shortfalls = guide.listAttackEnergyShortfalls(state);
  const futureAttackers = listPokemonEvolvingIntoMissingAttackers(guide, state);
  const evolvesIntoMissingAttacker = (pokemon: PokemonInPlay) =>
    futureAttackers.includes(pokemon);
  const usable = countEnergiesUsableByAttackers(guide, state);
  const keyOf = (pokemon: PokemonInPlay): number[] => {
    const own = shortfalls.filter((entry) => entry.pokemon === pokemon);
    const lacking = own.filter(({ unpaidCount }) => unpaidCount > 0);
    if (lacking.length > 0) {
      return [0, Math.min(...lacking.map(({ unpaidCount }) => unpaidCount))];
    }
    // きぜつするまでにワザに使える枚数がもうついているポケモンは、いちばん後に回す
    if (
      pokemon.energies.length >= (usable.get(pokemon) ?? 0) &&
      usable.has(pokemon)
    ) {
      return [5, 0];
    }
    if (own.length > 0) {
      return [1, 0];
    }
    // つけると特性を失うポケモンは、ほかにつける先があれば後に回す
    if (guide.keepsAbilityByStayingWithoutEnergy(pokemon)) {
      return [4, 0];
    }
    return [evolvesIntoMissingAttacker(pokemon) ? 2 : 3, 0];
  };
  return sortByKeys(candidates, keyOf);
}

/**
 * エネルギー energy が、足りない攻撃役のだれかのワザを、つけた番に使えるようにするか(makesReady)。ほしいエネルギーか
 * (isWanted。だれかのワザに足りない個数を減らすか、トラッシュした枚数でダメージが決まるワザのために足りない分になる)。
 */
function measureEnergyHelp(
  guide: IdealBoardGuide,
  state: GameState,
  energy: Card
): { readonly isWanted: boolean; readonly makesReady: boolean } {
  let makesReady = false;
  let reducesUnpaid = false;
  for (const { attackName, pokemon, unpaidCount } of guide
    .listAttackEnergyShortfalls(state)
    .filter((entry) => entry.unpaidCount > 0)) {
    const after = guide.countUnpaidAfterAttaching(
      state,
      pokemon,
      attackName,
      energy
    );
    makesReady ||= after === 0;
    reducesUnpaid ||= after < unpaidCount;
  }
  for (const { attackName, card } of guide.listMissingAttackers(state)) {
    const before = guide.countUnpaidIfInPlayWith(state, card, attackName, []);
    const after = guide.countUnpaidIfInPlayWith(state, card, attackName, [
      energy,
    ]);
    makesReady ||= after === 0;
    reducesUnpaid ||= after < before;
  }
  const fuel = findFuelShortfall(guide, state);
  const fuels =
    fuel !== undefined && worksAsEnergyOfTypes(state, energy, fuel.types);
  return { isWanted: reducesUnpaid || fuels, makesReady };
}

/**
 * 場のポケモンが 1 匹だけで、手札にベンチに出せるたねポケモンが無いか。バトルポケモンがきぜつすると場にポケモンが
 * いなくなって負ける(docs/pokemon-tcg/basic-rules.md「きぜつと勝敗」)ので、進化のカードより先に、たねポケモンを選ぶ。
 */
function needsBasicForEmptyBench(state: GameState): boolean {
  return state.bench.length === 0 && !state.hand.some(isBasicPokemon);
}

/**
 * 場のポケモンが 1 匹だけで、手札に、場に出すと理想の盤面に近づくたねポケモン(isPlayedForBoard)が無いときに、ベンチに出す
 * 手札のたねポケモン。バトルポケモンがきぜつすると場にポケモンがいなくなって負ける(docs/pokemon-tcg/basic-rules.md
 * 「きぜつと勝敗」)ので、理想の盤面に書かれていないたねポケモンでも、ベンチに出す。手札からベンチに出したときに働く特性を
 * 持つものを先に選ぶ。当たらなければ undefined。
 */
function findBasicToBenchWhenAlone(
  guide: IdealBoardGuide,
  state: GameState
): Card | undefined {
  const basics = state.hand.filter(isBasicPokemon);
  if (
    state.bench.length > 0 ||
    basics.some((card) => isPlayedForBoard(guide, state, card))
  ) {
    return undefined;
  }
  return basics.find(hasAbilityTriggeredWhenPlacedOnBench) ?? basics[0];
}

/**
 * 場のポケモンが 1 匹だけで、手札のたねポケモンが理想の盤面に近づかないもの(findBasicToBenchWhenAlone)だけのときに、ベンチを
 * 埋める手。場に出すと理想の盤面に近づくたねポケモンを、手放すものなしに山札から加えられるグッズ
 * (chooseItemSearchingWantedCards)があれば、それを先に使う。加えたたねポケモンをベンチに出せば、手札のたねポケモンで
 * ベンチの空き(5 匹まで。docs/pokemon-tcg/basic-rules.md「場」)を 1 つ使わずに済む。無ければ、手札のたねポケモンを出す。
 */
function chooseWayToFillEmptyBench(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  const { state } = context;
  const basic = findBasicToBenchWhenAlone(guide, state);
  if (basic === undefined) {
    return undefined;
  }
  const unseen = state.listCardsPossiblyInDeck();
  const searchesBasicForBoard = (card: Card): boolean =>
    listDeckSearchPicks(card).some(({ filter }) =>
      unseen.some(
        (candidate) =>
          isBasicPokemon(candidate) &&
          matchesCardFilter(candidate, filter) &&
          isPlayedForBoard(guide, state, candidate)
      )
    );
  return (
    chooseItemSearchingWantedCards(
      guide,
      state,
      listAvailableHandActions(context, searchesBasicForBoard)
    ) ??
    listAvailableActions(context, "skipRetreat").find(
      (action) => action.kind === "placeOnBench" && action.card === basic
    )
  );
}

/**
 * 場のポケモンが 1 匹だけで、手札にベンチに出せるたねポケモンが無いとき(needsBasicForEmptyBench)に、トレーナーズ card で
 * たねポケモンを手札に加えられる見込み。山札からたねポケモンを選んで加えられるなら 3、山札から引くなら 2(たねポケモンを
 * 引けるとは限らない)、山札からたねポケモンでないカードを手札に加えるなら 1(山札が減るぶん、次の番の最初にたねポケモンを
 * 引く見込みが上がる)、どれでもなければ 0。needsBasicForEmptyBench でなければ、いつも 0。たねポケモンが山札にあるか
 * サイドにあるかは見ない(countWantedCardsSearchedBy と同じ理由)。
 */
function rateChanceOfBasicForEmptyBench(state: GameState, card: Card): number {
  if (!needsBasicForEmptyBench(state)) {
    return 0;
  }
  const unseen = state.listCardsPossiblyInDeck();
  const picks = listDeckSearchPicks(card);
  const searchesBasic = picks.some(({ filter }) =>
    unseen.some(
      (basic) => isBasicPokemon(basic) && matchesCardFilter(basic, filter)
    )
  );
  if (searchesBasic) {
    return 3;
  }
  if (hasOperation(card, ["drawCards", "shuffleHandIntoDeck"])) {
    return 2;
  }
  const thinsDeck = picks.some(({ filter }) =>
    unseen.some((other) => matchesCardFilter(other, filter))
  );
  return thinsDeck ? 1 : 0;
}

/**
 * 攻撃役のワザのために場にほしいエネルギーのうち、手札のエネルギーでは足りない枚数(0 以下なら、足りている)。場にほしい
 * 枚数は、いまのワザに足りない分(countEnergiesWantedInPlay)と、攻撃役がきぜつするまでに使うワザのぶんに足りない分
 * (countEnergiesUsableByAttackers。使うたびにエネルギーをトラッシュするワザは、2 回目のぶんも要る)の、大きいほう。
 * 番の終わりに自分でトラッシュされるエネルギーは、つけても場に残らないので、手札の枚数に数えない。
 */
function countEnergiesStillWanted(
  guide: IdealBoardGuide,
  state: GameState
): number {
  let forAttacksBeforeKnockOut = 0;
  for (const [pokemon, count] of countEnergiesUsableByAttackers(guide, state)) {
    forAttacksBeforeKnockOut += Math.max(0, count - pokemon.energies.length);
  }
  const lastingEnergiesInHand = state.hand.filter(
    (card) => isEnergy(card) && !isDiscardedAtEndOfOwnTurn(card)
  ).length;
  return (
    Math.max(
      countEnergiesWantedInPlay(guide, state),
      forAttacksBeforeKnockOut
    ) - lastingEnergiesInHand
  );
}

/** エネルギー energy が、場の攻撃役のだれかの、理想の盤面に書かれたワザのエネルギーになるか(エネルギーがついていないとして数える)。 */
function paysAttackCostOfAttackerInPlay(
  guide: IdealBoardGuide,
  state: GameState,
  energy: Card
): boolean {
  return guide
    .listAttackEnergyShortfalls(state)
    .some(
      ({ attackName, pokemon }) =>
        guide.countUnpaidIfInPlayWith(state, pokemon.card, attackName, [
          energy,
        ]) < guide.countUnpaidIfInPlayWith(state, pokemon.card, attackName, [])
    );
}

/**
 * 場の攻撃役と、これから場に出る攻撃役のうち進化の道が手札にそろったもの(guide.holdsRouteInHandOf)の、ワザに足りない
 * エネルギーを、candidates から選ぶ。どちらも次の番には場にいるので、エネルギーが無いと、次の番にワザを使えない。
 * 手札のエネルギーを先に当て、残りの足りない分を、当てると足りない個数が減るエネルギーだけで 1 枚ずつ埋める(ワザの
 * エネルギーのタイプに合わないエネルギーを、数に入れない)。次の番の終わりまでに場につけられる枚数
 * (countEnergiesAttachableByNextTurn)を超える分は選ばない(エネルギーをつける特性のポケモンなど、足りないカードを先に選ぶ)。
 */
function chooseEnergiesForAttackersInPlayOrAssembled(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly Card[]
): Card[] {
  const attackers = [
    ...guide
      .listAttackEnergyShortfalls(state)
      .map(({ attackName, pokemon }) => ({
        attackName,
        card: pokemon.card,
        pokemon,
      })),
    ...listAttackersUnderConstruction(guide, state).filter(({ card }) =>
      guide.holdsRouteInHandOf(state, card)
    ),
  ].map(({ attackName, card, pokemon }) => ({
    attackName,
    card,
    energies: [...pokemon.energies],
  }));
  const assign = (energy: Card): boolean => {
    for (const { attackName, card, energies } of attackers) {
      const before = guide.countUnpaidIfInPlayWith(
        state,
        card,
        attackName,
        energies
      );
      const after = guide.countUnpaidIfInPlayWith(state, card, attackName, [
        ...energies,
        energy,
      ]);
      if (after < before) {
        energies.push(energy);
        return true;
      }
    }
    return false;
  };
  // 手札のエネルギーだけで、次の番の終わりまでにつけられる枚数に届くなら、足しても場に出せない
  let attachableCount = countEnergiesAttachableByNextTurn(state);
  for (const energy of state.hand.filter(isEnergy)) {
    if (assign(energy)) {
      attachableCount -= 1;
    }
  }
  const chosen: Card[] = [];
  for (const energy of candidates.filter(isEnergy)) {
    if (chosen.length < attachableCount && assign(energy)) {
      chosen.push(energy);
    }
  }
  return chosen;
}

/** candidates のうち、最初に手に入れるたねポケモン。足りないカード pieces にあるものを先に、無ければ候補の先頭から選ぶ。 */
function findBasicToGainFirst(
  pieces: readonly string[],
  candidates: readonly Card[]
): Card | undefined {
  const basics = candidates.filter(isBasicPokemon);
  const basicPiece = pieces.find((cardName) =>
    basics.some((card) => card.name === cardName)
  );
  return basicPiece === undefined
    ? basics[0]
    : basics.find((card) => card.name === basicPiece);
}

/**
 * 手に入れるカードを選ぶ(山札から手札に加える、手札から場に出す、など)。足りないものから選び、残りは候補の先頭から
 * 上限まで選ぶ。この番にワザを使えるようにするエネルギーが手札に無いときは、それを最初に選ぶ。次に、進化の道が手札に
 * そろった攻撃役と場の攻撃役のワザのエネルギー、理想の盤面に足りないカード、攻撃役のワザのために場にほしい残りの
 * エネルギーの順に選ぶ(pickCardsToAcquire)。手札から場に出すカードを選ぶときは、場に出すと近づくカードを選ぶ。
 */
function chooseCardsToGain(
  guide: IdealBoardGuide,
  state: GameState,
  request: CardChoiceRequest
): Card[] {
  const picker = createCardPicker(request.candidates, request.maxCount);
  if (request.candidates.every((card) => state.hand.includes(card))) {
    for (const cardName of guide.listPiecesToPlay(state)) {
      picker.take((card) => card.name === cardName);
    }
  } else {
    pickCardsToAcquire(
      guide,
      state,
      picker,
      request.candidatesOfLaterChoices ?? []
    );
  }
  // 残りは候補の先頭から上限まで選ぶ
  picker.takeUpTo(request.maxCount, () => true);
  return picker.chosen;
}

/** 候補から、条件に合うカードを 1 枚ずつ、上限 maxCount まで選んでいく道具。選んだカードは、候補の残り remaining から除く。 */
function createCardPicker(candidates: readonly Card[], maxCount: number) {
  const remaining = [...candidates];
  const chosen: Card[] = [];
  const take = (matches: (card: Card) => boolean): boolean => {
    const index = remaining.findIndex(matches);
    if (index < 0 || chosen.length >= maxCount) {
      return false;
    }
    chosen.push(...remaining.splice(index, 1));
    return true;
  };
  const takeUpTo = (count: number, matches: (card: Card) => boolean): void => {
    for (let taken = 0; taken < count; taken += 1) {
      if (!take(matches)) {
        return;
      }
    }
  };
  return { chosen, remaining, take, takeUpTo };
}

/** 加えるカードの候補 candidates と、同じ効果の後の選択で候補になるカード laterCandidates。 */
interface CandidatesToAcquire {
  readonly candidates: readonly Card[];
  readonly laterCandidates: readonly Card[];
}

/**
 * たねポケモン basic から進化させる道が、もうあるか。basic か、basic から進化して攻撃役になる前のポケモンが場にいるとき、
 * basic が手札にあるとき、手札のカードで basic を山札から加えられるとき。
 */
function hasWayToStartEvolvingFrom(
  guide: IdealBoardGuide,
  state: GameState,
  basic: Card
): boolean {
  return (
    state.countInHand(basic.name) > 0 ||
    state.hand.some((handCard) =>
      listDeckSearchPicks(handCard).some(({ filter }) =>
        matchesCardFilter(basic, filter)
      )
    ) ||
    state
      .listPokemonInPlay()
      .some(
        ({ card }) =>
          (card.name === basic.name ||
            card.evolvesFrom === basic.name ||
            card.basicPokemonOfEvolutionLine === basic.name) &&
          guide.findAttackNameOf(card.name) === undefined
      )
  );
}

/**
 * たねポケモン basic が進化先 evolutions まで進化し終えるまでの相手の攻撃を、ほかのポケモンが受けきれるか。場に出た番と
 * 進化した番には進化できない(docs/pokemon-tcg/basic-rules.md 77 行)ので、進化 1 回につき相手の攻撃を 1 回受ける。
 * バトルポケモンがきぜつしたら、攻撃役の進化の系統でないベンチポケモンを、残りの HP の多い順にバトル場に出して、続きを
 * 受ける(バトルポケモンがきぜつしたら、ベンチポケモンをバトル場に出す。docs/pokemon-tcg/basic-rules.md 92 行)。
 * 受けるポケモンがいなくなれば、進化の途中のポケモンがバトル場に出るので、受けきれない。
 */
function othersTakeAttacksUntilEvolved(
  guide: IdealBoardGuide,
  state: GameState,
  basic: Card,
  evolutions: readonly Card[]
): boolean {
  const { active } = state;
  if (active === undefined) {
    return false;
  }
  const measureHpLeft = (pokemon: PokemonInPlay): number =>
    calculateMaxHp(state, pokemon) - pokemon.damage;
  const spares = state.bench
    .filter((pokemon) => !guide.isAttackerLinePokemon(state, pokemon.name))
    .map(measureHpLeft)
    .sort((left, right) => right - left);
  let attacksLeft = evolutions.some(
    (evolution) => evolution.basicPokemonOfEvolutionLine === basic.name
  )
    ? 2
    : 1;
  let ordinal = state.opponentTurnCount + 1;
  for (const hpLeft of [measureHpLeft(active), ...spares]) {
    const survived = countOpponentAttacksSurvived(hpLeft, ordinal);
    if (survived >= attacksLeft) {
      return true;
    }
    // きぜつした攻撃までを受けた。続きは、次のポケモンが受ける
    attacksLeft -= survived + 1;
    ordinal += survived + 1;
  }
  return false;
}

/**
 * たねポケモン basic を、同じ効果の後の選択 laterCandidates で加える進化先と組にして、攻撃役の進化の系統でないポケモンより
 * 先に加えるか。次のすべてに当たるとき。
 * - basic は、まだ作ろうとする攻撃役へ進化していくたねポケモンで、後の選択でその進化先を加えられる
 * - basic から進化させる道が、まだ無い(hasWayToStartEvolvingFrom)。basic を加えなければ、後の選択で加えた進化先は、
 *   進化元がいないので手札に残ったままになる
 * - basic が進化し終えるまでの相手の攻撃を、場のほかのポケモンが受けきれる(othersTakeAttacksUntilEvolved)。受けきれない
 *   ときは、進化の途中のポケモンがバトル場に出てきぜつするので、相手の攻撃を受けるポケモンや山札を引くポケモンを先に加える
 */
function pairsBasicWithLaterEvolution(
  guide: IdealBoardGuide,
  state: GameState,
  basic: Card,
  laterCandidates: readonly Card[]
): boolean {
  return (
    isBasicPokemon(basic) &&
    guide.isAttackerLinePokemon(state, basic.name) &&
    guide.findAttackNameOf(basic.name) === undefined &&
    laterCandidates.some((later) => later.evolvesFrom === basic.name) &&
    !hasWayToStartEvolvingFrom(guide, state, basic) &&
    othersTakeAttacksUntilEvolved(guide, state, basic, [
      ...laterCandidates,
      ...state.hand,
    ])
  );
}

/** 候補 candidates のうち、場のポケモンがまだ満たしていない特性の条件を、card が場に出るとすべて満たすカードの名前。 */
function listNamesWorkingOnceInPlay(
  state: GameState,
  card: Card,
  candidates: readonly Card[]
): string[] {
  const worksOnceInPlay = (candidate: Card): boolean => {
    const awaited = listPokemonRequiredInPlayByAbilities(candidate).filter(
      (filter) =>
        !state
          .listPokemonInPlay()
          .some((pokemon) => matchesPokemonFilter(state, pokemon, filter))
    );
    return (
      awaited.length > 0 &&
      awaited.every((filter) => matchesCardFilter(card, filter))
    );
  };
  return [
    ...new Set(candidates.filter(worksOnceInPlay).map(({ name }) => name)),
  ];
}

/**
 * 特性を使うのに要るポケモンがまだ場にいない足りないカード(pieces のうち、候補 candidates にあるもの)と、そのポケモンに
 * あたる攻撃役のうち、同じ効果で加えれば、この番に場のポケモンを進化させて場に出せるものの名前。攻撃役、その攻撃役が
 * 場に出ると特性を使えるようになるカード(listNamesWorkingOnceInPlay)の順に並べる。攻撃役を後の選択で加える
 * (laterCandidates にある)なら、攻撃役の名前は並べない。攻撃役を待っているカードが無ければ、何も並べない(攻撃役を
 * 先に加える理由が、待っているカードを働かせることにあるため)。
 */
function listAwaitedAttackersToEvolveNowWithFollowers(
  guide: IdealBoardGuide,
  state: GameState,
  pieces: readonly string[],
  { candidates, laterCandidates }: CandidatesToAcquire
): string[] {
  const names = new Set<string>();
  for (const cardName of new Set(pieces)) {
    const card = [...candidates, ...laterCandidates].find(
      (candidate) => candidate.name === cardName
    );
    if (
      card === undefined ||
      guide.findAttackNameOf(cardName) === undefined ||
      !state
        .listPokemonInPlay()
        .some((pokemon) => state.canEvolve(pokemon, card))
    ) {
      continue;
    }
    const followers = listNamesWorkingOnceInPlay(
      state,
      card,
      candidates
    ).filter((name) => pieces.includes(name) && !names.has(name));
    if (followers.length > 0 && candidates.includes(card)) {
      names.add(cardName);
    }
    for (const name of followers) {
      names.add(name);
    }
  }
  return [...names];
}

/**
 * 足りないカードの名前 pieces を、候補 candidates から加える順に並べ直す。特性を使うのに要る攻撃役がまだ場にいない
 * カードと、同じ効果で加えてこの番に場に出せるその攻撃役(listAwaitedAttackersToEvolveNowWithFollowers)を、いちばん先に
 * 並べる(攻撃役がこの番に場に出るなら、そのカードは後回しにしなくても、この番から働くため)。続けて、同じ効果の後の
 * 選択で加える進化先と組にするたねポケモン(pairsBasicWithLaterEvolution)を、攻撃役の進化の系統でないポケモンより先に
 * 並べる。ほかの順は変えない。
 */
function orderPiecesToAcquire(
  guide: IdealBoardGuide,
  state: GameState,
  piecesInGuideOrder: readonly string[],
  { candidates, laterCandidates }: CandidatesToAcquire
): string[] {
  const first = listAwaitedAttackersToEvolveNowWithFollowers(
    guide,
    state,
    piecesInGuideOrder,
    { candidates, laterCandidates }
  );
  const rest = [...piecesInGuideOrder];
  for (const cardName of first) {
    rest.splice(rest.indexOf(cardName), 1);
  }
  const pieces = [...first, ...rest];
  const findPokemon = (cardName: string): Card | undefined =>
    candidates.find((card) => card.name === cardName && isPokemon(card));
  const isOutsideAttackerLine = (cardName: string): boolean =>
    findPokemon(cardName) !== undefined &&
    !guide.isAttackerLinePokemon(state, cardName);
  const pairsWithLaterEvolution = (cardName: string): boolean => {
    const card = findPokemon(cardName);
    return (
      card !== undefined &&
      pairsBasicWithLaterEvolution(guide, state, card, laterCandidates)
    );
  };
  const ordered: string[] = [];
  for (const cardName of pieces) {
    const index = pairsWithLaterEvolution(cardName)
      ? ordered.findIndex(isOutsideAttackerLine)
      : -1;
    if (index < 0) {
      ordered.push(cardName);
    } else {
      ordered.splice(index, 0, cardName);
    }
  }
  return ordered;
}

/** 手札に無いカードを手に入れるときの、chooseCardsToGain の選ぶ順(足りないものまで。残りは呼び出し元が選ぶ)。 */
function pickCardsToAcquire(
  guide: IdealBoardGuide,
  state: GameState,
  picker: ReturnType<typeof createCardPicker>,
  laterCandidates: readonly Card[]
): void {
  const energyKinds = [...new Set(picker.remaining.filter(isEnergy))];
  const helps = new Map(
    energyKinds.map((energy) => [
      energy,
      measureEnergyHelp(guide, state, energy),
    ])
  );
  const handMakesReady = state.hand.some(
    (card) => isEnergy(card) && measureEnergyHelp(guide, state, card).makesReady
  );
  if (!handMakesReady) {
    picker.take((card) => helps.get(card)?.makesReady === true);
  }
  picker.take((card) =>
    fetchesSupporterSearchingEnergyShortOfAttack(guide, state, card)
  );
  // 場の攻撃役と、進化の道が手札にそろった攻撃役は、次の番に場にいる。そのワザのエネルギーを、後の攻撃役のカードより先に選ぶ
  for (const energy of chooseEnergiesForAttackersInPlayOrAssembled(
    guide,
    state,
    picker.remaining
  )) {
    picker.take((card) => card === energy);
  }
  const pieces = orderPiecesToAcquire(
    guide,
    state,
    guide.listPiecesToAcquire(state),
    { candidates: picker.remaining, laterCandidates }
  );
  if (needsBasicForEmptyBench(state)) {
    const basic = findBasicToGainFirst(pieces, picker.remaining);
    picker.take((card) => card === basic);
  }
  for (const cardName of pieces) {
    picker.take((card) => card.name === cardName);
  }
  picker.takeUpTo(
    countEnergiesStillWanted(guide, state),
    (card) =>
      helps.get(card)?.isWanted === true ||
      (isEnergy(card) && paysAttackCostOfAttackerInPlay(guide, state, card))
  );
  // サポートは、足りないカードを山札からいちばん多く加えられるものを選ぶ(並べ方は rankSupporter)。使っても何も起きない
  // サポートは選ばない
  const [supporter] = sortByKeys(
    picker.remaining.filter(
      (card) =>
        classifyOnceInTurnKind(card) === "supporter" &&
        !hasNoEffectWhenPlayed(card)
    ),
    (card) => rankSupporter(guide, state, card)
  );
  picker.take((card) => card === supporter);
}

/** この番にワザを使える攻撃役 pokemon と、それをバトル場に出す手 way(バトルポケモンなら無い)。 */
interface ReadyAttackerWithWay {
  readonly pokemon: PokemonInPlay;
  readonly way: PlayerAction | undefined;
}

/** 手札のカードを残したい度合い。大きいほど残したい。 */
const KEEP_VALUE = {
  boardPiece: 7,
  drawsCards: 2,
  other: 1,
  // ほしいカードを 2 枚以上加えられるカードは、ほしいエネルギー 1 枚(wantedEnergy)より残す。手放すと、加えられた枚数ぶんを失う
  searchesSeveralWantedCards: 5.5,
  searchesWantedCards: 3,
  spareAttackerLinePokemon: 4,
  unneededPokemon: 0,
  wantedEnergy: 5,
  wayToActive: 6,
} as const;

/**
 * 手札のカード cards のうち、この番にまだ使えるサポートで、足りないカードを山札からいちばん多く加えられるもの。サポートは
 * 番に 1 枚使える(docs/pokemon-tcg/basic-rules.md 75 行)ので、この番に使う。1 枚も加えられなければ undefined。
 */
function findSupporterToPlayThisTurn(
  guide: IdealBoardGuide,
  state: GameState,
  cards: readonly Card[]
): Card | undefined {
  const [best] = sortByKeys(
    cards.filter(
      (card) =>
        classifyOnceInTurnKind(card) === "supporter" &&
        canPlayTrainerIfInHand({ choices: firstCandidateChoices, state }, card)
    ),
    (card) => rankSupporter(guide, state, card)
  );
  return best !== undefined &&
    countWantedCardsSearchedBy(guide, state, best) > 0
    ? best
    : undefined;
}

/**
 * 手札のカード cards それぞれの、残したい度合い。理想の盤面に足りないカード(要る枚数まで)と、この番に使うサポート
 * (findSupporterToPlayThisTurn。使う前に手放すと、加えられたカードを失う)と、場のポケモンが 1 匹だけのときにベンチに出す
 * たねポケモン(findBasicToBenchWhenAlone)と、この番に手札からつけるエネルギー 1 枚
 * (chooseEnergyAttachmentTowardIdealBoard。手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)で、
 * つける前に手放すと、その 1 回を使えない)、バトルポケモンがエネルギーをトラッシュせずにはにげられないときの入れ替える
 * カード 1 枚(ベンチの攻撃役をバトル場に出すのに要る)、攻撃役に足りないエネルギー、攻撃役とその進化の系統の予備(場の
 * 攻撃役がきぜつした後の次の攻撃役になる)、山札やトラッシュからほしいカードを加えられるカード、山札を引くサポート、
 * それ以外の順に残したい。場に出す予定の無いポケモンは、いちばん先に手放す。
 */
function rateHandCardsToKeep(
  guide: IdealBoardGuide,
  state: GameState,
  cards: readonly Card[]
): { readonly card: Card; readonly keepValue: number }[] {
  const piecesLeft = new Map<string, number>();
  for (const cardName of guide.listPiecesToPlay(state)) {
    piecesLeft.set(cardName, (piecesLeft.get(cardName) ?? 0) + 1);
  }
  const energyValue =
    countEnergiesWantedInPlay(guide, state) > 0 ||
    guide.listMissingAttackers(state).length > 0
      ? KEEP_VALUE.wantedEnergy
      : KEEP_VALUE.other;
  // にげるためのエネルギーは、場にある間ずっと働く効果を含めて数える
  let needsWayToActive =
    state.active !== undefined && calculateRetreatCost(state, state.active) > 0;
  const supporterOfTurn = findSupporterToPlayThisTurn(guide, state, cards);
  // 同じ名前のカードは同じ記録を指すので、1 枚だけを数える
  let energyNameOfTurn = chooseEnergyAttachmentTowardIdealBoard(guide, {
    choices: firstCandidateChoices,
    state,
  })?.card.name;
  const basicToBench = findBasicToBenchWhenAlone(guide, state);
  return cards.map((card) => {
    const pieceCount = piecesLeft.get(card.name) ?? 0;
    if (pieceCount > 0) {
      piecesLeft.set(card.name, pieceCount - 1);
      return { card, keepValue: KEEP_VALUE.boardPiece };
    }
    if (card === supporterOfTurn || card === basicToBench) {
      return { card, keepValue: KEEP_VALUE.boardPiece };
    }
    if (card.name === energyNameOfTurn) {
      energyNameOfTurn = undefined;
      return { card, keepValue: KEEP_VALUE.boardPiece };
    }
    if (needsWayToActive && onlySwitchesActive(card)) {
      needsWayToActive = false;
      return { card, keepValue: KEEP_VALUE.wayToActive };
    }
    return {
      card,
      keepValue: isEnergy(card)
        ? energyValue
        : rateSpareHandCardToKeep(guide, state, card),
    };
  });
}

/** 理想の盤面に足りないカードにも、入れ替えるカードにも数えなかった、エネルギーでない手札のカード card の、残したい度合い。 */
function rateSpareHandCardToKeep(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): number {
  if (isPokemon(card)) {
    return guide.isAttackerLinePokemon(state, card.name)
      ? KEEP_VALUE.spareAttackerLinePokemon
      : KEEP_VALUE.unneededPokemon;
  }
  // 山札やトラッシュからほしいカードを加えられるカードを手放すと、次の番にそのカードを手に入れられない
  const searchedCount = Math.max(
    countWantedCardsSearchedBy(guide, state, card),
    countEnergiesSearchedForMissingAttackers(guide, state, card)
  );
  if (searchedCount >= 2) {
    return KEEP_VALUE.searchesSeveralWantedCards;
  }
  if (
    searchedCount > 0 ||
    retrievesWantedCardsFromDiscard(guide, state, card)
  ) {
    return KEEP_VALUE.searchesWantedCards;
  }
  // 山札を引くサポートは、手放すと、引けたカードを失う。引くカードは選べないので、ほしいカードを選んで加えられるカード
  // より先に手放す
  return drawsCardsAsSupporter(card) ? KEEP_VALUE.drawsCards : KEEP_VALUE.other;
}

/** card が、山札を引くサポートか(手札を山札に戻して引くものを含む)。 */
function drawsCardsAsSupporter(card: Card): boolean {
  return (
    classifyOnceInTurnKind(card) === "supporter" &&
    hasOperation(card, ["drawCards", "shuffleHandIntoDeck"])
  );
}

/**
 * card で、トラッシュからほしいカードを手札に加えられるか。ほしいカードは、理想の盤面に足りないカードと、攻撃役のワザに
 * 足りないか、まだ場にいない攻撃役がいる間のエネルギー(手札のエネルギーを残すのと同じ理由)。
 */
function retrievesWantedCardsFromDiscard(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  const filters = findCardEffects(card, "whenPlayed")
    .flatMap(({ effect }) => effect.steps)
    .flatMap((step) =>
      step.operation === "addFromDiscardToHand" ? [step.filter] : []
    );
  if (filters.length === 0) {
    return false;
  }
  const wantsEnergy =
    countEnergiesWantedInPlay(guide, state) > 0 ||
    guide.listMissingAttackers(state).length > 0;
  const pieces = new Set(guide.listPiecesToAcquire(state));
  return state.discard.some(
    (candidate) =>
      filters.some((filter) => matchesCardFilter(candidate, filter)) &&
      (isEnergy(candidate) ? wantsEnergy : pieces.has(candidate.name))
  );
}

/**
 * まだ場にいない攻撃役がいる間に、card で山札から加えられるエネルギーの枚数。攻撃役が場にいない間は、ワザに足りない
 * エネルギーを数えられない(countEnergiesWantedInPlay)が、攻撃役が場に出れば、そのワザのエネルギーが要る(手札の
 * エネルギーを、同じ理由で残すのと同じ)。まだ場にいない攻撃役がいなければ 0。
 */
function countEnergiesSearchedForMissingAttackers(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): number {
  if (guide.listMissingAttackers(state).length === 0) {
    return 0;
  }
  const unseen = state.listCardsPossiblyInDeck();
  let count = 0;
  for (const { filter, maxCount } of listDeckSearchPicks(card)) {
    const found = unseen.filter(
      (candidate) => isEnergy(candidate) && matchesCardFilter(candidate, filter)
    ).length;
    count += Math.min(maxCount, found);
  }
  return count;
}

/** 手札からトラッシュするカードを選ぶ。残したい度合いの小さいカードから選ぶ。 */
function chooseHandCardsToLose(
  guide: IdealBoardGuide,
  state: GameState,
  request: CardChoiceRequest
): Card[] {
  return sortByKeys(
    rateHandCardsToKeep(guide, state, request.candidates),
    ({ keepValue }) => [keepValue]
  )
    .slice(0, request.maxCount)
    .map(({ card }) => card);
}

/**
 * ポケモンについているエネルギーからトラッシュするものを選ぶ。番の終わりに自分でトラッシュされるエネルギーを先に選び、
 * 選ばなくてよいなら選ばない(残したエネルギーは次の番も使える)。
 */
function chooseAttachedEnergiesToLose(request: CardChoiceRequest): Card[] {
  return sortByKeys(request.candidates, (card) => [
    isDiscardedAtEndOfOwnTurn(card) ? 0 : 1,
  ]).slice(0, request.minCount);
}

/**
 * holder についたエネルギーが、残しても、次の自分の番の前に失うものか。ワザを使ったバトルポケモンは、番の終わりにバトル場に
 * いて、次の相手の攻撃を受ける。その攻撃できぜつするなら、ついたエネルギーもトラッシュされる。
 */
function losesEnergiesBeforeNextOwnTurn(
  state: GameState,
  holder: PokemonInPlay
): boolean {
  return holder === state.active && !survivesNextOpponentAttack(state, holder);
}

/**
 * トラッシュした枚数でダメージが決まるワザで、トラッシュするエネルギーを選ぶ。番の終わりに取れるサイドがいちばん多くなる
 * 枚数のうち、いちばん少ない枚数だけを選び、残りは次の番に使う。サイドを 1 枚も取れないときは、ダメージを持ち越すために
 * すべて選ぶ。残しても次の自分の番の前に失うエネルギー(losesEnergiesBeforeNextOwnTurn)を先に選ぶ。ほかは、この後の
 * ポケモンから選べる分を後に回し、先に問われたポケモン(バトルポケモン)のエネルギーを残す。
 */
function chooseEnergiesToDiscardForDamage(
  state: GameState,
  request: CardChoiceRequest,
  {
    choosableLater,
    chosenSoFar,
    damagePerCard,
    holder,
    laterHolders,
  }: DiscardsForDamage
): Card[] {
  const neededCount = countDiscardsForMostPrizes(
    state,
    damagePerCard,
    chosenSoFar + request.candidates.length + choosableLater
  );
  const countFromLaterFirst = losesEnergiesBeforeNextOwnTurn(state, holder)
    ? laterHolders
        .filter(({ pokemon }) => losesEnergiesBeforeNextOwnTurn(state, pokemon))
        .reduce((total, { choosableCount }) => total + choosableCount, 0)
    : choosableLater;
  const countFromThisPokemon = Math.min(
    request.candidates.length,
    Math.max(0, neededCount - chosenSoFar - countFromLaterFirst)
  );
  return request.candidates.slice(0, countFromThisPokemon);
}

/**
 * ついているカードごと手札に戻すポケモンを、戻したい順に並べる。戻すと、のっているダメカンが無くなり、ついていたカードは
 * 手札から出し直す。ダメカンがのっているポケモン(のっていないポケモンは、戻しても得るものが無く、進化とエネルギーを
 * 場から失うだけになる)、次の相手の攻撃できぜつするバトルポケモン(戻せば、サイドを取られない)、ダメカンの多い
 * ポケモンの順。
 */
function rankAsReturnedToHand(
  state: GameState,
  candidates: readonly PokemonInPlay[]
): PokemonInPlay[] {
  return sortByKeys(candidates, (pokemon) => [
    pokemon.damage > 0 ? 0 : 1,
    pokemon === state.active && !survivesNextOpponentAttack(state, pokemon)
      ? 0
      : 1,
    -pokemon.damage,
  ]);
}

function createChoicesTowardIdealBoard(guide: IdealBoardGuide): EffectChoices {
  const choosePokemon = (
    state: GameState,
    request: PokemonChoiceRequest
  ): readonly PokemonInPlay[] => {
    if (request.role === "returnedToHand") {
      return rankAsReturnedToHand(state, request.candidates).slice(
        0,
        request.maxCount
      );
    }
    if (request.role === "energyRecipient") {
      return rankAsEnergyRecipient(guide, state, request.candidates).slice(
        0,
        request.maxCount
      );
    }
    if (request.role === "newActive") {
      return rankAsNewActiveByEffect(guide, state, request.candidates).slice(
        0,
        request.maxCount
      );
    }
    return firstCandidateChoices.choosePokemon(state, request);
  };
  return {
    ...firstCandidateChoices,
    chooseCards: (state, request) => {
      if (request.mustHaveDistinctTypes) {
        return firstCandidateChoices.chooseCards(state, request);
      }
      if (request.discardsForDamage !== undefined) {
        return chooseEnergiesToDiscardForDamage(
          state,
          request,
          request.discardsForDamage
        );
      }
      if (request.losesChosenFrom === "attachedEnergies") {
        return chooseAttachedEnergiesToLose(request);
      }
      if (request.losesChosenFrom === "hand") {
        return chooseHandCardsToLose(guide, state, request);
      }
      return chooseCardsToGain(guide, state, request);
    },
    choosePokemon,
    choosePokemonToPromoteAfterKnockOut: (state, candidates) => {
      const [chosen] = rankAsNewActive(guide, state, candidates);
      if (chosen === undefined) {
        throw new Error(
          "きぜつした後にバトル場に出すベンチポケモンの候補が無い"
        );
      }
      return chosen;
    },
  };
}

/** 手札のカードから、バトルポケモンを、攻撃役でないポケモンに進化させる手か。 */
function evolvesActiveIntoNonAttacker(
  guide: IdealBoardGuide,
  action: PlayerAction
): action is ActionOf<"evolve"> {
  return (
    action.kind === "evolve" &&
    action.targetIndex === 0 &&
    guide.findAttackNameOf(action.card.name) === undefined
  );
}

/**
 * 進化の手 action を行うと、手札の「たねポケモンを 2 進化ポケモンに進化させるカード」をその番に使えなくなるか
 * (guide.givesUpDirectEvolution)。その番に攻撃役のカードを手札に加えられる手が残っているうちは、進化させずに待つ。
 */
function givesUpDirectEvolutionByEvolving(
  guide: IdealBoardGuide,
  state: GameState,
  action: PlayerAction
): action is ActionOf<"evolve"> {
  if (action.kind !== "evolve") {
    return false;
  }
  const target = state.listPokemonInPlay()[action.targetIndex];
  return (
    target !== undefined &&
    guide.givesUpDirectEvolution(state, action.card, target)
  );
}

/** バトルポケモンを進化させる手 action を行っても、バトルポケモンが次の相手の攻撃できぜつするか。 */
function leavesActiveToBeKnockedOut(
  state: GameState,
  action: ActionOf<"evolve">
): boolean {
  const trial = state.clone(createSeededRandom(0));
  performAction({ choices: firstCandidateChoices, state: trial }, action);
  return (
    trial.active === undefined ||
    !survivesNextOpponentAttack(trial, trial.active)
  );
}

/** 手札のカードから行える手のうち、理想の盤面に足りないカード(先に要るものから)を場に出す手を並べる。 */
function listBoardBuildingActions(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction[] {
  const pieces = guide.listPiecesToPlay(context.state);
  const names = new Set(pieces);
  const actions = listAvailableHandActions(context, (card) =>
    names.has(card.name)
  );
  return [...names].flatMap((cardName) =>
    actions.filter(
      (candidate) =>
        "card" in candidate &&
        candidate.card.name === cardName &&
        (candidate.kind === "placeOnBench" ||
          candidate.kind === "useAbilityFromHand" ||
          candidate.kind === "evolve" ||
          (candidate.kind === "playTrainer" &&
            guide.evolvesBasicToStage2(candidate.card)))
    )
  );
}

/**
 * 手札から、理想の盤面に足りないポケモンと、そのための進化のカードを場に出す手。バトルポケモンを攻撃役でないポケモンに
 * 進化させる手は、ここでは選ばない(chooseActiveEvolutionIntoNonAttacker で、入れ替えの後に選ぶ)。手札の「たねポケモンを
 * 2 進化ポケモンに進化させるカード」をその番に使えなくなる進化(givesUpDirectEvolutionByEvolving)も、ここでは選ばない。
 */
function chooseBoardBuildingAction(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  return listBoardBuildingActions(guide, context).find(
    (action) =>
      !(
        evolvesActiveIntoNonAttacker(guide, action) ||
        givesUpDirectEvolutionByEvolving(guide, context.state, action)
      )
  );
}

/**
 * 手札からポケモンを場に出す手。理想の盤面に足りないポケモンと進化のカード(chooseBoardBuildingAction)、場のポケモンが
 * 1 匹だけのときにベンチを埋める手(chooseWayToFillEmptyBench。たねポケモンを加えるグッズを先に使うことがある)の順に選ぶ。
 */
function choosePokemonToPutInPlay(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  return (
    chooseBoardBuildingAction(guide, context) ??
    chooseWayToFillEmptyBench(guide, context)
  );
}

/**
 * バトルポケモンを、理想の盤面に足りない、攻撃役でないポケモンに進化させる手。ベンチに下げる手を選び終えてから選ぶ
 * (進化すると、エネルギーなしでにげられる特性を失うことがあるため)。進化させても次の相手の攻撃できぜつするなら、
 * 進化のカードを失うだけなので選ばない(ベンチの進化前のポケモンのために手札に残す)。
 */
function chooseActiveEvolutionIntoNonAttacker(
  guide: IdealBoardGuide,
  context: EffectContext
): ActionOf<"evolve"> | undefined {
  const { state } = context;
  return listBoardBuildingActions(guide, context)
    .filter((action) => evolvesActiveIntoNonAttacker(guide, action))
    .find((action) => !leavesActiveToBeKnockedOut(state, action));
}

interface EnergyAttachmentScore {
  readonly action: ActionOf<"attachEnergy">;
  readonly key: readonly number[];
}

/** target が、この番にバトル場でワザを使えるか(バトル場にいるか、にげる手か入れ替えるカードでバトル場に出せる)。 */
function canAttackFromActiveThisTurn(
  context: EffectContext,
  target: PokemonInPlay
): boolean {
  const { state } = context;
  if (!state.canAttack() || target.turnUnableToAttack === state.turn) {
    return false;
  }
  if (target === state.active) {
    return true;
  }
  const benchIndex = state.bench.indexOf(target);
  return (
    listAvailableRetreatActions(state).some(
      (action) => action.benchIndex === benchIndex
    ) ||
    listAvailableHandActions(context, onlySwitchesActive).some(
      (action) => action.kind === "playTrainer"
    )
  );
}

/**
 * 場の攻撃役 target に手札のエネルギーをつける手の点数。足りない個数が減らないときは空。つけてもこの番にワザを使えず、
 * 次の自分の番の前に失うエネルギー(番の終わりに自分でトラッシュされるエネルギー、次の相手の攻撃できぜつする
 * バトルポケモンへのエネルギー)も空。
 */
function scoreAttachmentsToAttacker(
  guide: IdealBoardGuide,
  context: EffectContext,
  action: ActionOf<"attachEnergy">,
  target: PokemonInPlay
): EnergyAttachmentScore[] {
  const { state } = context;
  const expires = isDiscardedAtEndOfOwnTurn(action.card);
  const canAttackThisTurn = canAttackFromActiveThisTurn(context, target);
  // バトルポケモンが次の相手の攻撃できぜつすると、ついているエネルギーもトラッシュされる
  const fallsBeforeNextTurn =
    target === state.active && !survivesNextOpponentAttack(state, target);
  return guide
    .listAttackEnergyShortfalls(state)
    .filter(({ pokemon, unpaidCount }) => pokemon === target && unpaidCount > 0)
    .flatMap(({ attackName, boardIndex, unpaidCount }) => {
      const after = guide.countUnpaidAfterAttaching(
        state,
        target,
        attackName,
        action.card
      );
      const attacksThisTurn = after === 0 && canAttackThisTurn;
      // 番の終わりに自分でトラッシュされるエネルギーと、次の相手の攻撃できぜつするバトルポケモンへのエネルギーは、
      // つけるとその番にワザを使えるときだけつける
      const isLostBeforeNextTurn = expires || fallsBeforeNextTurn;
      if (after >= unpaidCount || (isLostBeforeNextTurn && !attacksThisTurn)) {
        return [];
      }
      // 使うたびに自分のエネルギーをトラッシュするワザを、つけた番に使うなら、番の終わりにトラッシュされるエネルギーを
      // 先に選ぶ(それをワザでトラッシュすれば、残るエネルギーを次の番のワザに使える)
      const isSpentByAttackOfTurn =
        attacksThisTurn && discardsOwnEnergyWhenUsed(target.card, attackName);
      const key = [
        attacksThisTurn ? 0 : 1,
        after,
        -boardIndex,
        expires === isSpentByAttackOfTurn ? 0 : 1,
      ];
      return [{ action, key }];
    });
}

/**
 * 手札のカードで、場のポケモン target を次の自分の番に進化させられるか。target から進化するカードが手札にあるか、
 * target をたねポケモンとする進化の系統のカードと、たねポケモンを 2 進化ポケモンに進化させるカードが手札にある。
 */
function holdsEvolutionOf(
  guide: IdealBoardGuide,
  state: GameState,
  target: PokemonInPlay
): boolean {
  const holdsDirectEvolver = state.hand.some((card) =>
    guide.evolvesBasicToStage2(card)
  );
  return state.hand.some(
    (card) =>
      card.evolvesFrom === target.name ||
      (holdsDirectEvolver && card.basicPokemonOfEvolutionLine === target.name)
  );
}

/**
 * ベンチポケモン target が、ベンチにいるまま、次の自分の番に手札のカードで進化するか。進化させるカードが手札にあり
 * (holdsEvolutionOf)、バトルポケモンが次の相手の攻撃できぜつしない(target がバトル場に出されない)とき。進化すると、
 * 進化前の特性は無くなる。
 */
function evolvesOnBenchNextTurn(
  guide: IdealBoardGuide,
  state: GameState,
  target: PokemonInPlay
): boolean {
  const { active } = state;
  return (
    active !== undefined &&
    survivesNextOpponentAttack(state, active) &&
    holdsEvolutionOf(guide, state, target)
  );
}

/**
 * エネルギーがついていない間だけ働く特性を持つベンチポケモン target に、手札からエネルギーをつけても、失うものが無いか。
 * 手札のエネルギーをつける特性を持つポケモンが場におらず、target が、ベンチにいるまま、次の自分の番に進化するとき
 * (evolvesOnBenchNextTurn)だけ、失うものが無い。特性は次の番に無くなるので、つけずに待っても、にげるのに使う番が無く、
 * 手札からつけられる番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)を、使わずに終えるだけになる。
 *
 * 場にある間ずっと働くほかの効果で、つけた後もエネルギーをトラッシュせずににげられるときも、つけない。その効果を持つ
 * ポケモンがきぜつすると、にげるためのエネルギーが要るようになる。エネルギーは、手札のエネルギーをつける特性を持つ
 * ポケモンが場に出れば、後から攻撃役につけられる(開発責任者の 2026-12-02 の指摘)。
 */
function losesNothingByGivingUpAbility(
  guide: IdealBoardGuide,
  state: GameState,
  target: PokemonInPlay
): boolean {
  return (
    Number.isFinite(countEnergiesAttachableByNextTurn(state)) &&
    evolvesOnBenchNextTurn(guide, state, target)
  );
}

/**
 * まだ場にいない攻撃役へ進化するポケモン target に手札からつけたエネルギーが、進化するまで残るか。
 * - バトルポケモンは、次の相手の攻撃を受ける。受けても残り、次の自分の番に手札のカードで進化するとき(holdsEvolutionOf)
 *   だけ、つける。進化すれば、進化前の特性は無くなる
 * - ベンチポケモンは、つけると特性を失うなら、失うものが無いとき(losesNothingByGivingUpAbility)だけ、つける
 */
function keepsEnergyUntilEvolved(
  guide: IdealBoardGuide,
  state: GameState,
  target: PokemonInPlay
): boolean {
  if (target === state.active) {
    return (
      survivesNextOpponentAttack(state, target) &&
      holdsEvolutionOf(guide, state, target)
    );
  }
  return (
    !guide.keepsAbilityByStayingWithoutEnergy(target) ||
    losesNothingByGivingUpAbility(guide, state, target)
  );
}

/** まだ場にいない攻撃役へ進化するポケモン target に、手札のエネルギーをつける手の点数。 */
function scoreAttachmentsToFutureAttacker(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"attachEnergy">,
  target: PokemonInPlay
): EnergyAttachmentScore[] {
  if (
    isDiscardedAtEndOfOwnTurn(action.card) ||
    !keepsEnergyUntilEvolved(guide, state, target)
  ) {
    return [];
  }
  return guide
    .listMissingAttackers(state)
    .filter(
      ({ card }) =>
        card.evolvesFrom === target.name ||
        card.basicPokemonOfEvolutionLine === target.name
    )
    .flatMap(({ attackName, boardIndex, card }) => {
      const before = guide.countUnpaidIfInPlayWith(
        state,
        card,
        attackName,
        target.energies
      );
      const after = guide.countUnpaidIfInPlayWith(state, card, attackName, [
        ...target.energies,
        action.card,
      ]);
      // 同じなら、次の相手の攻撃を受けないベンチポケモンを先に選ぶ
      return after < before
        ? [
            {
              action,
              key: [2, after, -boardIndex, target === state.active ? 1 : 0],
            },
          ]
        : [];
    });
}

/**
 * トラッシュした枚数でダメージが決まるワザを使う攻撃役が場にいて、場のエネルギーが足りないとき(findFuelShortfall)、
 * ベンチポケモン target に手札のエネルギーをつける手の点数。そのワザは自分の場のどのポケモンのエネルギーでもトラッシュ
 * できるので、攻撃役につけ終えた後の手札のエネルギーも、場に置けばダメージになる。相手の攻撃を受けるバトルポケモンと、
 * つけると特性を失うポケモンには、つけない。
 */
function scoreAttachmentAsFuel(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"attachEnergy">,
  target: PokemonInPlay
): EnergyAttachmentScore[] {
  if (
    isDiscardedAtEndOfOwnTurn(action.card) ||
    target === state.active ||
    guide.keepsAbilityByStayingWithoutEnergy(target)
  ) {
    return [];
  }
  const fuel = findFuelShortfall(guide, state, "inPlay");
  if (fuel === undefined) {
    return [];
  }
  const before = countEnergiesInPlayWorkingAs(state, fuel.types);
  target.energies.push(action.card);
  const after = countEnergiesInPlayWorkingAs(state, fuel.types);
  target.energies.pop();
  const rank = rankAsEnergyRecipient(guide, state, state.bench).indexOf(target);
  return after > before ? [{ action, key: [4, rank, 0, 0] }] : [];
}

/** バトルポケモンが、この番に使えるワザで与えられるいちばん大きいダメージ。使えるワザが無ければ 0。 */
function findLargestUsableDamageOfActive(context: EffectContext): number {
  const { state } = context;
  const { active } = state;
  if (active === undefined) {
    return 0;
  }
  return Math.max(
    0,
    ...listUsableAttacksOfActive(context).map(
      ({ attack }) => calculateAttackDamage(state, active, attack) ?? 0
    )
  );
}

/**
 * バトルポケモン target に手札のエネルギーをつけると、この番に使えるワザのダメージが増える(使えなかったワザを使える)なら、
 * その手の点数。理想の盤面に書かれていないワザも数える。手札からエネルギーをつけられるのは番に 1 回
 * (docs/pokemon-tcg/basic-rules.md 72 行)で、つけずに番を終えると、その 1 回とダメージを失うため。つけると特性を失う
 * ポケモンには、つけない。
 */
function scoreAttachmentRaisingActiveDamage(
  guide: IdealBoardGuide,
  context: EffectContext,
  action: ActionOf<"attachEnergy">,
  target: PokemonInPlay
): EnergyAttachmentScore[] {
  const { state } = context;
  if (
    target !== state.active ||
    !state.canAttack() ||
    target.turnUnableToAttack === state.turn ||
    guide.keepsAbilityByStayingWithoutEnergy(target)
  ) {
    return [];
  }
  const before = findLargestUsableDamageOfActive(context);
  // ついているポケモンで決まる供給は、つけた形にしないと求められない。複製を作らず、つけてから数え、すぐ外す
  target.energies.push(action.card);
  const after = findLargestUsableDamageOfActive(context);
  target.energies.pop();
  return after > before
    ? [
        {
          action,
          key: [3, -after, isDiscardedAtEndOfOwnTurn(action.card) ? 1 : 0, 0],
        },
      ]
    : [];
}

/**
 * 手札のエネルギーを 1 枚つける手を、理想の盤面に書かれたワザに足りない攻撃役から選ぶ。つけるとその番にワザを使える
 * 攻撃役(理想の盤面に近い条件が先)、足りない個数がいちばん少なくなる攻撃役、まだ場にいない攻撃役へ進化するベンチ
 * ポケモン、の順に選ぶ。番の終わりに自分でトラッシュされるエネルギーは、つけるとその番にワザを使えるとき(バトル場にいるか、
 * バトル場に出せるとき)だけつける。どの攻撃役の足りない個数も減らないときは、バトルポケモンがこの番に使えるワザの
 * ダメージが増えるつけ方を選ぶ。それも無ければ、トラッシュした枚数でダメージが決まるワザのために、ベンチポケモンにつける
 * (scoreAttachmentAsFuel)。それも無ければ、つけない。allowsEnergy を渡すと、それが真になるエネルギーだけから選ぶ。
 */
export function chooseEnergyAttachmentTowardIdealBoard(
  guide: IdealBoardGuide,
  context: EffectContext,
  allowsEnergy: (card: Card) => boolean = () => true
): ActionOf<"attachEnergy"> | undefined {
  const { state } = context;
  const inPlay = state.listPokemonInPlay();
  const scores = listAvailableHandActions(
    context,
    (card) => isEnergy(card) && allowsEnergy(card)
  ).flatMap((action) => {
    const target =
      action.kind === "attachEnergy" ? inPlay[action.targetIndex] : undefined;
    return action.kind !== "attachEnergy" || target === undefined
      ? []
      : [
          ...scoreAttachmentsToAttacker(guide, context, action, target),
          ...scoreAttachmentsToFutureAttacker(guide, state, action, target),
          ...scoreAttachmentRaisingActiveDamage(guide, context, action, target),
          ...scoreAttachmentAsFuel(guide, state, action, target),
        ];
  });
  return sortByKeys(scores, ({ key }) => key)[0]?.action;
}

function isSupporterAction(
  action: PlayerAction
): action is ActionOf<"playTrainer"> {
  return (
    action.kind === "playTrainer" &&
    classifyOnceInTurnKind(action.card) === "supporter"
  );
}

/**
 * candidates のうちサポートを使う手を、足りないカードを山札から多く手札に加えられる順に並べる。場のポケモンが 1 匹だけで、
 * 手札にベンチに出せるたねポケモンが無いときは、たねポケモンを手札に加えられる見込みの大きいもの
 * (rateChanceOfBasicForEmptyBench)を先に並べる。サポートは番に 1 枚で(docs/pokemon-tcg/basic-rules.md 75 行)、
 * バトルポケモンがきぜつすると場にポケモンがいなくなって負けるため(同「きぜつと勝敗」)。
 */
function rankSupporterActions(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PlayerAction[]
): ActionOf<"playTrainer">[] {
  return sortByKeys(candidates.filter(isSupporterAction), ({ card }) =>
    rankSupporter(guide, state, card)
  );
}

/**
 * サポート card を先に使いたい順のキー(rankSupporterActions の並べ方)。山札を探すだけで、ほしいカードを 1 枚も加えられない
 * サポート(searchesDeckForNothingWanted)は、最後に回す。サポートは番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)で、
 * 先に使うと、山札を引くサポートをその番に使えなくなる。
 */
function rankSupporter(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): number[] {
  return [
    -rateChanceOfBasicForEmptyBench(state, card),
    searchesEnergyShortOfAttack(guide, state, card) ? 0 : 1,
    -countWantedCardsSearchedBy(guide, state, card),
    searchesDeckForNothingWanted(guide, state, card) ? 1 : 0,
  ];
}

/** card の効果が、山札を探して手札に加えることだけで、ほしいカードを 1 枚も加えられないか。使っても、得るものが無い。 */
function searchesDeckForNothingWanted(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  const steps = findCardEffects(card, "whenPlayed").flatMap(
    ({ effect }) => effect.steps
  );
  return (
    steps.length > 0 &&
    steps.every((step) => step.operation === "searchDeckIntoHand") &&
    countWantedCardsSearchedBy(guide, state, card) === 0 &&
    rateChanceOfBasicForEmptyBench(state, card) === 0
  );
}

/**
 * card を使うと、場の攻撃役のワザに足りないエネルギーのうち、手札のエネルギーをすべてつけても足りないぶんを、山札から
 * 手札に加えられるか。場の攻撃役は、エネルギーが足りればワザを使ってサイドを取れる。これから場に出すポケモンのカードは、
 * 加えても、その番にはワザを使えない。
 */
function searchesEnergyShortOfAttack(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  const unseen = state.listCardsPossiblyInDeck();
  const searched = listDeckSearchPicks(card).flatMap(({ filter, maxCount }) =>
    unseen
      .filter(
        (candidate) =>
          isEnergy(candidate) && matchesCardFilter(candidate, filter)
      )
      .slice(0, maxCount)
  );
  if (searched.length === 0) {
    return false;
  }
  const held = state.hand.filter(isEnergy);
  return guide
    .listAttackEnergyShortfalls(state)
    .some(({ attackName, pokemon }) => {
      const energies = [...pokemon.energies, ...held];
      const unpaidWithHand = guide.countUnpaidIfInPlayWith(
        state,
        pokemon.card,
        attackName,
        energies
      );
      return (
        unpaidWithHand > 0 &&
        guide.countUnpaidIfInPlayWith(state, pokemon.card, attackName, [
          ...energies,
          ...searched,
        ]) < unpaidWithHand
      );
    });
}

/** 場の攻撃役のだれかが、手札のエネルギーをすべてつければ、理想の盤面に書かれたワザのエネルギーが足りるか。 */
function paysAttackCostWithEnergiesInHand(
  guide: IdealBoardGuide,
  state: GameState
): boolean {
  const held = state.hand.filter(isEnergy);
  return guide
    .listAttackEnergyShortfalls(state)
    .some(
      ({ attackName, pokemon }) =>
        guide.countUnpaidIfInPlayWith(state, pokemon.card, attackName, [
          ...pokemon.energies,
          ...held,
        ]) === 0
    );
}

/**
 * たねポケモン card を手札からベンチに出すと、その特性で、場の攻撃役のワザに足りないエネルギーを山札から加えられるサポート
 * (searchesEnergyShortOfAttack)を、山札から手札に加えて、この番に使えるか。次のすべてに当たるとき。
 * - この番にワザを使える番で、場の攻撃役のだれも、手札のエネルギーをすべてつけてもワザのエネルギーが足りない
 *   (足りるなら、サポートを加えなくてもワザを使える)
 * - そのサポートが手札に無く、まだ見ていないカードにあり、この番に使える(サポートは番に 1 枚。
 *   docs/pokemon-tcg/basic-rules.md 75 行)
 * - ベンチに空きがある
 */
function fetchesSupporterSearchingEnergyShortOfAttack(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  const picks = listDeckSearchPicksWhenPlacedOnBench(card);
  if (
    picks.length === 0 ||
    !state.canAttack() ||
    countEmptyBenchSlots(state) === 0 ||
    paysAttackCostWithEnergiesInHand(guide, state)
  ) {
    return false;
  }
  const context = { choices: firstCandidateChoices, state };
  const searchesEnergy = (candidate: Card): boolean =>
    classifyOnceInTurnKind(candidate) === "supporter" &&
    canPlayTrainerIfInHand(context, candidate) &&
    searchesEnergyShortOfAttack(guide, state, candidate);
  return (
    !state.hand.some(searchesEnergy) &&
    state
      .listCardsPossiblyInDeck()
      .some(
        (candidate) =>
          picks.some(({ filter }) => matchesCardFilter(candidate, filter)) &&
          searchesEnergy(candidate)
      )
  );
}

/**
 * 手札をすべて山札に戻すサポート card を使うと、手札の、足りないカードを山札から加えられるサポートを手放すか。サポートは
 * 番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)で、card を使うと、そのサポートも手札のほかのカードと一緒に山札に
 * 戻る。加えられるカードが決まっているサポートの代わりに、引くカードの分からないサポートを使うことになる。手札の
 * サポートのうち、先に使いたい順(rankSupporter)のいちばん先が card なら、手放すものに数えない。
 */
function givesUpSearchingSupporter(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  const [best] = sortByKeys(
    state.hand.filter((held) => classifyOnceInTurnKind(held) === "supporter"),
    (held) => rankSupporter(guide, state, held)
  );
  return (
    classifyOnceInTurnKind(card) === "supporter" &&
    best !== undefined &&
    best.name !== card.name &&
    countWantedCardsSearchedBy(guide, state, best) > 0
  );
}

/**
 * candidates のうち、足りないカードを山札からいちばん多く手札に加えられるサポートを使う手(並べ方は rankSupporterActions)。
 * 足りないカードを 1 枚も加えられず、ベンチに出すたねポケモンを手札に加えられる見込みも無ければ undefined。
 */
function chooseSupporterSearchingWantedCards(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PlayerAction[]
): ActionOf<"playTrainer"> | undefined {
  const [best] = rankSupporterActions(guide, state, candidates);
  return best !== undefined &&
    (countWantedCardsSearchedBy(guide, state, best.card) > 0 ||
      rateChanceOfBasicForEmptyBench(state, best.card) > 0)
    ? best
    : undefined;
}

/**
 * candidates のうち、サポートでないトレーナーズで、ほしいカードを山札から手札に加えられ、使っても手放すものが無い
 * (losesSomethingWhenPlayed)ものを使う手。いちばん多く加えられるものを選ぶ。サポートと違って番に何枚でも使えるので
 * (docs/pokemon-tcg/basic-rules.md 74 行)、使わずに番を終えると、ほしいカードが場に出るのが 1 回の番ぶん遅れる。
 */
function chooseItemSearchingWantedCards(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PlayerAction[]
): ActionOf<"playTrainer"> | undefined {
  const items = candidates.filter(
    (action): action is ActionOf<"playTrainer"> =>
      action.kind === "playTrainer" &&
      classifyOnceInTurnKind(action.card) !== "supporter" &&
      countWantedCardsSearchedBy(guide, state, action.card) > 0 &&
      !losesSomethingWhenPlayed(guide, state, action.card)
  );
  return sortByKeys(items, ({ card }) => [
    -countWantedCardsSearchedBy(guide, state, card),
  ])[0];
}

/** 使うワザ。バトルポケモンが攻撃役なら理想の盤面に書かれたワザ、そうでなければダメージのいちばん大きいワザ。 */
function chooseAttackTowardIdealBoard(
  guide: IdealBoardGuide,
  context: EffectContext
): UsableAttack | undefined {
  const { state } = context;
  const { active } = state;
  if (active === undefined) {
    return undefined;
  }
  const usable = listUsableAttacksOfActive(context);
  const attackName = guide.findAttackNameOf(active.name);
  const named = usable.find(
    (candidate) =>
      candidate.attack.name === attackName && candidate.owner === active
  );
  return (
    named ??
    sortByKeys(usable, ({ attack }) => [
      -(calculateAttackDamage(state, active, attack) ?? 0),
    ])[0]
  );
}

/**
 * この番にワザを使える攻撃役がいないとき、バトル場にいると書かれたポケモンがベンチにいて、エネルギーをトラッシュせずに
 * にげられるなら、そのポケモンをバトル場に出す手(バトル場でだけ使える特性を、この番と次の番に使えるようにする)。
 */
function chooseFreeRetreatToWantedActive(
  guide: IdealBoardGuide,
  state: GameState
): ActionOf<"retreat"> | undefined {
  if (state.active === undefined || guide.isWantedInActive(state.active.name)) {
    return undefined;
  }
  return listAvailableRetreatActions(state).find((action) => {
    const target = state.bench[action.benchIndex];
    return (
      target !== undefined &&
      action.energiesToDiscard.length === 0 &&
      guide.isWantedInActive(target.name) &&
      // 番の終わりにバトル場に出したポケモンは、次の相手の攻撃を受ける。きぜつするなら出さない
      survivesNextOpponentAttack(state, target)
    );
  });
}

/**
 * ベンチポケモン wall をバトル場に出して次の相手の攻撃できぜつさせると、守ろうとする攻撃役を作れなくなるか。
 * - wall のきぜつで、相手がサイドを取り切る(対戦に負ける)
 * - wall が、場でただ 1 匹の、手札のエネルギーをつける特性を持つポケモン(失うと、エネルギーは手札から番に 1 回しか
 *   つけられず(docs/pokemon-tcg/basic-rules.md 72 行)、進化させた攻撃役がワザを使えるようになるまでの番が増える)
 */
function losesMeansToBuildAttackersAsWall(
  state: GameState,
  wall: PokemonInPlay
): boolean {
  if (survivesNextOpponentAttack(state, wall)) {
    return false;
  }
  const attachesEnergy = ({ card }: PokemonInPlay): boolean =>
    listAbilitiesAttachingEnergyFromHand(card).length > 0;
  return (
    countPrizesForKnockOut(wall.card) >= state.opponentRemainingPrizeCount ||
    (attachesEnergy(wall) &&
      state.listPokemonInPlay().filter(attachesEnergy).length === 1)
  );
}

/**
 * バトルポケモンが、この番にワザを使わない攻撃役か、攻撃役へ進化していくポケモンで、エネルギーをトラッシュせずににげられる
 * なら、そうでないベンチポケモンと入れ替える手。バトル場に置いたままきぜつすると、次の攻撃役がいなくなるため。出すポケモンは、次の
 * 相手の攻撃を受けてもきぜつしないものを先に選ぶ。きぜつさせると攻撃役を作れなくなるポケモン
 * (losesMeansToBuildAttackersAsWall)は、出さない。
 */
function chooseFreeRetreatOfAttackerLine(
  guide: IdealBoardGuide,
  state: GameState
): ActionOf<"retreat"> | undefined {
  const { active } = state;
  if (active === undefined || !guide.isNeededForAttackers(state, active)) {
    return undefined;
  }
  const retreats = listAvailableRetreatActions(state).filter((action) => {
    const target = state.bench[action.benchIndex];
    return (
      target !== undefined &&
      action.energiesToDiscard.length === 0 &&
      !guide.isNeededForAttackers(state, target) &&
      !losesMeansToBuildAttackersAsWall(state, target)
    );
  });
  const targets = retreats.flatMap((action) => {
    const target = state.bench[action.benchIndex];
    return target === undefined ? [] : [target];
  });
  const [wall] = rankAsNewActive(guide, state, targets);
  // 出すポケモンが次の相手の攻撃できぜつし、バトルポケモンなら残るときは、入れ替えると損をする
  if (
    wall === undefined ||
    (!survivesNextOpponentAttack(state, wall) &&
      survivesNextOpponentAttack(state, active))
  ) {
    return undefined;
  }
  return retreats.find((action) => state.bench[action.benchIndex] === wall);
}

/**
 * ベンチポケモン pokemon をバトル場に出す手。エネルギーをトラッシュしないにげる手、入れ替えるカード、エネルギーを
 * トラッシュするにげる手の順に選ぶ。出せなければ undefined。
 */
function findWayToActive(
  context: EffectContext,
  pokemon: PokemonInPlay
): PlayerAction | undefined {
  const { state } = context;
  const retreats = listAvailableRetreatActions(state).filter(
    (action) => state.bench[action.benchIndex] === pokemon
  );
  const [cheapestRetreat] = sortByKeys(retreats, (action) => [
    action.energiesToDiscard.length,
  ]);
  if (cheapestRetreat?.energiesToDiscard.length === 0) {
    return cheapestRetreat;
  }
  return (
    listAvailableHandActions(context, onlySwitchesActive).find(
      (action) => action.kind === "playTrainer"
    ) ?? cheapestRetreat
  );
}

/**
 * エネルギーの足りた攻撃役がベンチにいて、バトルポケモンがそうでないとき、その攻撃役をバトル場に出す手。この番にワザを
 * 使える攻撃役がいないときは、バトル場にいると書かれたポケモンを出す手。それも無ければ、攻撃役へ進化していく
 * バトルポケモンをベンチに下げる手。
 */
function chooseSwitchToReadyAttacker(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  const { state } = context;
  const ready = listReadyAttackers(guide, state);
  if (!state.canAttack() || ready.length === 0) {
    return (
      chooseFreeRetreatToWantedActive(guide, state) ??
      chooseFreeRetreatOfAttackerLine(guide, state)
    );
  }
  if (ready.some(({ pokemon }) => pokemon === state.active)) {
    return undefined;
  }
  const [best] = rankAsNewActive(
    guide,
    state,
    ready.map(({ pokemon }) => pokemon)
  );
  return best === undefined ? undefined : findWayToActive(context, best);
}

/** 何回の番ぶんまで先を数えるか。相手の攻撃のダメージは 4 回目から変わらない(battle-style-solo-play-rules.ts)。 */
const MOST_OPPONENT_ATTACKS_COUNTED = 4;

/**
 * 残りの HP が hpLeft のポケモンが、バトル場で相手の攻撃を受け続けたときに、受けても残る回数。firstOrdinal は、最初に
 * 受ける攻撃が、相手の何回目の番のものか。
 */
function countOpponentAttacksSurvived(
  hpLeft: number,
  firstOrdinal: number
): number {
  let left = hpLeft;
  for (let count = 0; count < MOST_OPPONENT_ATTACKS_COUNTED; count += 1) {
    left -= calculateOpponentAttackDamage(firstOrdinal + count);
    if (left <= 0) {
      return count;
    }
  }
  return MOST_OPPONENT_ATTACKS_COUNTED;
}

/**
 * ワザ attack を 1 回使うと、自分についているエネルギーからトラッシュする枚数。トラッシュした枚数でダメージが決まるワザと、
 * 枚数を選べるトラッシュは、ワザのエネルギーの枚数ぶんとして数える。
 */
function countEnergiesDiscardedByOwnAttack(attack: Attack): number {
  const cost = attack.cost.length;
  const discards = (attack.effect?.steps ?? []).flatMap((step) => {
    if (step.operation !== "discardEnergyAttachedToSelf") {
      return [];
    }
    return [step.count.kind === "fixed" ? step.count.value : cost];
  });
  const byDamage =
    attack.damage?.kind === "perEnergyDiscardedFromOwnPokemon" ? cost : 0;
  return Math.min(cost, discards.at(-1) ?? byDamage);
}

/** カード card のワザ attackName。無ければ undefined。 */
function findAttackOf(card: Card, attackName: string): Attack | undefined {
  return "attacks" in card.record
    ? card.record.attacks.find(({ name }) => name === attackName)
    : undefined;
}

/** カード card のワザ attackName が、使うたびに、自分についているエネルギーをトラッシュするか。 */
function discardsOwnEnergyWhenUsed(card: Card, attackName: string): boolean {
  const attack = findAttackOf(card, attackName);
  return attack !== undefined && countEnergiesDiscardedByOwnAttack(attack) > 0;
}

/**
 * カード card のワザ attackName を attackCount 回使うのに、そのポケモンにつけておくエネルギーの枚数。ワザを使うたびに
 * 自分についているエネルギーをトラッシュするワザ(トラッシュした枚数でダメージが決まるワザを含む)は、2 回目からは、
 * トラッシュした枚数ぶんが要る。トラッシュしないワザは、1 回ぶんのエネルギーで何回でも使える。
 */
function countEnergiesForAttacks(
  card: Card,
  attackName: string,
  attackCount: number
): number {
  const attack = findAttackOf(card, attackName);
  return attack === undefined
    ? 0
    : attack.cost.length +
        (attackCount - 1) * countEnergiesDiscardedByOwnAttack(attack);
}

/**
 * 場の攻撃役 pokemon が、きぜつするまでにワザを使える回数。最初の 1 回と、バトル場で相手の攻撃を受けても残るたびに 1 回
 * (countOpponentAttacksSurvived)。バトルポケモンは次の相手の攻撃から、ベンチポケモンは、この番にワザを使えるなら
 * その攻撃から、使えなければその次の攻撃から受けるとして数える。
 */
function countAttacksBeforeKnockOut(
  state: GameState,
  pokemon: PokemonInPlay
): number {
  const nextOrdinal = state.opponentTurnCount + 1;
  const attacksThisTurn =
    state.canAttack() && pokemon.turnUnableToAttack !== state.turn;
  const isActive = pokemon === state.active;
  const survived = countOpponentAttacksSurvived(
    calculateMaxHp(state, pokemon) - pokemon.damage,
    isActive || attacksThisTurn ? nextOrdinal : nextOrdinal + 1
  );
  return Math.max(1, (isActive && !attacksThisTurn ? 0 : 1) + survived);
}

/**
 * まだ場にいない攻撃役 missingAttackers のうち、場のポケモン pokemon から進化するものが、きぜつするまでにワザに使える
 * エネルギーの枚数。進化してワザを使うのは、早くても次の番。
 */
function listEnergiesUsableAfterEvolving(
  state: GameState,
  missingAttackers: readonly MissingAttacker[],
  pokemon: PokemonInPlay
): number[] {
  return missingAttackers.flatMap(({ attackName, card }) => {
    if (
      !(
        isPokemon(card) &&
        (card.evolvesFrom === pokemon.name ||
          card.basicPokemonOfEvolutionLine === pokemon.name)
      )
    ) {
      return [];
    }
    const attackCount =
      1 + countOpponentAttacksSurvived(card.hp, state.opponentTurnCount + 2);
    return [countEnergiesForAttacks(card, attackName, attackCount)];
  });
}

/**
 * 場の攻撃役 pokemon がこの番にワザ attackName を使うとき、そのワザでトラッシュするエネルギーに、手札の、番の終わりに
 * 自分でトラッシュされるエネルギー 1 枚を当てられるか(つける手は chooseEnergyAttachmentSparingAttackCost が選ぶ)。
 * 当てられれば、その 1 回ぶんのトラッシュのエネルギーは、ほかにつけておかなくてよい。手札からつけられるのは番に 1 回
 * (docs/pokemon-tcg/basic-rules.md 72 行)。次の相手の攻撃できぜつする攻撃役には当てない(次のワザが無い)。
 */
function sparesDiscardsWithExpiringEnergy(
  state: GameState,
  pokemon: PokemonInPlay,
  attackName: string
): boolean {
  const attack = findAttackOf(pokemon.card, attackName);
  const discardedCount =
    attack === undefined ? 0 : countEnergiesDiscardedByOwnAttack(attack);
  if (
    discardedCount === 0 ||
    state.hasAttachedEnergy ||
    !state.canAttack() ||
    pokemon.turnUnableToAttack === state.turn ||
    !survivesNextOpponentAttack(state, pokemon)
  ) {
    return false;
  }
  const unitsBefore = listEnergyUnits(state, pokemon).length;
  return state.hand.some((card) => {
    if (!(isEnergy(card) && isDiscardedAtEndOfOwnTurn(card))) {
      return false;
    }
    // ついているポケモンで決まる個数(進化ポケモンについていれば 3 個ぶん、など)は、つけた形にしないと求められない
    pokemon.energies.push(card);
    const units = listEnergyUnits(state, pokemon).length - unitsBefore;
    pokemon.energies.pop();
    return units >= discardedCount;
  });
}

/**
 * 場の攻撃役と、まだ場にいない攻撃役へ進化するポケモンそれぞれが、きぜつするまでにワザに使えるエネルギーの枚数
 * (countEnergiesForAttacks)。ワザを使える回数は countAttacksBeforeKnockOut と listEnergiesUsableAfterEvolving に
 * よる。きぜつすると、ついているエネルギーも失うので、これを超えてつけた分は使えない。この番のワザのトラッシュに、手札の
 * 番の終わりにトラッシュされるエネルギーを当てられるなら、その 1 回ぶんを除く(sparesDiscardsWithExpiringEnergy)。
 */
function countEnergiesUsableByAttackers(
  guide: IdealBoardGuide,
  state: GameState
): Map<PokemonInPlay, number> {
  const usable = new Map<PokemonInPlay, number>();
  const raise = (pokemon: PokemonInPlay, count: number): void => {
    usable.set(pokemon, Math.max(usable.get(pokemon) ?? 0, count));
  };
  for (const { attackName, pokemon } of guide.listAttackEnergyShortfalls(
    state
  )) {
    const attackCount = countAttacksBeforeKnockOut(state, pokemon);
    raise(
      pokemon,
      countEnergiesForAttacks(
        pokemon.card,
        attackName,
        sparesDiscardsWithExpiringEnergy(state, pokemon, attackName)
          ? Math.max(1, attackCount - 1)
          : attackCount
      )
    );
  }
  const missingAttackers = guide.listMissingAttackers(state);
  for (const pokemon of listPokemonEvolvingIntoMissingAttackers(guide, state)) {
    for (const count of listEnergiesUsableAfterEvolving(
      state,
      missingAttackers,
      pokemon
    )) {
      raise(pokemon, count);
    }
  }
  return usable;
}

/**
 * 場の攻撃役と、まだ場にいない攻撃役へ進化するポケモンについているエネルギーの枚数の合計。きぜつするまでにワザに使える
 * 枚数(countEnergiesUsableByAttackers)を超えてつけた分は数えない。
 */
function countEnergiesOnAttackers(
  guide: IdealBoardGuide,
  state: GameState
): number {
  let total = 0;
  for (const [pokemon, count] of countEnergiesUsableByAttackers(guide, state)) {
    total += Math.min(pokemon.energies.length, count);
  }
  return total;
}

/**
 * 手札のエネルギーをつける特性のうち、使うと攻撃役(まだ場にいない攻撃役へ進化するポケモンを含む)のエネルギーが増えるか、
 * トラッシュした枚数でダメージが決まるワザのために足りないエネルギーが減るもの(measureEnergyProgress)。
 * 複製の上で使ってみて確かめる(つける先は choices が選ぶ)。攻撃役には、ワザに足りた後もつける(使うたびにエネルギーを
 * トラッシュするワザがあるため)。
 */
function chooseEnergyAbilityGainingAttackerEnergy(
  guide: IdealBoardGuide,
  context: EffectContext,
  choices: EffectChoices
): ActionOf<"useAbility"> | undefined {
  const { state } = context;
  const before = measureEnergyProgress(guide, state);
  return listAvailableAbilityActions(context)
    .filter((action) => attachesEnergyFromHand(state, action))
    .find((action) => {
      const trial = state.clone(createSeededRandom(0));
      performAction({ choices, state: trial }, action);
      return (
        measureEnergyProgress(guide, trial) > before &&
        !spendsLastEnergyForAttackCost(guide, state, trial)
      );
    });
}

/**
 * エネルギーをつける特性を使った後の局面 after で、手札から 1 枚つければワザを使えるようになる場の攻撃役に、その 1 枚を
 * つけられなくなったか(使う前の局面 before では、つけられた)。特性でつけても、その攻撃役のワザに足りない個数は減って
 * いないとき(特性ではつけられないバトルポケモンが攻撃役で、ベンチポケモンにつけたときなど)だけを数える。手札から
 * つけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)で、手札に 1 枚残しておけば、次の番までにつけてワザを
 * 使える。次の相手の攻撃できぜつするバトルポケモンのワザは、数えない。
 */
function spendsLastEnergyForAttackCost(
  guide: IdealBoardGuide,
  before: GameState,
  after: GameState
): boolean {
  const paysFromHand = (
    state: GameState,
    { attackName, pokemon }: AttackEnergyShortfall
  ): boolean =>
    state.hand.some(
      (card) =>
        isEnergy(card) &&
        guide.countUnpaidAfterAttaching(state, pokemon, attackName, card) === 0
    );
  const inPlayBefore = before.listPokemonInPlay();
  const inPlayAfter = after.listPokemonInPlay();
  const shortfallsAfter = guide.listAttackEnergyShortfalls(after);
  return guide
    .listAttackEnergyShortfalls(before)
    .filter(
      (shortfall) =>
        shortfall.unpaidCount > 0 &&
        (shortfall.pokemon !== before.active ||
          survivesNextOpponentAttack(before, shortfall.pokemon)) &&
        paysFromHand(before, shortfall)
    )
    .some((shortfall) => {
      const index = inPlayBefore.indexOf(shortfall.pokemon);
      const still = shortfallsAfter.find(
        ({ attackName, pokemon }) =>
          attackName === shortfall.attackName &&
          inPlayAfter.indexOf(pokemon) === index
      );
      return (
        still !== undefined &&
        still.unpaidCount >= shortfall.unpaidCount &&
        !paysFromHand(after, still)
      );
    });
}

/** トレーナーズ card を使うときに、手札から選んでトラッシュする枚数。 */
function countHandDiscardsWhenPlayed(card: Card): number {
  return findCardEffects(card, "whenPlayed")
    .flatMap(({ effect }) => effect.steps)
    .reduce(
      (total, step) =>
        step.operation === "discardFromHand" ? total + step.minCount : total,
      0
    );
}

/**
 * トレーナーズ card を使うと、理想の盤面に足りないカードを手札からトラッシュすることになるか。card のほかの手札を、
 * 残したい度合い(rateHandCardsToKeep)の小さい順にトラッシュするとして数える。
 */
function discardsBoardPieceWhenPlayed(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  const discardCount = countHandDiscardsWhenPlayed(card);
  if (discardCount === 0) {
    return false;
  }
  const ownIndex = state.hand.indexOf(card);
  const others = state.hand.filter((_, index) => index !== ownIndex);
  return sortByKeys(
    rateHandCardsToKeep(guide, state, others),
    ({ keepValue }) => [keepValue]
  )
    .slice(0, discardCount)
    .some(({ keepValue }) => keepValue >= KEEP_VALUE.boardPiece);
}

/**
 * トレーナーズ card を使うと、手札の枚数が減るか(card を除いて数える)。手札をすべて山札に戻して引くカードなら、戻す枚数より
 * 引く枚数が少ないとき。引く枚数は効果の条件(自分のサイドの残りなど)で変わるので、複製の上で使って数える。
 */
function shrinksHandWhenPlayed(state: GameState, card: Card): boolean {
  const trial = state.clone(createSeededRandom(1));
  const context: EffectContext = {
    choices: firstCandidateChoices,
    state: trial,
  };
  if (!(trial.hand.includes(card) && canPlayTrainerIfInHand(context, card))) {
    return false;
  }
  performAction(context, { card, kind: "playTrainer" });
  return trial.hand.length < state.hand.length - 1;
}

/**
 * 手札をすべて山札に戻すカード card を使うと、手札の、手放したくないものを手放すか。
 * - 進化の道がそろった攻撃役が手札にあり、使うと手札の枚数が減る(shrinksHandWhenPlayed)。戻す枚数以上を引けるなら、
 *   進化の道のカードを戻しても、得る枚数のほうが多い(少ない手札で進化の道を抱えたまま、引き直さずに番を重ねない)
 * - 足りないカードを山札から加えられるサポート(givesUpSearchingSupporter)
 */
function shufflesAwayHandWorthKeeping(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return (
    shufflesHandIntoDeck(card) &&
    ((guide.holdsAttackerRouteInHand(state) &&
      shrinksHandWhenPlayed(state, card)) ||
      givesUpSearchingSupporter(guide, state, card))
  );
}

/**
 * トレーナーズ card を使うと、手放すものがあるか、得るものが無いか。
 * - 使っても何も起きないカードと、山札を探すだけで、ほしいカードを 1 枚も加えられないサポート(手札に、ほかのサポートが
 *   あるとき。gainsNothingWhenPlayed)
 * - バトル場とベンチを入れ替えるだけのカード(デッキに入っている枚数しか使えない)
 * - 場のポケモンを手札に戻すカード(戻したポケモンの進化とエネルギーを場から失い、カードは、次の相手の攻撃できぜつする
 *   バトルポケモンを戻してサイドを取られなくするのに、もう使えなくなる。その使い方は手がかりが勧める)
 * - 手札をすべて山札に戻すカードで、手札に、進化の道がそろった攻撃役があって、使うと手札の枚数が減るときと、足りない
 *   カードを山札から加えられるサポートがあるとき(shufflesAwayHandWorthKeeping)
 * - 手札をトラッシュして山札を探すカードで、ほしいカードを手札に加えられないときと、理想の盤面に足りないカードを
 *   トラッシュすることになるとき
 */
function losesSomethingWhenPlayed(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return (
    gainsNothingWhenPlayed(guide, state, card) ||
    onlySwitchesActive(card) ||
    hasOperation(card, ["returnPokemonToHand"]) ||
    shufflesAwayHandWorthKeeping(guide, state, card) ||
    (discardsFromHandWhenPlayed(card) &&
      (countWantedCardsSearchedBy(guide, state, card) === 0 ||
        discardsBoardPieceWhenPlayed(guide, state, card) ||
        // サポートで加えたカードを見てから使えば、トラッシュするカードと探すカードを決められる。先に使って得るものは無い
        findSupporterToPlayThisTurn(guide, state, state.hand) !== undefined))
  );
}

/**
 * トレーナーズ card を使っても、得るものが無いか。使っても何も起きないカードと、山札を探すだけで、ほしいカードを 1 枚も
 * 加えられないサポート(手札に、ほかのサポートがあるとき)。サポートは番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)
 * なので、得るものなしに使うと、ほかのサポートをその番に使えなくなる。ほかのサポートが手札に無ければ、失うものは無い。
 */
function gainsNothingWhenPlayed(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return (
    hasNoEffectWhenPlayed(card) ||
    (classifyOnceInTurnKind(card) === "supporter" &&
      searchesDeckForNothingWanted(guide, state, card) &&
      state.hand.some(
        (held) =>
          held.name !== card.name &&
          classifyOnceInTurnKind(held) === "supporter"
      ))
  );
}

/**
 * card をベンチに出すと、要るベンチの空きが足りなくなるか。要る空きは、理想の盤面に足りないポケモンを出すための空きと、
 * これから出せる攻撃役のための空き(takesBenchSlotOfNextAttacker)。card が足りないポケモンそのものなら、足りなくならない。
 */
function takesBenchSlotStillNeeded(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return (
    (!guide.listPiecesToPlay(state).includes(card.name) &&
      countEmptyBenchSlots(state) <= guide.countBenchSlotsStillNeeded(state)) ||
    takesBenchSlotOfNextAttacker(guide, state, card)
  );
}

/**
 * 手札のポケモンをベンチに出す手 action(ベンチに出す手と、手札で使ってベンチに出る特性)が、要るベンチの空きを埋めるか
 * (takesBenchSlotStillNeeded)、出しても得るものが無いか(gainsNothingOnBench)。場のポケモンが 1 匹だけのときにベンチに
 * 出すたねポケモン(findBasicToBenchWhenAlone)は、どちらにも数えない。
 */
function entersBenchTakingNeededSlot(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"placeOnBench"> | ActionOf<"useAbilityFromHand">
): boolean {
  return (
    (action.kind === "placeOnBench" ||
      entersBenchFromHandByAbility(action.card)) &&
    action.card !== findBasicToBenchWhenAlone(guide, state) &&
    (takesBenchSlotStillNeeded(guide, state, action.card) ||
      gainsNothingOnBench(guide, state, action.card))
  );
}

/** card が、攻撃役かその進化の系統、または理想の盤面に足りないポケモンか。場に出すと、盤面に近づく。 */
function isPlayedForBoard(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return (
    guide.findAttackNameOf(card.name) !== undefined ||
    guide.isAttackerLinePokemon(state, card.name) ||
    guide.listPiecesToPlay(state).includes(card.name)
  );
}

/**
 * card をベンチに出しても、得るものが無いか。次のどれにも当たらないとき。
 * - 攻撃役かその進化の系統、または理想の盤面に足りないポケモン(isPlayedForBoard)
 * - 手札からベンチに出したときに働く特性を持つ
 * - ベンチに、失ってよいポケモンがいない(これから使う攻撃役として失えないポケモンと、まだ作ろうとする盤面に書かれた
 *   ポケモンだけ)。バトルポケモンがきぜつした後にバトル場へ出して、相手の攻撃を受けさせるポケモンになる
 * 得るものが無いポケモンは、手札に持っておけば、後からベンチに出せる。先に出すと、ベンチの空き(5 匹まで。
 * docs/pokemon-tcg/basic-rules.md「場」)が減り、後から要るポケモンを出せなくなることがある。
 */
function gainsNothingOnBench(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return !(
    isPlayedForBoard(guide, state, card) ||
    hasAbilityTriggeredWhenPlacedOnBench(card) ||
    state.bench.every(
      (pokemon) =>
        guide.isNeededForAttackers(state, pokemon) ||
        guide.isPursuedBoardPokemon(state, pokemon.name)
    )
  );
}

/**
 * card をベンチに出すと、これから出せる攻撃役(guide.awaitsAnotherAttackerOnBench)のためのベンチの空きが無くなるか。
 * card が攻撃役かその進化の系統、または理想の盤面に足りないポケモンなら、無くならない。攻撃役でないポケモンを出して得るのは
 * 場のポケモンが 1 匹増えることで、失うのは、次の攻撃役を出す空きである。攻撃役は相手の攻撃できぜつしていくので、次の
 * 攻撃役を出せないと、ワザを使えない番ができる。
 */
function takesBenchSlotOfNextAttacker(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): boolean {
  return (
    !isPlayedForBoard(guide, state, card) &&
    countEmptyBenchSlots(state) <=
      guide.countBenchSlotsStillNeeded(state) + 1 &&
    guide.awaitsAnotherAttackerOnBench(state)
  );
}

/**
 * 手札のたねポケモンのうち、場の攻撃役がきぜつした後の次の攻撃役へ進化できるもの(guide.seedsNextAttacker)を、ベンチに
 * 出す手。攻撃役は相手の攻撃できぜつし、場に出たばかりのポケモンはその番に進化できない(docs/pokemon-tcg/basic-rules.md
 * 77 行)ので、次の攻撃役のたねポケモンは、攻撃役のカードを引く前に場に出しておく。理想の盤面に足りないポケモンを出す
 * ためのベンチの空きは、埋めない。
 */
function chooseNextAttackerSeedToBench(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  const { state } = context;
  return listAvailableActions(context, "skipRetreat").find(
    (action) =>
      action.kind === "placeOnBench" &&
      guide.seedsNextAttacker(state, action.card.name) &&
      !takesBenchSlotStillNeeded(guide, state, action.card)
  );
}

/**
 * 攻撃役のカードを手札から場に出す手(ベンチに出す手と、手札で使って場に出る特性)。理想の盤面に足りないカードで
 * なくても、手札のエネルギーをつける前に出す。手札からエネルギーをつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md
 * 72 行)で、先につけると、後から出した攻撃役がその番にワザを使えなくなるため。その 1 回を使った後は選ばない。理想の
 * 盤面に足りないポケモンを出すためのベンチの空きは、埋めない。
 */
function chooseAttackerCardToPutInPlay(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  const { state } = context;
  if (state.hasAttachedEnergy) {
    return undefined;
  }
  return listAvailableHandActions(
    context,
    (card) => guide.findAttackNameOf(card.name) !== undefined
  ).find(
    (action) =>
      (action.kind === "placeOnBench" ||
        action.kind === "useAbilityFromHand") &&
      !takesBenchSlotStillNeeded(guide, state, action.card)
  );
}

/**
 * ポケモン target が、これから使う攻撃役として失えない(guide.isNeededForAttackers)のに、この番にワザを使えず、バトル場に
 * いると次の相手の攻撃できぜつするか。
 */
function isNeededPokemonKnockedOutInActive(
  guide: IdealBoardGuide,
  state: GameState,
  target: PokemonInPlay
): boolean {
  return (
    guide.isNeededForAttackers(state, target) &&
    !survivesNextOpponentAttack(state, target) &&
    !listReadyAttackers(guide, state).some(({ pokemon }) => pokemon === target)
  );
}

/**
 * にげる手 action でバトル場に出すポケモンが、これから使う攻撃役として失えないのに、この番にワザを使えず、次の相手の攻撃で
 * きぜつするか(isNeededPokemonKnockedOutInActive)。番の終わりにバトル場にいるポケモンは次の相手の攻撃を受けるので、
 * 攻撃役を作るためのポケモンを手放す。
 */
function exposesNeededPokemonToKnockOut(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"retreat">
): boolean {
  const target = state.bench[action.benchIndex];
  return (
    target !== undefined &&
    isNeededPokemonKnockedOutInActive(guide, state, target)
  );
}

/**
 * 手札のエネルギーをつける特性の手 action を使っても、攻撃役のエネルギーが進まない(measureEnergyProgress が増えない。
 * つけたエネルギーは、手札に残しておけば、後から攻撃役につけられる)か、spendsLastEnergyForAttackCost になるか。
 */
function spendsHandEnergyByAbilityForNothing(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"useAbility">
): boolean {
  if (!attachesEnergyFromHand(state, action)) {
    return false;
  }
  const trial = state.clone(createSeededRandom(0));
  performAction(
    { choices: createChoicesTowardIdealBoard(guide), state: trial },
    action
  );
  return (
    measureEnergyProgress(guide, trial) <=
      measureEnergyProgress(guide, state) ||
    spendsLastEnergyForAttackCost(guide, state, trial)
  );
}

/**
 * 進化させる手 action で、手札の「たねポケモンを 2 進化ポケモンに進化させるカード」をその番に使えなくなるか
 * (givesUpDirectEvolutionByEvolving)、バトルポケモンを、攻撃役でないポケモンに進化させても次の相手の攻撃できぜつするか
 * (進化のカードを失うだけになる)。
 */
function losesSomethingByEvolving(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"evolve">
): boolean {
  return (
    givesUpDirectEvolutionByEvolving(guide, state, action) ||
    (evolvesActiveIntoNonAttacker(guide, action) &&
      leavesActiveToBeKnockedOut(state, action))
  );
}

/**
 * 手がかりが勧めていないときに、手放すものが無い手のどれよりも確かに良いと分かるまで選ばない手か(search-policy.ts の
 * SearchHint の needsClearGain)。
 * - 手札からのエネルギー(番に 1 回で、つけたら動かせない)
 * - にげる手(番に 1 回で、docs/pokemon-tcg/basic-rules.md 79 行。次の相手の攻撃を受けるポケモンが替わり、バトル場に出した
 *   ポケモンは、にげるためのエネルギーが無ければ次の番に下げられない)
 * - 使うと手放すものがあるトレーナーズ
 * - 手札のエネルギーをつける特性で、攻撃役のエネルギーが進まないものと、次の番までに手札からつけてワザを使うための
 *   エネルギーを、ほかのポケモンにつけて使い切るもの(spendsHandEnergyByAbilityForNothing)
 * - 理想の盤面に足りないポケモンや、これから出せる攻撃役を出すためのベンチの空きを、ほかのポケモンで埋める手と、
 *   ベンチに出しても得るものが無いポケモンを出す手
 * - 手札の「たねポケモンを 2 進化ポケモンに進化させるカード」をその番に使えなくなる進化と、バトルポケモンを、攻撃役で
 *   ないポケモンに進化させても次の相手の攻撃できぜつする進化(進化のカードを失うだけになる)
 * 得になる使い方(攻撃役へのエネルギー、引く特性を持つポケモンやエネルギーの足りた攻撃役をバトル場に出す入れ替え、次の相手の
 * 番のきぜつで取られるサイドを減らす入れ替え、足りないポケモンを出す手)は、手がかりが勧める。
 */
function needsClearGain(
  guide: IdealBoardGuide,
  context: EffectContext,
  action: PlayerAction
): boolean {
  const { state } = context;
  switch (action.kind) {
    case "attachEnergy":
    case "retreat":
      return true;
    case "playTrainer":
      return losesSomethingWhenPlayed(guide, state, action.card);
    case "useAbility":
      return spendsHandEnergyByAbilityForNothing(guide, state, action);
    case "placeOnBench":
    case "useAbilityFromHand":
      return entersBenchTakingNeededSlot(guide, state, action);
    case "evolve":
      return losesSomethingByEvolving(guide, state, action);
    default:
      return false;
  }
}

/**
 * 手札から場に出せる足りないカード、攻撃役へのエネルギー、エネルギーをつける特性が残っている間は、手札をすべて山札に戻す
 * カードを使う手を、比べる行動から除く(探索の filterTurnActions に渡す)。先に場に出しても、後から同じカードを使える。
 * 先に山札に戻すと、場に出せたカードを手放し、引く枚数は変わらないので、得るものが無い。
 *
 * 手札に、理想の盤面に足りないカードと、足りないカードを山札から加えられるサポートの両方がある間も、除く
 * (givesUpSearchingSupporter)。サポートは番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)なので、探せるサポートを
 * この番に使い、手札を山札に戻すサポートを次の番に使えば、どちらも使える。先に山札に戻すと、足りないカードと探せる
 * サポートの両方を手放す。
 */
export function deferHandShuffleUntilPiecesPlayed(
  guide: IdealBoardGuide,
  context: EffectContext,
  actions: readonly PlayerAction[]
): readonly PlayerAction[] {
  if (
    !actions.some(
      (action) =>
        action.kind === "playTrainer" && shufflesHandIntoDeck(action.card)
    )
  ) {
    return actions;
  }
  const remaining =
    chooseBoardBuildingAction(guide, context) ??
    chooseEnergyAttachmentTowardIdealBoard(guide, context) ??
    chooseEnergyAbilityGainingAttackerEnergy(
      guide,
      context,
      createChoicesTowardIdealBoard(guide)
    );
  const { state } = context;
  const holdsPiece = guide
    .listPiecesToPlay(state)
    .some((name) => state.countInHand(name) > 0);
  return actions.filter(
    (action) =>
      !(
        action.kind === "playTrainer" &&
        shufflesHandIntoDeck(action.card) &&
        (remaining !== undefined ||
          (holdsPiece && givesUpSearchingSupporter(guide, state, action.card)))
      )
  );
}

/**
 * 手札のエネルギーをつける手 action が、エネルギーがついていない間だけ働く特性を持つポケモン
 * (guide.keepsAbilityByStayingWithoutEnergy)から、その特性を、進化するまで残らないエネルギー
 * (keepsEnergyUntilEvolved でない)のために失わせるか。
 */
function givesUpAbilityByAttachingForNothing(
  guide: IdealBoardGuide,
  state: GameState,
  action: PlayerAction
): boolean {
  if (action.kind !== "attachEnergy") {
    return false;
  }
  const target = state.listPokemonInPlay()[action.targetIndex];
  return (
    target !== undefined &&
    guide.keepsAbilityByStayingWithoutEnergy(target) &&
    !keepsEnergyUntilEvolved(guide, state, target)
  );
}

/**
 * 探索が比べる番の中の行動から、選ぶ理由の無いものを除く(探索の filterTurnActions に渡す)。
 * - 場のポケモンが 1 匹だけのときの、場のポケモンを手札に戻すカード。使うと、場にポケモンがいなくなって負ける
 *   (docs/pokemon-tcg/basic-rules.md 98 行)。どの手でも負ける局面では試しの点数がすべて並ぶので、比べる前に除く
 * - エネルギーがついていない間だけ働く特性を、進化するまで残らないエネルギーのために失わせる、手札からのエネルギー
 *   (givesUpAbilityByAttachingForNothing)。手札のエネルギーをつける特性を持つポケモンが場に出れば、後から攻撃役に
 *   つけられる(開発責任者の 2026-12-02 の指摘)。試しの点数のぶれで選ばれないよう、比べる前に除く
 * - 手札をすべて山札に戻すカードのうち、deferHandShuffleUntilPiecesPlayed が除くもの
 */
export function filterTurnActionsTowardIdealBoard(
  guide: IdealBoardGuide,
  context: EffectContext,
  actions: readonly PlayerAction[]
): readonly PlayerAction[] {
  const { state } = context;
  return deferHandShuffleUntilPiecesPlayed(
    guide,
    context,
    actions.filter(
      (action) =>
        !(
          (action.kind === "playTrainer" &&
            state.bench.length === 0 &&
            hasOperation(action.card, ["returnPokemonToHand"])) ||
          givesUpAbilityByAttachingForNothing(guide, state, action)
        )
    )
  );
}

/**
 * 対戦の準備でベンチに出さず、手札に持っておくたねポケモンか。手札からベンチに出したときに働く特性を持つたねポケモンは、
 * 対戦の準備でベンチに出すと、その特性を使えない(カードの記録の裁定。engine.ts の setupGame)。番の中で出せば使える。
 * 相手の 1 回目の番の攻撃のダメージは 0(battle-style-solo-play-rules.ts)なので、最初の自分の番まで手札に持っていても、
 * 場のポケモンがいなくなることは無い。
 */
function keepsInHandAtSetup(card: Card): boolean {
  return hasAbilityTriggeredWhenPlacedOnBench(card);
}

/**
 * 手がかりが、いつもの手順では選ばない手(chooseActionGainingPrizes)を勧めるかを決めるときに、見えていないカードの並びを
 * 何通り試すか。実際の対戦の手は 1 回しか選ばないので、試し回しの手順(1 通り)より多く試して、並び 1 つの運で決めない。
 */
const GAIN_TRIAL_COUNT_OF_HINT = 8;

/**
 * 探索に渡す手がかり(search-policy.ts の SearchHint の、点数の差の幅を除いた部分)。試し回しの手順が、乱数を使わずに選ぶ手を
 * 勧める。番の中の行動は、引く特性、理想の盤面に足りないカードを場に出す手、ほしいカードを山札から加えられるグッズ、
 * 次の攻撃役へ進化できるたねポケモンと攻撃役のカードを場に出す手、攻撃役へのエネルギー(番の終わりにトラッシュされる
 * エネルギーは、サポートとエネルギーをつける特性の後)、足りないカードを探せるサポート、エネルギーをつける特性、ワザを使う
 * 攻撃役をバトル場に出す手、次の相手の番のきぜつで取られるサイドを減らすためにバトルポケモンを替える手(試し回しの手順に
 * ほかの手が残っていないときだけ)、バトルポケモンの進化の順に、最初に選べるもの。どれも選べなければ、何も勧めない。
 *
 * chooseBeforeEndingTurn は、探索が番を終えると決めたときに選ぶ手(探索の chooseBeforeEndingTurn に渡す)。次の相手の番の
 * きぜつで取られるサイドを減らすためにバトルポケモンを替える手を、試し回しの手順にほかの手が残っていても選ぶ。探索が
 * 使わないと決めた手(得るものの無いグッズなど)が手札に残っていると、番の中の行動としては勧められないままになるため。
 */
export function createIdealBoardHint(guide: IdealBoardGuide): {
  readonly chooseActiveAtSetup: (basics: readonly Card[]) => Card | undefined;
  readonly chooseAttack: (context: EffectContext) => UsableAttack | undefined;
  readonly chooseBeforeEndingTurn: (
    context: EffectContext
  ) => PlayerAction | undefined;
  readonly chooseTurnAction: (
    context: EffectContext
  ) => PlayerAction | undefined;
  readonly choices: EffectChoices;
  readonly keepsInHandAtSetup: (card: Card) => boolean;
  readonly needsClearGain: (
    context: EffectContext,
    action: PlayerAction
  ) => boolean;
} {
  const choices = createChoicesTowardIdealBoard(guide);
  // 次の相手の番までを複製の上で進めて比べる選び方は、試し回しの手順と同じものを使う(乱数で選ぶ手は通らない)
  const planner = createIdealBoardTurnPlanner(
    guide,
    0,
    GAIN_TRIAL_COUNT_OF_HINT
  );
  /** 場にポケモンを出す手と、そのためのカードを手札に加える手。 */
  const choosePokemonPlacement = (
    context: EffectContext
  ): PlayerAction | undefined =>
    chooseActiveDraw(context) ??
    planner.chooseBenchUseTakingLastPrizes(context) ??
    choosePokemonToPutInPlay(guide, context) ??
    chooseItemSearchingWantedCards(
      guide,
      context.state,
      listAvailableHandActions(context, (card) => !isEnergy(card))
    ) ??
    chooseNextAttackerSeedToBench(guide, context) ??
    chooseAttackerCardToPutInPlay(guide, context);
  /** エネルギーをつける手と、ワザを使う攻撃役をバトル場に出す手。 */
  const chooseAttackPreparation = (
    context: EffectContext
  ): PlayerAction | undefined =>
    chooseSupporterSearchingWantedCards(
      guide,
      context.state,
      listAvailableActions(context, "skipRetreat")
    ) ??
    planner.chooseEnergyAbilityInPlaceOfAttachment(context) ??
    planner.chooseLastingEnergyAttachment(context) ??
    // ベンチにしかつけられない特性があるので、攻撃役をバトル場に出す前に使う
    chooseEnergyAbilityGainingAttackerEnergy(guide, context, choices) ??
    planner.chooseEnergyAttachmentAfterOtherActions(context) ??
    planner.chooseRemainingSupporter(context) ??
    planner.chooseSwitchToAttackerOfTurn(context) ??
    planner.chooseActiveChangeAfterOtherActions(context) ??
    chooseActiveEvolutionIntoNonAttacker(guide, context);
  return {
    choices,
    chooseActiveAtSetup: (basics) =>
      basics.find((card) => guide.isWantedInActive(card.name)),
    chooseAttack: (context) => chooseAttackTowardIdealBoard(guide, context),
    chooseBeforeEndingTurn: (context) =>
      planner.chooseActiveChangeBeforeKnockOut(context),
    chooseTurnAction: (context) =>
      choosePokemonPlacement(context) ??
      planner.chooseActionGainingPrizes(context) ??
      chooseAttackPreparation(context),
    keepsInHandAtSetup,
    needsClearGain: (context, action) => needsClearGain(guide, context, action),
  };
}

/**
 * 理想の盤面に近づく手を選ぶ、試し回しの手順を作る。seed は、残りの行動を乱数で選ぶための種。
 */
/** 局面の複製の上で、次の自分の番の前までを進めた結果。 */
interface TrialResult {
  /** 次の自分の番の前までに負けたか。 */
  readonly lost: boolean;
  readonly opponentRemaining: number;
  readonly ownRemaining: number;
}

/** いつもの手順では選ばない手 action と、複製の上で試すときに action に続けて行う手 followUp。 */
interface GainCandidate {
  readonly action: PlayerAction;
  readonly followUp?: (trial: EffectContext) => void;
}

/** 番の残りを複製の上で進めた結果(tryRestOfOwnTurn)。試した並びぶんの合計。 */
interface RestOfTurnResult {
  /** 番の終わりの、攻撃役のエネルギーの進み具合(measureEnergyProgress)。 */
  readonly energyProgress: number;
  /** 番の終わりの、自分のサイドの残り。 */
  readonly ownRemaining: number;
}

/** 複製の上で試した手の並びと、その結果。 */
interface TriedChange {
  readonly actions: readonly PlayerAction[];
  readonly result: TrialResult;
}

export function createIdealBoardPlayout(
  guide: IdealBoardGuide,
  seed: number
): PlayingPolicy {
  return createIdealBoardTurnPlanner(guide, seed).policy;
}

/**
 * 試し回しの手順 policy と、その中で使う選び方のうち、探索に渡す手がかり(createIdealBoardHint)も使うもの。手札の
 * エネルギーをつける手(番の終わりにトラッシュされるエネルギーは、ほかの手の後)、ワザを使う攻撃役をバトル場に出す手、
 * きぜつの前にバトルポケモンを替える手。
 */
function createIdealBoardTurnPlanner(
  guide: IdealBoardGuide,
  seed: number,
  gainTrialCount = 1
) {
  let random = createSeededRandom(seed);
  const pickAtRandom = <T>(items: readonly T[]): T | undefined =>
    items[Math.floor(random.nextFloat() * items.length)];
  const choices = createChoicesTowardIdealBoard(guide);

  /**
   * 手札のエネルギーをつける特性を使っても、攻撃役(まだ場にいない攻撃役へ進化するポケモンを含む)のエネルギーが増えなかった
   * 番。その番はもう使わない。攻撃役のエネルギーが増えるあいだは、ワザに足りた後も使う(場のエネルギーが多いほどダメージが
   * 増えるワザや、使うたびにエネルギーをトラッシュするワザがあるため)。
   */
  let turnWithoutEnergyAbilityGain = -1;

  /**
   * 手札のエネルギーをつける特性の手のうち、使うと攻撃役のエネルギーが進み(measureEnergyProgress。きぜつするまでに
   * ワザに使える枚数を超える分は、進んだことにならない)、使った後の局面が accepts に合うもの。複製の上で使って確かめる。
   */
  const findEnergyAbilityGainingProgress = (
    context: EffectContext,
    accepts: (after: GameState) => boolean
  ): ActionOf<"useAbility"> | undefined => {
    const { state } = context;
    return listAvailableAbilityActions(context).find((action) => {
      if (!attachesEnergyFromHand(state, action)) {
        return false;
      }
      const after = state.clone(createSeededRandom(seed));
      performAction({ choices, state: after }, action);
      return (
        measureEnergyProgress(guide, after) >
          measureEnergyProgress(guide, state) && accepts(after)
      );
    });
  };

  /** 次の番までに手札からつけてワザを使うためのエネルギーは、特性で使い切らない(spendsLastEnergyForAttackCost)。 */
  const chooseEnergyAbility = (
    context: EffectContext
  ): ActionOf<"useAbility"> | undefined =>
    turnWithoutEnergyAbilityGain === context.state.turn
      ? undefined
      : findEnergyAbilityGainingProgress(
          context,
          (after) => !spendsLastEnergyForAttackCost(guide, context.state, after)
        );

  const listLeftoverActions = (context: EffectContext): PlayerAction[] => {
    const { state } = context;
    // 理想の盤面に足りないポケモンと、これから出せる攻撃役を出すベンチの空きは、ほかのポケモンで埋めない
    const hasSpareBenchSlot =
      countEmptyBenchSlots(state) > guide.countBenchSlotsStillNeeded(state);
    const fitsOnBench = (card: Card): boolean =>
      hasSpareBenchSlot &&
      !takesBenchSlotOfNextAttacker(guide, state, card) &&
      !gainsNothingOnBench(guide, state, card);
    return listAvailableActions(context, "skipRetreat").filter((action) => {
      switch (action.kind) {
        case "endTurn":
        case "attachEnergy":
          return false;
        case "playTrainer":
          // 場のポケモンを動かすカードは、入れ替えを選ぶ手順に任せる。使うと手放すものがあるか、得るものが無いカード
          // (losesSomethingWhenPlayed)も使わない
          return !(
            repositionsOwnPokemon(action.card) ||
            losesSomethingWhenPlayed(guide, state, action.card)
          );
        case "placeOnBench":
          return fitsOnBench(action.card);
        case "useAbility":
          return !attachesEnergyFromHand(state, action);
        case "evolve":
          return !(
            evolvesActiveIntoNonAttacker(guide, action) ||
            givesUpDirectEvolutionByEvolving(guide, state, action)
          );
        default:
          return true;
      }
    });
  };

  /**
   * 残りの行動のうち、手札を山札に戻すサポートより先に使うもの。サポートは 1 回の番に 1 枚しか使えない
   * (docs/pokemon-tcg/basic-rules.md 75 行)ので、乱数では選ばない。足りないカードを山札からいちばん多く手札に
   * 加えられるサポートを先に使い、それが無ければ、ほかの行動を乱数で選ぶ。ほかの行動も無くなったら、残りのサポートの
   * うち、手札を山札に戻さず、使って得るものがあるもの(searchesDeckForNothingWanted でないもの)を使う。手札に加わったカード(攻撃役のカードなど)を見てから、後に回したエネルギーを
   * つけるため。手札を山札に戻すサポートは、エネルギーをつけた後に使う(chooseLastAction)。
   */
  const chooseLeftoverActionBeforeHandShuffle = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const candidates = listLeftoverActions(context);
    return (
      chooseSupporterSearchingWantedCards(guide, context.state, candidates) ??
      pickAtRandom(candidates.filter((action) => !isSupporterAction(action))) ??
      rankSupporterActions(guide, context.state, candidates).find(
        ({ card }) =>
          !(
            shufflesHandIntoDeck(card) ||
            searchesDeckForNothingWanted(guide, context.state, card)
          )
      )
    );
  };

  /**
   * context の局面の複製(見えていないカードは混ぜ直す)の上で、actions を順に行った局面。試しに使う。sample を変えると、
   * 見えていないカードの並びが変わる。
   */
  const performOnClone = (
    context: EffectContext,
    actions: readonly PlayerAction[],
    sample = 0
  ): EffectContext => {
    const state = context.state.clone(createSeededRandom(seed + sample));
    state.remixUnseenCards();
    const trial: EffectContext = { choices, state };
    for (const action of actions) {
      performAction(trial, action);
    }
    return trial;
  };

  /** context の局面の複製の上で actions を順に行い、その番のワザと次の相手の番までを、この手順で進めた結果。 */
  const tryUntilNextOwnTurn = (
    context: EffectContext,
    actions: readonly PlayerAction[]
  ): TrialResult => {
    const trial = performOnClone(context, actions);
    const { state } = trial;
    advanceBattleStyleSoloPlay(trial, policy, "ownTurnAttack", "ownTurnStart");
    return {
      lost:
        state.decision !== undefined &&
        state.decision.reason !== "ownPrizesTaken",
      opponentRemaining: state.opponentRemainingPrizeCount,
      ownRemaining: state.prizes.length,
    };
  };

  /**
   * candidates(順に行う手の並び)のうち、自分が取るサイドを減らさずに、取られるサイドを stay(何もしないとき)より
   * いちばん減らせるもの。同じなら、先に並んだもの。何もしないと次の自分の番までに負けるなら、自分が取るサイドが減る手も
   * 選ぶ(負ければ、その番のワザで取ったサイドは意味が無い)。
   */
  const findBestChange = (
    context: EffectContext,
    stay: TrialResult,
    candidates: readonly (readonly PlayerAction[])[]
  ): TriedChange | undefined => {
    let best: TriedChange | undefined;
    for (const actions of candidates) {
      const result = tryUntilNextOwnTurn(context, actions);
      if (
        !result.lost &&
        (stay.lost || result.ownRemaining <= stay.ownRemaining) &&
        result.opponentRemaining > (best?.result ?? stay).opponentRemaining
      ) {
        best = { actions, result };
        if (
          result.opponentRemaining === context.state.opponentRemainingPrizeCount
        ) {
          break;
        }
      }
    }
    return best;
  };

  /**
   * にげる手 change でバトル場に出すポケモンを失う損(小さいほど損が少ない)。まだ作ろうとする盤面に、場にいると書かれた
   * ポケモン(失うと盤面を作り直す)、ついているエネルギーの枚数(きぜつすると失う)、きぜつすると攻撃役を作れなくなるか
   * (losesMeansToBuildAttackersAsWall)の順。にげる手でなければ、損は無い。
   */
  const rateLossOfExposedPokemon = (
    state: GameState,
    change: PlayerAction
  ): number[] => {
    const target =
      change.kind === "retreat" ? state.bench[change.benchIndex] : undefined;
    return target === undefined
      ? [0, 0, 0]
      : [
          guide.isPursuedBoardPokemon(state, target.name) ? 1 : 0,
          target.energies.length,
          losesMeansToBuildAttackersAsWall(state, target) ? 1 : 0,
        ];
  };

  /**
   * 手札の、盤面に要らないたねポケモン(isPlayedForBoard でないもの)をベンチに出して、にげる手 retreat と同じ
   * エネルギーのトラッシュでバトル場に出す、手の並び。場のポケモンを失わずに、次の相手の攻撃を受けさせるため。
   */
  const listSacrificesFromHand = (
    context: EffectContext,
    retreat: ActionOf<"retreat"> | undefined
  ): PlayerAction[][] => {
    const { state } = context;
    if (retreat === undefined) {
      return [];
    }
    return listAvailableHandActions(
      context,
      (card) => isBasicPokemon(card) && !isPlayedForBoard(guide, state, card)
    )
      .filter((action) => action.kind === "placeOnBench")
      .map((placement) => [
        placement,
        { ...retreat, benchIndex: state.bench.length },
      ]);
  };

  /**
   * 手札のエネルギーをバトルポケモンにつけてから、にげる手の並び。にげるためのエネルギーが足りないバトルポケモンを、ベンチに
   * 下げるため。番の終わりに自分でトラッシュされるエネルギー(つけても、この番にしか使えない)を先に並べ、バトル場に出すポケモンは
   * 失って損の少ない順(rateLossOfExposedPokemon)に並べる。これから使う攻撃役として失えないポケモンを、次の相手の攻撃で
   * きぜつするのにバトル場に出す並び(exposesNeededPokemonToKnockOut)は除く。にげる手がもうあるときは空。
   */
  const listRetreatsPaidFromHand = (
    context: EffectContext
  ): PlayerAction[][] => {
    const { state } = context;
    if (listAvailableRetreatActions(state).length > 0) {
      return [];
    }
    const attachments = sortByKeys(
      listAvailableHandActions(context, isEnergy).filter(
        (action): action is ActionOf<"attachEnergy"> =>
          action.kind === "attachEnergy" && action.targetIndex === 0
      ),
      ({ card }) => [isDiscardedAtEndOfOwnTurn(card) ? 0 : 1]
    );
    return attachments.flatMap((attachment) => {
      const trial = state.clone(createSeededRandom(seed));
      performAction({ choices, state: trial }, attachment);
      return sortByKeys(listAvailableRetreatActions(trial), (retreat) =>
        rateLossOfExposedPokemon(trial, retreat)
      )
        .filter(
          (retreat) => !exposesNeededPokemonToKnockOut(guide, trial, retreat)
        )
        .map((retreat) => [attachment, retreat]);
    });
  };

  /**
   * 手札のポケモンを出してバトル場に出す手 sacrifice を、場のポケモンをバトル場に出す手 safe より選ぶか。取られるサイドが少ないか、
   * 同じで、safe がバトル場に出すポケモンを失うと損があるとき(rateLossOfExposedPokemon)。
   */
  const prefersSacrifice = (
    state: GameState,
    safe: TriedChange | undefined,
    sacrifice: TriedChange
  ): boolean => {
    const first = safe?.actions[0];
    if (safe === undefined || first === undefined) {
      return true;
    }
    return (
      sacrifice.result.opponentRemaining > safe.result.opponentRemaining ||
      (sacrifice.result.opponentRemaining === safe.result.opponentRemaining &&
        rateLossOfExposedPokemon(state, first).some((loss) => loss > 0))
    );
  };

  /** この番にワザを使える攻撃役と、それをバトル場に出す手(バトルポケモンなら way は無い)。出せない攻撃役は除く。 */
  const listReadyAttackersWithWays = (
    context: EffectContext
  ): ReadyAttackerWithWay[] => {
    const { state } = context;
    if (!state.canAttack()) {
      return [];
    }
    const attackers = new Set(
      listReadyAttackers(guide, state).map(({ pokemon }) => pokemon)
    );
    return [...attackers].flatMap((pokemon): ReadyAttackerWithWay[] => {
      if (pokemon === state.active) {
        return [{ pokemon, way: undefined }];
      }
      const way = findWayToActive(context, pokemon);
      return way === undefined ? [] : [{ pokemon, way }];
    });
  };

  /**
   * この番にワザを使える攻撃役 attackers(2 匹以上)から、ワザを使う攻撃役を選ぶ。それぞれをバトル場に出して、その番のワザと
   * 次の相手の番までを複製の上で進め、負けない、自分のサイドの残りが少ない、相手のサイドの残りが多い、の順に比べる。
   * 同じなら、番の終わりにトラッシュされるエネルギーがついた攻撃役(この番に使わないと、そのエネルギーを失う)、
   * バトルポケモン(にげる手も入れ替えるカードも使わずに済む)、バトル場に出したい順(rankAsNewActive)で選ぶ。
   */
  const chooseAttackerOfTurn = (
    context: EffectContext,
    attackers: readonly ReadyAttackerWithWay[]
  ): ReadyAttackerWithWay | undefined => {
    const wanted = rankAsNewActive(
      guide,
      context.state,
      attackers.map(({ pokemon }) => pokemon)
    );
    return sortByKeys(attackers, ({ pokemon, way }) => {
      const result = tryUntilNextOwnTurn(
        context,
        way === undefined ? [] : [way]
      );
      return [
        result.lost ? 1 : 0,
        result.ownRemaining,
        -result.opponentRemaining,
        pokemon.energies.some(isDiscardedAtEndOfOwnTurn) ? 0 : 1,
        way === undefined ? 0 : 1,
        wanted.indexOf(pokemon),
      ];
    })[0];
  };

  /**
   * 攻撃役をバトル場に出す手 way を行ってワザを使うと、次の自分の番までに負け、way を行わなければ負けない替え方があるか。
   * ワザを使っても自分のサイドを取り切れず、ワザを使ったポケモンが次の相手の攻撃できぜつして、相手がサイドを取り切る
   * とき。負ければ、その番のワザで取ったサイドは意味が無い。
   */
  const losesOnlyByBringingOutAttacker = (
    context: EffectContext,
    way: PlayerAction
  ): boolean =>
    tryUntilNextOwnTurn(context, [way]).lost &&
    (!tryUntilNextOwnTurn(context, []).lost ||
      chooseActiveChangeBeforeKnockOut(context) !== undefined);

  /**
   * エネルギーの足りた攻撃役をバトル場に出す手(chooseSwitchToReadyAttacker)。この番にワザを使える攻撃役が 2 匹以上いれば、
   * 次の相手の番までを進めて比べて選ぶ(chooseAttackerOfTurn)。出してワザを使うと負け、出さなければ負けないなら、出さない
   * (losesOnlyByBringingOutAttacker)。
   */
  const chooseSwitchToAttackerOfTurn = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const attackers = listReadyAttackersWithWays(context);
    const way =
      attackers.length < 2
        ? chooseSwitchToReadyAttacker(guide, context)
        : chooseAttackerOfTurn(context, attackers)?.way;
    return way !== undefined && losesOnlyByBringingOutAttacker(context, way)
      ? undefined
      : way;
  };

  /** エネルギーをつける手 attachment で、つける先のポケモンが、エネルギーがついていない間だけ働く特性を失うか。 */
  const givesUpAbilityByAttachment = (
    state: GameState,
    attachment: ActionOf<"attachEnergy">
  ): boolean => {
    const target = state.listPokemonInPlay()[attachment.targetIndex];
    return (
      target !== undefined && guide.keepsAbilityByStayingWithoutEnergy(target)
    );
  };

  /** context の局面の複製の上で actions を順に行い、その番のワザと番の終わりまでを、この手順で進めた結果。 */
  const tryUntilEndOfOwnTurn = (
    context: EffectContext,
    actions: readonly PlayerAction[]
  ): { readonly energyCount: number; readonly ownRemaining: number } => {
    const trial = performOnClone(context, actions);
    const { state } = trial;
    advanceBattleStyleSoloPlay(trial, policy, "ownTurnAttack", "opponentTurn");
    return {
      energyCount: state
        .listPokemonInPlay()
        .reduce((total, { energies }) => total + energies.length, 0),
      ownRemaining: state.prizes.length,
    };
  };

  /** 複製の上でその番の残りを試している間は真。試しの中では、試しを重ねない。 */
  let isTryingRestOfTurn = false;

  /**
   * 取るサイドが増える手の試し(chooseActionGainingPrizes)で、どの手も選ばなかった局面。特性のたねポケモンを出す手は
   * 1 回の番に 1 度だけ比べ(その番を覚える)、攻撃役をベンチに下げる手は、手札のエネルギーが増えるまで比べ直さない
   * (番に 100 を掛けて手札のエネルギーの枚数を足した数を覚える。下げて得るのは、手札のエネルギーをつけられること)。
   * 引く特性のために入れ替えるカードを使う手も、1 回の番に 1 度だけ比べる。lastPrizes は、ベンチの空きを特性のたねポケモンに
   * 使ってもこの番に取り切れなかった番(chooseBenchUseTakingLastPrizes)。
   */
  const declinedGainTrials = {
    lastPrizes: new WeakMap<GameState, number>(),
    placements: new WeakMap<GameState, number>(),
    switchesToDraw: new WeakMap<GameState, number>(),
    waysToBench: new WeakMap<GameState, number>(),
  };

  /**
   * context の局面の複製の上で actions を順に行い、その番の残りの行動とワザ、番の終わりまでを、この手順で進めた後の、
   * 自分のサイドの残りと、攻撃役のエネルギーの進み具合。見えていないカードの並びを gainTrialCount 通りに変えて試し、合計を返す。試しの中で乱数で選ぶ
   * 手は、並びごとに決まった種で選ぶ(actions を変えて比べるときに、同じ並びと同じ乱数で比べるため)。followUp は、
   * actions の後に、複製の上で続けて行う手(actions で手札に加えたカードを場に出す、など)。
   */
  const tryRestOfOwnTurn = (
    context: EffectContext,
    actions: readonly PlayerAction[],
    followUp?: (trial: EffectContext) => void
  ): RestOfTurnResult => {
    const turnWithoutGain = turnWithoutEnergyAbilityGain;
    const randomOfTurn = random;
    isTryingRestOfTurn = true;
    let ownRemaining = 0;
    let energyProgress = 0;
    for (let sample = 0; sample < gainTrialCount; sample += 1) {
      random = createSeededRandom(seed + sample);
      const trial = performOnClone(context, actions, sample);
      followUp?.(trial);
      policy.playTurn(trial);
      advanceBattleStyleSoloPlay(
        trial,
        policy,
        "ownTurnAttack",
        "opponentTurn"
      );
      ownRemaining += trial.state.prizes.length;
      energyProgress += measureEnergyProgress(guide, trial.state);
    }
    isTryingRestOfTurn = false;
    random = randomOfTurn;
    turnWithoutEnergyAbilityGain = turnWithoutGain;
    return { energyProgress, ownRemaining };
  };

  /**
   * 理想の盤面に書かれていない、手札からベンチに出したときに働く特性を持つたねポケモンを、ベンチに出す手。出して失うのは
   * ベンチの空き 1 つで、得るのは特性の効果(山札からサポートを加える、など)。
   */
  const listPlacementsForAbility = (context: EffectContext): PlayerAction[] =>
    listAvailableHandActions(
      context,
      (card) =>
        hasAbilityTriggeredWhenPlacedOnBench(card) &&
        !isPlayedForBoard(guide, context.state, card)
    ).filter((action) => action.kind === "placeOnBench");

  /**
   * 手札のサポートでないトレーナーズのうち、場の攻撃役のワザに足りないエネルギーを加えられるサポートを特性で加えられる
   * たねポケモン(fetchesSupporterSearchingEnergyShortOfAttack)を、山札から手札に加えられるものを使う手(1 つ)。
   * そのたねポケモンが手札にあれば、出す手(listPlacementsForAbility)で足りる。使って失うのは、そのトレーナーズと、使う
   * ときに手放すカードと、ベンチの空き 1 つ。
   */
  const listItemsSearchingBasicFetchingSupporter = (
    context: EffectContext
  ): PlayerAction[] => {
    const { state } = context;
    const fetches = (card: Card): boolean =>
      fetchesSupporterSearchingEnergyShortOfAttack(guide, state, card);
    if (state.hand.some(fetches)) {
      return [];
    }
    const basics = state.listCardsPossiblyInDeck().filter(fetches);
    return listAvailableHandActions(
      context,
      (card) =>
        classifyOnceInTurnKind(card) !== "supporter" &&
        listDeckSearchPicks(card).some(({ filter }) =>
          basics.some((basic) => matchesCardFilter(basic, filter))
        )
    )
      .filter((action) => action.kind === "playTrainer")
      .slice(0, 1);
  };

  /** 複製の上で、手札に加えたたねポケモン(fetchesSupporterSearchingEnergyShortOfAttack)をベンチに出す。 */
  const placeBasicFetchingSupporter = (trial: EffectContext): void => {
    const placement = listAvailableHandActions(trial, (card) =>
      fetchesSupporterSearchingEnergyShortOfAttack(guide, trial.state, card)
    ).find((action) => action.kind === "placeOnBench");
    if (placement !== undefined) {
      performAction(trial, placement);
    }
  };

  /**
   * ワザのエネルギーが足りないバトル場の攻撃役を、ベンチに下げる手(入れ替えるだけのカードと、エネルギーをトラッシュしない
   * にげる手を 1 つずつ)。手札のエネルギーをつける特性がベンチポケモンにしかつけられないとき、ベンチに下げれば、特性で
   * つけてからバトル場に戻して、その番にワザを使える。この番にワザを使える攻撃役がほかにいれば、下げない。
   */
  const listWaysToBenchActiveAttacker = (
    context: EffectContext
  ): PlayerAction[] => {
    const { state } = context;
    const lacksEnergy = guide
      .listAttackEnergyShortfalls(state)
      .some(
        ({ pokemon, unpaidCount }) =>
          pokemon === state.active && unpaidCount > 0
      );
    if (
      !(lacksEnergy && state.hand.some(isEnergy)) ||
      listReadyAttackers(guide, state).length > 0 ||
      !listAvailableAbilityActions(context).some((action) =>
        attachesEnergyFromHand(state, action)
      )
    ) {
      return [];
    }
    const actions = listAvailableActions(context);
    const switching = actions.find(
      (action) =>
        action.kind === "playTrainer" && onlySwitchesActive(action.card)
    );
    const retreat = actions.find(
      (action) =>
        action.kind === "retreat" && action.energiesToDiscard.length === 0
    );
    return [switching, retreat].filter((action) => action !== undefined);
  };

  /**
   * 手札の入れ替えるだけのカードで、ベンチの、バトル場でだけ使える山札を引く特性をまだ使っていないポケモンをバトル場に出す手。
   * 出したポケモンがエネルギーをトラッシュせずににげられ、この番にまだにげていなければ(drawsInActiveAndLeavesForFree)、
   * 引いた後に、バトル場に出すポケモンを選び直せる。失うのは入れ替えるカード 1 枚で、得るのは引いたカード。出すポケモンは、
   * 効果の中の選択(rankAsNewActiveByEffect)が選ぶ。
   */
  const listSwitchesToDrawInActive = (
    context: EffectContext
  ): PlayerAction[] => {
    const { state } = context;
    if (
      declinedGainTrials.switchesToDraw.get(state) === state.turn ||
      !state.bench.some((pokemon) =>
        drawsInActiveAndLeavesForFree(state, pokemon)
      )
    ) {
      return [];
    }
    return listAvailableHandActions(context, onlySwitchesActive)
      .filter((action) => action.kind === "playTrainer")
      .slice(0, 1);
  };

  /** declinedGainTrials.waysToBench に覚える数。番に 100 を掛けて、手札のエネルギーの枚数を足す。 */
  const markTurnAndEnergiesInHand = (state: GameState): number =>
    state.turn * 100 + state.hand.filter(isEnergy).length;

  /**
   * いつもの手順では選ばない手(listBenchUsesForAbility、listSwitchesToDrawInActive、listWaysToBenchActiveAttacker)の
   * うち、この局面でまだ比べていないもの(declinedGainTrials)。
   */
  const listGainCandidatesNotYetDeclined = (
    context: EffectContext
  ): GainCandidate[] => {
    const { state } = context;
    const benchUses =
      declinedGainTrials.placements.get(state) === state.turn
        ? []
        : listBenchUsesForAbility(context);
    const declinedMark = declinedGainTrials.waysToBench.get(state) ?? 0;
    const waysToBench =
      Math.floor(declinedMark / 100) === state.turn &&
      markTurnAndEnergiesInHand(state) <= declinedMark
        ? []
        : listWaysToBenchActiveAttacker(context);
    return [
      ...benchUses,
      ...[...listSwitchesToDrawInActive(context), ...waysToBench].map(
        (action) => ({ action })
      ),
    ];
  };

  /**
   * いつもの手順では選ばない手(listGainCandidatesNotYetDeclined)のうち、選ぶと、この番に取るサイドが増えるか、取る
   * サイドが同じで、番の終わりに攻撃役についているエネルギーが増えるもの(山札からサポートを加える特性のたねポケモンを
   * 出して、エネルギーを加えるサポートを使う、など。この番にワザを使えなくても、次の番のワザに足りる)。その番の残りを
   * 複製の上でこの手順で進めて、選ばないときと比べる。
   */
  const chooseActionGainingPrizes = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const { state } = context;
    if (isTryingRestOfTurn || !state.canAttack()) {
      return undefined;
    }
    const candidates = listGainCandidatesNotYetDeclined(context);
    if (candidates.length === 0) {
      return undefined;
    }
    const stay = tryRestOfOwnTurn(context, []);
    const gaining = candidates.find(({ action, followUp }) => {
      const tried = tryRestOfOwnTurn(context, [action], followUp);
      return (
        tried.ownRemaining < stay.ownRemaining ||
        // 選ばなくても取り切れるなら、エネルギーは比べない(増やしても使う番が無い)
        (stay.ownRemaining > 0 &&
          tried.ownRemaining === stay.ownRemaining &&
          tried.energyProgress > stay.energyProgress)
      );
    });
    if (gaining === undefined) {
      declinedGainTrials.placements.set(state, state.turn);
      declinedGainTrials.switchesToDraw.set(state, state.turn);
      declinedGainTrials.waysToBench.set(
        state,
        markTurnAndEnergiesInHand(state)
      );
    }
    return gaining?.action;
  };

  /**
   * ベンチの空きを、手札からベンチに出したときに働く特性のたねポケモンに使う手。手札のたねポケモンを出す手
   * (listPlacementsForAbility)と、山札から手札に加えるトレーナーズを使う手(listItemsSearchingBasicFetchingSupporter。
   * 複製の上では、加えたたねポケモンを続けてベンチに出す)。
   */
  const listBenchUsesForAbility = (context: EffectContext): GainCandidate[] => [
    ...listPlacementsForAbility(context).map((action) => ({ action })),
    ...listItemsSearchingBasicFetchingSupporter(context).map((action) => ({
      action,
      followUp: placeBasicFetchingSupporter,
    })),
  ];

  /**
   * ベンチの空きを特性のたねポケモンに使う手(listBenchUsesForAbility)のうち、選ぶと、この番にサイドを取り切れるもの
   * (見えていないカードの並びを変えたどの試しでも)。選ばなくても取り切れるなら、選ばない。ほかのポケモンをベンチに出す
   * 手より先に選ぶ。ベンチは 5 匹まで
   * (docs/pokemon-tcg/basic-rules.md「場」)で、先にほかのポケモンで埋めると、特性のたねポケモンを出せなくなる。この番に
   * 取り切れるなら、ベンチの空きを後の攻撃役のために残しても得るものが無い。取り切れないときは、ほかのポケモンを出した
   * 後に、取るサイドが増えるかを比べる(chooseActionGainingPrizes)。
   */
  const chooseBenchUseTakingLastPrizes = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const { state } = context;
    if (
      isTryingRestOfTurn ||
      !state.canAttack() ||
      declinedGainTrials.lastPrizes.get(state) === state.turn
    ) {
      return undefined;
    }
    const candidates = listBenchUsesForAbility(context);
    const winning = candidates.find(
      ({ action, followUp }) =>
        tryRestOfOwnTurn(context, [action], followUp).ownRemaining === 0
    );
    // 選ばなくても取り切れるなら、選ばない(ベンチの空きと、使うカードを残す)
    if (
      winning !== undefined &&
      tryRestOfOwnTurn(context, []).ownRemaining > 0
    ) {
      return winning.action;
    }
    if (candidates.length > 0) {
      declinedGainTrials.lastPrizes.set(state, state.turn);
    }
    return undefined;
  };

  /** この番にワザを使える攻撃役のうち、使うたびに自分のエネルギーをトラッシュするワザを使うものがいるか。 */
  const hasReadyAttackerDiscardingOwnEnergy = (state: GameState): boolean =>
    state.canAttack() &&
    listReadyAttackers(guide, state).some(({ attackName, pokemon }) =>
      discardsOwnEnergyWhenUsed(pokemon.card, attackName)
    );

  /** この番にワザを使う攻撃役と、それをバトル場に出す手。使える攻撃役が複数いれば chooseAttackerOfTurn が選ぶ。 */
  const findAttackerOfTurn = (
    context: EffectContext
  ): ReadyAttackerWithWay | undefined => {
    const attackers = listReadyAttackersWithWays(context);
    return attackers.length < 2
      ? attackers[0]
      : chooseAttackerOfTurn(context, attackers);
  };

  /**
   * 攻撃役 pokemon のワザが、使うたびに自分のエネルギーをトラッシュし、pokemon が次の相手の攻撃で場に残るか。残るなら、
   * トラッシュに回さずに済んだエネルギーを、次の番のワザに使える。
   */
  const keepsEnergySparedFromAttackCost = (
    state: GameState,
    pokemon: PokemonInPlay
  ): boolean => {
    const attackName = guide.findAttackNameOf(pokemon.name);
    return (
      attackName !== undefined &&
      discardsOwnEnergyWhenUsed(pokemon.card, attackName) &&
      survivesNextOpponentAttack(state, pokemon)
    );
  };

  /** pokemon に手札のエネルギーをつける手。同じ名前のエネルギーは同じ記録を指すので、名前ごとに 1 つだけ。 */
  const listEnergyAttachmentsByName = (
    context: EffectContext,
    pokemon: PokemonInPlay
  ): ActionOf<"attachEnergy">[] => {
    const targetIndex = context.state.listPokemonInPlay().indexOf(pokemon);
    return [
      ...new Map(
        listAvailableHandActions(context, isEnergy)
          .filter(
            (action): action is ActionOf<"attachEnergy"> =>
              action.kind === "attachEnergy" &&
              action.targetIndex === targetIndex
          )
          .map((action) => [action.card.name, action])
      ).values(),
    ];
  };

  /**
   * この番にワザを使う攻撃役に、手札のエネルギーをつけて、ワザを使った後に場に残るエネルギーを増やす手。使うたびに自分の
   * エネルギーをトラッシュするワザでは、つけたエネルギーをトラッシュに回せば、もとからついていたエネルギーが残り、次の番の
   * ワザに使える。番の終わりに自分でトラッシュされるエネルギーは、つけなくても場には残らないので、先に選ぶ(開発責任者が
   * 2026-12-01 に理想の盤面に添えた使い方)。攻撃役が次の相手の攻撃できぜつするなら、残したエネルギーも失うので、
   * つけない。その番のワザと番の終わりまでを複製の上で進めて比べ、取るサイドが減るつけ方は選ばない。
   */
  const chooseEnergyAttachmentSparingAttackCost = (
    context: EffectContext
  ): ActionOf<"attachEnergy"> | undefined => {
    const { state } = context;
    if (
      state.hasAttachedEnergy ||
      !hasReadyAttackerDiscardingOwnEnergy(state)
    ) {
      return undefined;
    }
    const attacker = findAttackerOfTurn(context);
    if (
      attacker === undefined ||
      !keepsEnergySparedFromAttackCost(state, attacker.pokemon)
    ) {
      return undefined;
    }
    const way = attacker.way === undefined ? [] : [attacker.way];
    const attachments = listEnergyAttachmentsByName(context, attacker.pokemon);
    if (attachments.length === 0) {
      return undefined;
    }
    const stay = tryUntilEndOfOwnTurn(context, way);
    const tried = attachments
      .map((attachment) => ({
        attachment,
        result: tryUntilEndOfOwnTurn(context, [attachment, ...way]),
      }))
      .filter(
        ({ result }) =>
          result.ownRemaining < stay.ownRemaining ||
          (result.ownRemaining === stay.ownRemaining &&
            result.energyCount > stay.energyCount)
      );
    return sortByKeys(tried, ({ attachment, result }) => [
      result.ownRemaining,
      -result.energyCount,
      isDiscardedAtEndOfOwnTurn(attachment.card) ? 0 : 1,
    ])[0]?.attachment;
  };

  /** 手札のエネルギーをつける手のうち、番の終わりに自分でトラッシュされるエネルギーでないもの。 */
  const chooseLastingEnergyAttachment = (
    context: EffectContext
  ): ActionOf<"attachEnergy"> | undefined => {
    // 手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)。番の終わりにトラッシュされるエネルギーを、
    // ワザでトラッシュするエネルギーに当てられそうなら、ほかの手を済ませてから決める
    // (chooseEnergyAttachmentAfterOtherActions)
    if (
      hasReadyAttackerDiscardingOwnEnergy(context.state) &&
      context.state.hand.some(isDiscardedAtEndOfOwnTurn)
    ) {
      return undefined;
    }
    const attachment = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    // 手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)。番の終わりにトラッシュされるエネルギーが
    // 先に選ばれるなら、ほかの手を済ませてから決める(chooseEnergyAttachmentAfterOtherActions)
    return attachment === undefined ||
      isDiscardedAtEndOfOwnTurn(attachment.card) ||
      givesUpAbilityByAttachment(context.state, attachment)
      ? undefined
      : attachment;
  };

  /**
   * 手札からつける手(chooseLastingEnergyAttachment)と同じエネルギーを同じポケモンにつけられる、エネルギーをつける特性の手。
   * 手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)なので、特性でつけられるエネルギーは特性で
   * つけ、その 1 回を、特性ではつけられないエネルギー(バトルポケモンへのエネルギー、にげるためのエネルギー)に残す。
   */
  const chooseEnergyAbilityInPlaceOfAttachment = (
    context: EffectContext
  ): ActionOf<"useAbility"> | undefined => {
    const attachment = chooseLastingEnergyAttachment(context);
    const ability = chooseEnergyAbility(context);
    if (attachment === undefined || ability === undefined) {
      return undefined;
    }
    const countOnTarget = (counted: GameState): number =>
      counted
        .listPokemonInPlay()
        [attachment.targetIndex]?.energies.filter(
          (card) => card.name === attachment.card.name
        ).length ?? 0;
    const trial = context.state.clone(createSeededRandom(seed));
    performAction({ choices, state: trial }, ability);
    return countOnTarget(trial) > countOnTarget(context.state)
      ? ability
      : undefined;
  };

  /**
   * ほかの手を済ませた後に、手札のエネルギーを、ワザに足りない攻撃役につける手。番の終わりに自分でトラッシュされる
   * エネルギーは、つけた攻撃役がその番にワザを使わないと失うので、山札を探す手やエネルギーをつける特性を済ませて、場が
   * 決まってからつける。ほかにワザを使える攻撃役がいるときは、つけた攻撃役でワザを使うことになるとき
   * (chooseAttackerOfTurn)だけつけ、そうでなければ、ほかのエネルギーから選ぶ。
   */
  const chooseEnergyAttachmentForAttackCostAfterOtherActions = (
    context: EffectContext
  ): ActionOf<"attachEnergy"> | undefined => {
    const attachment = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    if (
      attachment === undefined ||
      !isDiscardedAtEndOfOwnTurn(attachment.card) ||
      listReadyAttackersWithWays(context).length === 0
    ) {
      return attachment;
    }
    const state = context.state.clone(createSeededRandom(seed));
    const trial: EffectContext = { choices, state };
    performAction(trial, attachment);
    const target = state.listPokemonInPlay()[attachment.targetIndex];
    const attacker = chooseAttackerOfTurn(
      trial,
      listReadyAttackersWithWays(trial)
    );
    return attacker?.pokemon === target
      ? attachment
      : chooseEnergyAttachmentTowardIdealBoard(
          guide,
          context,
          (card) => !isDiscardedAtEndOfOwnTurn(card)
        );
  };

  /**
   * ほかの手を済ませた後に、手札のエネルギーをつける手。番の終わりに自分でトラッシュされるエネルギーを、この番のワザで
   * トラッシュするエネルギーに当てられるなら、それを選ぶ(chooseEnergyAttachmentSparingAttackCost)。次に、ワザに足りない
   * 攻撃役につける手(chooseEnergyAttachmentForAttackCostAfterOtherActions)。それも無ければ、ワザを使った後に場に残る
   * エネルギーが増える、ほかのエネルギーをつける。
   */
  const chooseEnergyAttachmentAfterOtherActions = (
    context: EffectContext
  ): ActionOf<"attachEnergy"> | undefined => {
    const sparing = chooseEnergyAttachmentSparingAttackCost(context);
    return sparing !== undefined && isDiscardedAtEndOfOwnTurn(sparing.card)
      ? sparing
      : (chooseEnergyAttachmentForAttackCostAfterOtherActions(context) ??
          sparing);
  };

  /**
   * 手札を山札に戻すサポートを使う前に使う、手札のエネルギーをつける特性。手札に残したエネルギーは山札に戻るので、次の番に
   * 手札からつけるためには残せない(chooseEnergyAbility と違い、spendsLastEnergyForAttackCost を見ない)。場につければ、
   * トラッシュした枚数でダメージが決まるワザに使える。
   */
  const chooseEnergyAbilityBeforeHandShuffle = (
    context: EffectContext
  ): ActionOf<"useAbility"> | undefined =>
    findEnergyAbilityGainingProgress(context, () => true);

  /**
   * ほかの手を済ませた後の手。残りのサポート(足りないカードを探せないもの)を使い、最後に、後に回していた進化
   * (givesUpDirectEvolutionByEvolving)を行う。山札を探す手も引く手も残っていなければ、その番に攻撃役のカードは手札に
   * 加わらないので、1 進化ポケモンにして、たねポケモンを 2 進化ポケモンに進化させるカードを残す。手札を山札に戻す
   * サポートの前には、手札のエネルギーを特性で場につける(chooseEnergyAbilityBeforeHandShuffle)。
   */
  const chooseLastAction = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const [supporter] = rankSupporterActions(
      guide,
      context.state,
      listLeftoverActions(context)
    );
    if (supporter === undefined) {
      return listAvailableActions(context, "skipRetreat").find((action) =>
        givesUpDirectEvolutionByEvolving(guide, context.state, action)
      );
    }
    return shufflesHandIntoDeck(supporter.card)
      ? (chooseEnergyAbilityBeforeHandShuffle(context) ?? supporter)
      : supporter;
  };

  /**
   * ほかの手を済ませた後に使う、残りのサポート(chooseLastAction のうち、後に回していた進化と、山札を探すだけで、ほしい
   * カードを 1 枚も加えられないサポートを除く)。探索に渡す手がかりが使う。手がかりが勧めないと、探索は、使う・使わないを
   * 候補 1 つあたりの少ない試し回しで比べるだけになり、戻す枚数より多く引けるサポートを使わずに番を終えることがある。
   */
  const chooseRemainingSupporter = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const action = chooseLastAction(context);
    const gainsNothing =
      action?.kind === "evolve" ||
      (action?.kind === "playTrainer" &&
        searchesDeckForNothingWanted(guide, context.state, action.card));
    return gainsNothing ? undefined : action;
  };

  /** 使うとバトル場のポケモンが替わるカード(入れ替えるカード、場のポケモンを手札に戻すカード)を、いま手札から使えるか。 */
  const holdsCardRepositioningOwnPokemon = (context: EffectContext): boolean =>
    listAvailableHandActions(context, repositionsOwnPokemon).some(
      (action) => action.kind === "playTrainer"
    );

  /**
   * 手札からつけるエネルギーを、にげるために、いまバトルポケモンにつける手。手札からつけられるのは番に 1 回
   * (docs/pokemon-tcg/basic-rules.md 72 行)なので、ほかのポケモンにつけた後では、にげるためのエネルギーをつけられない。
   * バトルポケモンが次の相手の攻撃できぜつし、手札のエネルギーをつけてからにげると取られるサイドが減るとき
   * (chooseActiveChangeBeforeKnockOut が、listRetreatsPaidFromHand の並びのつける手を返すとき)。にげる手は、ほかの手を
   * 済ませた後に changeActiveBeforeKnockOut が選ぶ。使うとバトル場のポケモンが替わるカードが手札にあれば、エネルギーを
   * つけなくてもバトルポケモンを替えられるので、番に 1 回のエネルギーを先に使わない(攻撃役のワザに使える)。
   */
  const chooseEnergyAttachmentToRetreatBeforeKnockOut = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const { state } = context;
    if (
      state.hasAttachedEnergy ||
      state.active === undefined ||
      survivesNextOpponentAttack(state, state.active) ||
      holdsCardRepositioningOwnPokemon(context) ||
      listRetreatsPaidFromHand(context).length === 0
    ) {
      return undefined;
    }
    const change = chooseActiveChangeBeforeKnockOut(context);
    return change?.kind === "attachEnergy" ? change : undefined;
  };

  /** 盤面のカードを場に出す手を済ませた後の、攻撃役にエネルギーをつける手と、最後に回す手(chooseLastAction)。 */
  const chooseEnergyOrLastAction = (
    context: EffectContext
  ): PlayerAction | undefined =>
    chooseEnergyAttachmentToRetreatBeforeKnockOut(context) ??
    chooseEnergyAbilityInPlaceOfAttachment(context) ??
    chooseLastingEnergyAttachment(context) ??
    chooseEnergyAbility(context) ??
    chooseEnergyAttachmentAfterOtherActions(context) ??
    chooseLastAction(context);

  const chooseTurnAction = (context: EffectContext): PlayerAction | undefined =>
    chooseActiveDraw(context) ??
    chooseBenchUseTakingLastPrizes(context) ??
    choosePokemonToPutInPlay(guide, context) ??
    chooseAttackerCardToPutInPlay(guide, context) ??
    chooseActionGainingPrizes(context) ??
    chooseLeftoverActionBeforeHandShuffle(context) ??
    chooseEnergyOrLastAction(context);

  /**
   * バトルポケモンを替える手 change が、攻撃役として失えないポケモンを、きぜつするのにバトル場に出すか。にげる手は、出す
   * ポケモンを見る。使うとバトル場のポケモンが替わるカードは、複製の上で使って、バトル場に出たポケモンを見る。
   */
  const exposesNeededPokemon = (
    context: EffectContext,
    change: PlayerAction
  ): boolean => {
    if (change.kind === "retreat") {
      return exposesNeededPokemonToKnockOut(guide, context.state, change);
    }
    const { state: trial } = performOnClone(context, [change]);
    return (
      trial.active !== undefined &&
      isNeededPokemonKnockedOutInActive(guide, trial, trial.active)
    );
  };

  /**
   * 攻撃役として失えないポケモンをバトル場に出さない替え方のうち、取られるサイドを stay(何もしないとき)よりいちばん減らせるもの。
   * 場のポケモンをバトル場に出す手(changes)と、手札のポケモンを出してバトル場に出す手(listSacrificesFromHand)を prefersSacrifice
   * で比べる。手札のエネルギーをつけてからにげる並び(paidRetreats)は、手札のエネルギーを 1 枚使うので、使わない手より
   * 取られるサイドが減るときだけ選ぶ。
   */
  const findChangeKeepingNeededPokemon = (
    context: EffectContext,
    stay: TrialResult,
    candidates: {
      readonly changes: readonly PlayerAction[];
      readonly firstRetreat: ActionOf<"retreat"> | undefined;
      readonly paidRetreats: readonly (readonly PlayerAction[])[];
    }
  ): TriedChange | undefined => {
    const { state } = context;
    const safe = findBestChange(
      context,
      stay,
      candidates.changes
        .filter((change) => !exposesNeededPokemon(context, change))
        .map((change) => [change])
    );
    const sacrifice = findBestChange(
      context,
      stay,
      listSacrificesFromHand(context, candidates.firstRetreat)
    );
    const chosen =
      sacrifice !== undefined && prefersSacrifice(state, safe, sacrifice)
        ? sacrifice
        : safe;
    return (
      findBestChange(
        context,
        chosen?.result ?? stay,
        candidates.paidRetreats
      ) ?? chosen
    );
  };

  /**
   * 次の相手の番にバトルポケモンがきぜつしてサイドを取られるとき、バトルポケモンを替えると、自分が取るサイドを減らさずに、
   * 取られるサイドを減らせるなら、替える手。にげる手と、使うとバトル場のポケモンが替わるカード(入れ替えるカード、場の
   * ポケモンを手札に戻すカード)を比べる。その番のワザと次の相手の番までを、この手順で複製の上で進めて比べる。これから使う
   * 攻撃役として失えないポケモンを、次の相手の攻撃できぜつするのにバトル場に出すにげる手(exposesNeededPokemonToKnockOut)は、
   * ほかの手で取られるサイドを減らせず、替えないと次の相手の番に負けるか、バトルポケモンも攻撃役として失えないポケモンの
   * ときだけ選ぶ。攻撃役でないバトルポケモンを残すためにバトル場に出すと、取られるサイドは減っても、次の攻撃役がいなくなるため。
   * にげるためのエネルギーが足りないときは、手札のエネルギーをつけてからにげる並び(listRetreatsPaidFromHand)も比べ、
   * ほかの手より取られるサイドが減るときだけ、そのエネルギーをつける手を返す。
   */
  const chooseActiveChangeBeforeKnockOut = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const { state } = context;
    // 取られるサイドが同じなら、失って損の少ないポケモンをバトル場に出す
    const retreats = sortByKeys(listAvailableRetreatActions(state), (retreat) =>
      rateLossOfExposedPokemon(state, retreat)
    );
    const changes: PlayerAction[] = [
      ...retreats,
      ...listAvailableHandActions(context, repositionsOwnPokemon).filter(
        (action) => action.kind === "playTrainer"
      ),
    ];
    const paidRetreats = listRetreatsPaidFromHand(context);
    if (changes.length === 0 && paidRetreats.length === 0) {
      return undefined;
    }
    const stay = tryUntilNextOwnTurn(context, []);
    if (stay.opponentRemaining === state.opponentRemainingPrizeCount) {
      return undefined;
    }
    const kept = findChangeKeepingNeededPokemon(context, stay, {
      changes,
      firstRetreat: retreats[0],
      paidRetreats,
    });
    if (kept !== undefined) {
      return kept.actions[0];
    }
    const savesNeededPokemon =
      state.active !== undefined &&
      guide.isNeededForAttackers(state, state.active);
    return stay.lost || savesNeededPokemon
      ? findBestChange(
          context,
          stay,
          changes
            .filter((change) => exposesNeededPokemon(context, change))
            .map((change) => [change])
        )?.actions[0]
      : undefined;
  };

  /**
   * ほかの手(listLeftoverActions)が残っていないときの chooseActiveChangeBeforeKnockOut。探索に渡す手がかりが使う。
   * にげるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 79 行)なので、山札を引く手などで場が変わりうる間は勧めない。
   */
  const chooseActiveChangeAfterOtherActions = (
    context: EffectContext
  ): PlayerAction | undefined =>
    listLeftoverActions(context).length > 0
      ? undefined
      : chooseActiveChangeBeforeKnockOut(context);

  /**
   * 次の相手の番のきぜつで取られるサイドを減らすために、バトルポケモンを替える(chooseActiveChangeBeforeKnockOut)。
   * 手札のポケモンをベンチに出してからバトル場に出すときと、手札のエネルギーをつけてからにげるときは、その後にもう 1 回選ぶ。
   */
  const changeActiveBeforeKnockOut = (context: EffectContext): void => {
    for (let step = 0; step < 3; step += 1) {
      const change = chooseActiveChangeBeforeKnockOut(context);
      if (change === undefined) {
        return;
      }
      performAction(context, change);
      playActionsUntilNoneLeft(context);
      if (change.kind !== "placeOnBench" && change.kind !== "attachEnergy") {
        return;
      }
    }
  };

  /**
   * 番の終わりにトラッシュされるエネルギーをベンチの攻撃役につけたら、すぐバトル場に出す。後の手(バトルポケモンの進化など)で
   * にげられなくなると、つけたエネルギーを使わずに失うため。
   */
  const switchInAttackerGivenExpiringEnergy = (
    context: EffectContext,
    performed: PlayerAction
  ): void => {
    if (
      performed.kind !== "attachEnergy" ||
      performed.targetIndex === 0 ||
      !isDiscardedAtEndOfOwnTurn(performed.card)
    ) {
      return;
    }
    const switching = chooseSwitchToAttackerOfTurn(context);
    if (switching !== undefined) {
      performAction(context, switching);
    }
  };

  const playActionsUntilNoneLeft = (context: EffectContext): void => {
    const { state } = context;
    for (let count = 0; count < MAX_ACTIONS_PER_TURN; count += 1) {
      const action = chooseTurnAction(context);
      if (action === undefined) {
        break;
      }
      const energiesBefore =
        action.kind === "useAbility" && attachesEnergyFromHand(state, action)
          ? measureEnergyProgress(guide, state)
          : undefined;
      performAction(context, action);
      if (
        energiesBefore !== undefined &&
        measureEnergyProgress(guide, state) <= energiesBefore
      ) {
        turnWithoutEnergyAbilityGain = state.turn;
      }
      switchInAttackerGivenExpiringEnergy(context, action);
    }
  };

  /**
   * 番の中の行動。手を選べなくなったら、エネルギーの足りた攻撃役をバトル場に出し、次の相手の番のきぜつを避けられるなら
   * にげる。バトル場のポケモンが替わると、使える特性や引いたカードで選べる手が増えるので、替えるたびに手を選び直す。
   */
  const playTurn = (context: EffectContext): void => {
    playActionsUntilNoneLeft(context);
    const switching = chooseSwitchToAttackerOfTurn(context);
    if (switching !== undefined) {
      performAction(context, switching);
      playActionsUntilNoneLeft(context);
    }
    changeActiveBeforeKnockOut(context);
    const evolution = chooseActiveEvolutionIntoNonAttacker(guide, context);
    if (evolution !== undefined) {
      performAction(context, evolution);
      playActionsUntilNoneLeft(context);
    }
  };

  const policy: PlayingPolicy = {
    ...choices,
    chooseActiveAtSetup: (_, basics) => {
      const first = sortByKeys(basics, (card) => [
        guide.isWantedInActive(card.name) ? 0 : 1,
      ]).at(0);
      if (first === undefined) {
        throw new Error("たねポケモンが無い");
      }
      return first;
    },
    chooseAttack: (context) => chooseAttackTowardIdealBoard(guide, context),
    chooseBenchAtSetup: (_, basics) =>
      basics.filter((card) => !keepsInHandAtSetup(card)),
    playTurn,
  };
  return {
    chooseActionGainingPrizes,
    chooseActiveChangeAfterOtherActions,
    chooseActiveChangeBeforeKnockOut,
    chooseBenchUseTakingLastPrizes,
    chooseEnergyAbilityInPlaceOfAttachment,
    chooseEnergyAttachmentAfterOtherActions,
    chooseLastingEnergyAttachment,
    chooseRemainingSupporter,
    chooseSwitchToAttackerOfTurn,
    policy,
  };
}
