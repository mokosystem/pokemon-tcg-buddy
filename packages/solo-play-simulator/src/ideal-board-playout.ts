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

import { chooseActiveDraw } from "./active-draw-ability.ts";
import { calculateAttackDamage } from "./attack-damage.ts";
import {
  calculateOpponentAttackDamage,
  countPrizesForOpponentFieldDamage,
} from "./battle-style-solo-play-rules.ts";
import { listUsableAttacksOfActive } from "./card-effects.ts";
import { CardCategory } from "./card-record-schema.ts";
import { type Card, isEnergy, isPokemon, matchesCardFilter } from "./cards.ts";
import {
  calculateMaxHp,
  countEmptyBenchSlots,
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
 * カード card を使うと、山札から手札に加えられるカードのうち、今ほしいカードの枚数。ほしいカードは、理想の盤面に足りない
 * カード(手札に無い分)と、攻撃役のワザに足りないエネルギー(手札のエネルギーで足りない分)。山札を探して手札に加える
 * 効果だけを数える。山札とサイドのどちらにあるかは見ない。
 */
function countWantedCardsSearchedBy(
  guide: IdealBoardGuide,
  state: GameState,
  card: Card
): number {
  const wantedPieces = guide.listPiecesToAcquire(state);
  let wantedEnergyCount = Math.max(
    0,
    sumUnpaid(guide.listAttackEnergyShortfalls(state)) -
      state.hand.filter(isEnergy).length
  );
  /** candidate がほしいカードなら、ほしいカードから 1 枚ぶんを除いて真を返す。 */
  const takesIfWanted = (candidate: Card): boolean => {
    const pieceIndex = wantedPieces.indexOf(candidate.name);
    if (pieceIndex >= 0) {
      wantedPieces.splice(pieceIndex, 1);
      return true;
    }
    if (isEnergy(candidate) && wantedEnergyCount > 0) {
      wantedEnergyCount -= 1;
      return true;
    }
    return false;
  };
  // プレイヤーは、ほしいカードが山札にあるかサイドにあるかを知らない。山札の中身で使うカードを変えないように、
  // まだ見ていないカード(山札とサイド)から数える(探索が見えていないカードを混ぜ直すのと同じ理由)
  const unseenCards = [...state.deck, ...state.prizes];
  let count = 0;
  for (const pick of listDeckSearchPicks(card)) {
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

/** 手札のエネルギーを場のポケモンにつける特性か。 */
function attachesEnergyFromHand(
  state: GameState,
  action: ActionOf<"useAbility">
): boolean {
  const card = state.listPokemonInPlay()[action.pokemonIndex]?.card;
  if (card?.record.category !== CardCategory.Pokemon) {
    return false;
  }
  const translation = card.record.abilities.find(
    (ability) => ability.name === action.abilityName
  )?.translation;
  return (
    translation?.kind === "activatedInPlay" &&
    translation.effect.steps.some(({ operation }) =>
      operation.startsWith("attachEnergyFromHand")
    )
  );
}

function sumUnpaid(shortfalls: readonly AttackEnergyShortfall[]): number {
  return shortfalls.reduce((total, { unpaidCount }) => total + unpaidCount, 0);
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
 * バトル場に出したいポケモンを、出したい順に並べる。エネルギーの足りた攻撃役(理想の盤面に近い条件が先)、あと 1 個で
 * 足りる攻撃役、バトル場にいると書かれたポケモン、エネルギーの多いポケモンの順。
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
    return [
      ready.length > 0 ? 0 : 1,
      -Math.max(-1, ...ready.map(({ boardIndex }) => boardIndex)),
      // あと 1 個で足りる攻撃役は、次の自分の番に手札からつければワザを使える
      closest <= 1 ? 0 : 1,
      guide.isWantedInActive(pokemon.name) ? 0 : 1,
      -pokemon.energies.length,
    ];
  };
  return sortByKeys(candidates, keyOf);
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
  const keyOf = (pokemon: PokemonInPlay): number[] => {
    const own = shortfalls.filter((entry) => entry.pokemon === pokemon);
    const lacking = own.filter(({ unpaidCount }) => unpaidCount > 0);
    if (lacking.length > 0) {
      return [0, Math.min(...lacking.map(({ unpaidCount }) => unpaidCount))];
    }
    if (own.length > 0) {
      return [1, 0];
    }
    return [evolvesIntoMissingAttacker(pokemon) ? 2 : 3, 0];
  };
  return sortByKeys(candidates, keyOf);
}

/** エネルギー energy が、足りない攻撃役のだれかのワザを、つけた番に使えるようにするか、足りない個数を減らすか。 */
function measureEnergyHelp(
  guide: IdealBoardGuide,
  state: GameState,
  energy: Card
): { readonly makesReady: boolean; readonly reducesUnpaid: boolean } {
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
  return { makesReady, reducesUnpaid };
}

/**
 * 手に入れるカードを選ぶ(山札から手札に加える、手札から場に出す、など)。足りないものから選び、残りは候補の先頭から
 * 上限まで選ぶ。この番にワザを使えるようにするエネルギーが手札に無いときは、それを最初に選ぶ。
 */
function chooseCardsToGain(
  guide: IdealBoardGuide,
  state: GameState,
  request: CardChoiceRequest
): Card[] {
  const remaining = [...request.candidates];
  const chosen: Card[] = [];
  const take = (matches: (card: Card) => boolean): boolean => {
    const index = remaining.findIndex(matches);
    if (index < 0 || chosen.length >= request.maxCount) {
      return false;
    }
    chosen.push(...remaining.splice(index, 1));
    return true;
  };
  const isFromHand = request.candidates.every((card) =>
    state.hand.includes(card)
  );
  const energyKinds = [...new Set(remaining.filter(isEnergy))];
  const helps = new Map(
    energyKinds.map((energy) => [
      energy,
      measureEnergyHelp(guide, state, energy),
    ])
  );
  const handMakesReady = state.hand.some(
    (card) => isEnergy(card) && measureEnergyHelp(guide, state, card).makesReady
  );
  if (!(isFromHand || handMakesReady)) {
    take((card) => helps.get(card)?.makesReady === true);
  }
  const pieces = isFromHand
    ? guide.listPiecesToPlay(state)
    : guide.listPiecesToAcquire(state);
  for (const cardName of pieces) {
    take((card) => card.name === cardName);
  }
  if (!isFromHand) {
    const energiesInHand = state.hand.filter(isEnergy).length;
    const wantedEnergyCount =
      sumUnpaid(guide.listAttackEnergyShortfalls(state)) - energiesInHand;
    for (let taken = 0; taken < wantedEnergyCount; taken += 1) {
      if (!take((card) => helps.get(card)?.reducesUnpaid === true)) {
        break;
      }
    }
  }
  while (take(() => true)) {
    // 残りは候補の先頭から上限まで選ぶ
  }
  return chosen;
}

/** 手札のカードを残したい度合い。大きいほど残したい。 */
const KEEP_VALUE = {
  boardPiece: 3,
  other: 1,
  unneededPokemon: 0,
  wantedEnergy: 2,
} as const;

/**
 * 手札のカード cards それぞれの、残したい度合い。理想の盤面に足りないカード(要る枚数まで)、攻撃役に足りないエネルギー、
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
  const wantsEnergy =
    sumUnpaid(guide.listAttackEnergyShortfalls(state)) > 0 ||
    guide.listMissingAttackers(state).length > 0;
  return cards.map((card) => {
    const pieceCount = piecesLeft.get(card.name) ?? 0;
    if (pieceCount > 0) {
      piecesLeft.set(card.name, pieceCount - 1);
      return { card, keepValue: KEEP_VALUE.boardPiece };
    }
    if (isEnergy(card)) {
      return {
        card,
        keepValue: wantsEnergy ? KEEP_VALUE.wantedEnergy : KEEP_VALUE.other,
      };
    }
    return {
      card,
      keepValue: isPokemon(card)
        ? KEEP_VALUE.unneededPokemon
        : KEEP_VALUE.other,
    };
  });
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
 * トラッシュした枚数でダメージが決まるワザで、トラッシュするエネルギーを選ぶ。番の終わりに取れるサイドがいちばん多くなる
 * 枚数のうち、いちばん少ない枚数だけを選び、残りは次の番に使う。サイドを 1 枚も取れないときは、ダメージを持ち越すために
 * すべて選ぶ。この後のポケモンから選べる分は後に回し、先に問われたポケモン(バトルポケモン)のエネルギーを残す。
 */
function chooseEnergiesToDiscardForDamage(
  state: GameState,
  request: CardChoiceRequest,
  { choosableLater, chosenSoFar, damagePerCard }: DiscardsForDamage
): Card[] {
  const choosableCount =
    chosenSoFar + request.candidates.length + choosableLater;
  const countPrizesWith = (count: number) =>
    Math.min(
      countPrizesForOpponentFieldDamage(
        state.opponentFieldDamage.active + count * damagePerCard
      ),
      state.prizes.length
    );
  const mostPrizes = countPrizesWith(choosableCount);
  let neededCount = choosableCount;
  if (mostPrizes > 0) {
    neededCount = 0;
    while (countPrizesWith(neededCount) < mostPrizes) {
      neededCount += 1;
    }
  }
  const countFromThisPokemon = Math.min(
    request.candidates.length,
    Math.max(0, neededCount - chosenSoFar - choosableLater)
  );
  return request.candidates.slice(0, countFromThisPokemon);
}

function createChoicesTowardIdealBoard(guide: IdealBoardGuide): EffectChoices {
  const choosePokemon = (
    state: GameState,
    request: PokemonChoiceRequest
  ): readonly PokemonInPlay[] => {
    if (request.role === "energyRecipient") {
      return rankAsEnergyRecipient(guide, state, request.candidates).slice(
        0,
        request.maxCount
      );
    }
    if (request.role === "newActive") {
      return rankAsNewActive(guide, state, request.candidates).slice(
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

/** 手札から、理想の盤面に足りないポケモンと、そのための進化のカードを場に出す手。 */
function chooseBoardBuildingAction(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  const pieces = guide.listPiecesToPlay(context.state);
  if (pieces.length === 0) {
    return undefined;
  }
  const names = new Set(pieces);
  const actions = listAvailableHandActions(context, (card) =>
    names.has(card.name)
  );
  for (const cardName of pieces) {
    const action = actions.find(
      (candidate) =>
        "card" in candidate &&
        candidate.card.name === cardName &&
        (candidate.kind === "placeOnBench" ||
          candidate.kind === "useAbilityFromHand" ||
          candidate.kind === "evolve" ||
          (candidate.kind === "playTrainer" &&
            guide.evolvesBasicToStage2(candidate.card)))
    );
    if (action !== undefined) {
      return action;
    }
  }
  return undefined;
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

/** 場の攻撃役 target に手札のエネルギーをつける手の点数。足りない個数が減らないときは空。 */
function scoreAttachmentsToAttacker(
  guide: IdealBoardGuide,
  context: EffectContext,
  action: ActionOf<"attachEnergy">,
  target: PokemonInPlay
): EnergyAttachmentScore[] {
  const { state } = context;
  const expires = isDiscardedAtEndOfOwnTurn(action.card);
  const canAttackThisTurn = canAttackFromActiveThisTurn(context, target);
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
      // 番の終わりに自分でトラッシュされるエネルギーは、つけるとその番にワザを使えるときだけつける
      if (after >= unpaidCount || !(attacksThisTurn || !expires)) {
        return [];
      }
      const key = [
        attacksThisTurn ? 0 : 1,
        after,
        -boardIndex,
        expires ? 1 : 0,
      ];
      return [{ action, key }];
    });
}

/** まだ場にいない攻撃役へ進化するベンチポケモン target に、手札のエネルギーをつける手の点数。 */
function scoreAttachmentsToFutureAttacker(
  guide: IdealBoardGuide,
  state: GameState,
  action: ActionOf<"attachEnergy">,
  target: PokemonInPlay
): EnergyAttachmentScore[] {
  if (isDiscardedAtEndOfOwnTurn(action.card) || target === state.active) {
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
      return after < before
        ? [{ action, key: [2, after, -boardIndex, 0] }]
        : [];
    });
}

/**
 * 手札のエネルギーを 1 枚つける手を、理想の盤面に書かれたワザに足りない攻撃役から選ぶ。つけるとその番にワザを使える
 * 攻撃役(理想の盤面に近い条件が先)、足りない個数がいちばん少なくなる攻撃役、まだ場にいない攻撃役へ進化するベンチ
 * ポケモン、の順に選ぶ。番の終わりに自分でトラッシュされるエネルギーは、つけるとその番にワザを使えるとき(バトル場にいるか、
 * バトル場に出せるとき)だけつける。どの攻撃役の足りない個数も減らないときは、つけない。
 */
export function chooseEnergyAttachmentTowardIdealBoard(
  guide: IdealBoardGuide,
  context: EffectContext
): ActionOf<"attachEnergy"> | undefined {
  const { state } = context;
  const inPlay = state.listPokemonInPlay();
  const scores = listAvailableHandActions(context, isEnergy).flatMap(
    (action) => {
      const target =
        action.kind === "attachEnergy" ? inPlay[action.targetIndex] : undefined;
      return action.kind !== "attachEnergy" || target === undefined
        ? []
        : [
            ...scoreAttachmentsToAttacker(guide, context, action, target),
            ...scoreAttachmentsToFutureAttacker(guide, state, action, target),
          ];
    }
  );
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

/** candidates のうちサポートを使う手を、足りないカードを山札から多く手札に加えられる順に並べる。 */
function rankSupporterActions(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PlayerAction[]
): ActionOf<"playTrainer">[] {
  return sortByKeys(candidates.filter(isSupporterAction), ({ card }) => [
    -countWantedCardsSearchedBy(guide, state, card),
  ]);
}

/** candidates のうち、足りないカードを山札からいちばん多く手札に加えられるサポートを使う手。1 枚も加えられなければ undefined。 */
function chooseSupporterSearchingWantedCards(
  guide: IdealBoardGuide,
  state: GameState,
  candidates: readonly PlayerAction[]
): ActionOf<"playTrainer"> | undefined {
  const [best] = rankSupporterActions(guide, state, candidates);
  return best !== undefined &&
    countWantedCardsSearchedBy(guide, state, best.card) > 0
    ? best
    : undefined;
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
      // 番の終わりに前に出したポケモンは、次の相手の攻撃を受ける。きぜつするなら出さない
      survivesNextOpponentAttack(state, target)
    );
  });
}

/**
 * エネルギーの足りた攻撃役がベンチにいて、バトルポケモンがそうでないとき、その攻撃役をバトル場に出す手。この番にワザを
 * 使える攻撃役がいないときは、バトル場にいると書かれたポケモンを出す手。
 */
function chooseSwitchToReadyAttacker(
  guide: IdealBoardGuide,
  context: EffectContext
): PlayerAction | undefined {
  const { state } = context;
  const ready = listReadyAttackers(guide, state);
  if (!state.canAttack() || ready.length === 0) {
    return chooseFreeRetreatToWantedActive(guide, state);
  }
  if (ready.some(({ pokemon }) => pokemon === state.active)) {
    return undefined;
  }
  const [best] = rankAsNewActive(
    guide,
    state,
    ready.map(({ pokemon }) => pokemon)
  );
  const retreats = listAvailableRetreatActions(state).filter(
    (action) => state.bench[action.benchIndex] === best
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
 * 探索に渡す手がかり(search-policy.ts の SearchHint の、点数の差の幅を除いた部分)。試し回しの手順が、乱数を使わずに選ぶ手を
 * 勧める。番の中の行動は、引く特性、理想の盤面に足りないカードを場に出す手、攻撃役へのエネルギー、足りないカードを探せる
 * サポート、エネルギーの足りた攻撃役をバトル場に出す手の順に、最初に選べるもの。どれも選べなければ、何も勧めない。
 */
export function createIdealBoardHint(guide: IdealBoardGuide): {
  readonly chooseActiveAtSetup: (basics: readonly Card[]) => Card | undefined;
  readonly chooseAttack: (context: EffectContext) => UsableAttack | undefined;
  readonly chooseTurnAction: (
    context: EffectContext
  ) => PlayerAction | undefined;
  readonly choices: EffectChoices;
} {
  return {
    choices: createChoicesTowardIdealBoard(guide),
    chooseActiveAtSetup: (basics) =>
      basics.find((card) => guide.isWantedInActive(card.name)),
    chooseAttack: (context) => chooseAttackTowardIdealBoard(guide, context),
    chooseTurnAction: (context) =>
      chooseActiveDraw(context) ??
      chooseBoardBuildingAction(guide, context) ??
      chooseEnergyAttachmentTowardIdealBoard(guide, context) ??
      chooseSupporterSearchingWantedCards(
        guide,
        context.state,
        listAvailableActions(context, "skipRetreat")
      ) ??
      chooseSwitchToReadyAttacker(guide, context),
  };
}

/**
 * 理想の盤面に近づく手を選ぶ、試し回しの手順を作る。seed は、残りの行動を乱数で選ぶための種。
 */
export function createIdealBoardPlayout(
  guide: IdealBoardGuide,
  seed: number
): PlayingPolicy {
  const random = createSeededRandom(seed);
  const pickAtRandom = <T>(items: readonly T[]): T | undefined =>
    items[Math.floor(random.nextFloat() * items.length)];
  const choices = createChoicesTowardIdealBoard(guide);

  /**
   * 手札のエネルギーをつける特性を使っても、攻撃役(まだ場にいない攻撃役へ進化するポケモンを含む)のエネルギーが増えなかった
   * 番。その番はもう使わない。攻撃役のエネルギーが増えるあいだは、ワザに足りた後も使う(場のエネルギーが多いほどダメージが
   * 増えるワザや、使うたびにエネルギーをトラッシュするワザがあるため)。
   */
  let turnWithoutEnergyAbilityGain = -1;

  const countEnergiesOnAttackers = (state: GameState): number => {
    const attackers = new Set([
      ...guide.listAttackEnergyShortfalls(state).map(({ pokemon }) => pokemon),
      ...listPokemonEvolvingIntoMissingAttackers(guide, state),
    ]);
    return [...attackers].reduce(
      (total, pokemon) => total + pokemon.energies.length,
      0
    );
  };

  const chooseEnergyAbility = (
    context: EffectContext
  ): ActionOf<"useAbility"> | undefined => {
    const { state } = context;
    return turnWithoutEnergyAbilityGain === state.turn
      ? undefined
      : listAvailableAbilityActions(context).find((action) =>
          attachesEnergyFromHand(state, action)
        );
  };

  const chooseLeftoverAction = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const { state } = context;
    // 理想の盤面に足りないポケモンを出すベンチの空きは、ほかのポケモンで埋めない
    const hasSpareBenchSlot =
      countEmptyBenchSlots(state) > guide.countBenchSlotsStillNeeded(state);
    const candidates = listAvailableActions(context, "skipRetreat").filter(
      (action) => {
        switch (action.kind) {
          case "endTurn":
          case "attachEnergy":
            return false;
          case "playTrainer":
            return !repositionsOwnPokemon(action.card);
          case "placeOnBench":
            return hasSpareBenchSlot;
          case "useAbility":
            return !attachesEnergyFromHand(state, action);
          default:
            return true;
        }
      }
    );
    // サポートは 1 回の番に 1 枚しか使えない(docs/pokemon-tcg/basic-rules.md 75 行)ので、乱数では選ばない。足りないカードを
    // 山札からいちばん多く手札に加えられるサポートを先に使い、それが無ければ、ほかの行動を済ませてから残りのサポートを使う
    const supporters = rankSupporterActions(guide, state, candidates);
    return (
      chooseSupporterSearchingWantedCards(guide, state, candidates) ??
      pickAtRandom(candidates.filter((action) => !isSupporterAction(action))) ??
      supporters[0]
    );
  };

  const chooseTurnAction = (context: EffectContext): PlayerAction | undefined =>
    chooseActiveDraw(context) ??
    chooseBoardBuildingAction(guide, context) ??
    chooseEnergyAttachmentTowardIdealBoard(guide, context) ??
    chooseEnergyAbility(context) ??
    chooseLeftoverAction(context);

  /**
   * 次の相手の番にバトルポケモンがきぜつしてサイドを取られるとき、にげると、自分が取るサイドを減らさずに、取られるサイドを
   * 減らせるなら、にげる手。その番のワザと次の相手の番までを、この手順で複製の上で進めて比べる。
   */
  const chooseRetreatBeforeKnockOut = (
    context: EffectContext
  ): ActionOf<"retreat"> | undefined => {
    const retreats = listAvailableRetreatActions(context.state);
    if (retreats.length === 0) {
      return undefined;
    }
    const tryAfter = (retreat?: ActionOf<"retreat">) => {
      const state = context.state.clone(createSeededRandom(seed));
      state.remixUnseenCards();
      const trial: EffectContext = { choices, state };
      if (retreat !== undefined) {
        performAction(trial, retreat);
      }
      advanceBattleStyleSoloPlay(
        trial,
        policy,
        "ownTurnAttack",
        "ownTurnStart"
      );
      return {
        lost:
          state.decision !== undefined &&
          state.decision.reason !== "ownPrizesTaken",
        opponentRemaining: state.opponentRemainingPrizeCount,
        ownRemaining: state.prizes.length,
      };
    };
    const stay = tryAfter();
    const current = context.state.opponentRemainingPrizeCount;
    if (stay.opponentRemaining === current) {
      return undefined;
    }
    let best = stay;
    let chosen: ActionOf<"retreat"> | undefined;
    for (const retreat of retreats) {
      const result = tryAfter(retreat);
      if (
        !result.lost &&
        result.ownRemaining <= stay.ownRemaining &&
        result.opponentRemaining > best.opponentRemaining
      ) {
        if (result.opponentRemaining === current) {
          return retreat;
        }
        best = result;
        chosen = retreat;
      }
    }
    return chosen;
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
          ? countEnergiesOnAttackers(state)
          : undefined;
      performAction(context, action);
      if (
        energiesBefore !== undefined &&
        countEnergiesOnAttackers(state) <= energiesBefore
      ) {
        turnWithoutEnergyAbilityGain = state.turn;
      }
    }
  };

  /**
   * 番の中の行動。手を選べなくなったら、エネルギーの足りた攻撃役をバトル場に出し、次の相手の番のきぜつを避けられるなら
   * にげる。バトル場のポケモンが替わると、使える特性や引いたカードで選べる手が増えるので、替えるたびに手を選び直す。
   */
  const playTurn = (context: EffectContext): void => {
    playActionsUntilNoneLeft(context);
    const switching = chooseSwitchToReadyAttacker(guide, context);
    if (switching !== undefined) {
      performAction(context, switching);
      playActionsUntilNoneLeft(context);
    }
    const retreat = chooseRetreatBeforeKnockOut(context);
    if (retreat !== undefined) {
      performAction(context, retreat);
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
    chooseBenchAtSetup: (_, basics) => basics,
    playTurn,
  };
  return policy;
}
