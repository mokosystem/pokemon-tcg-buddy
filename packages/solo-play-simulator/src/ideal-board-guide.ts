/**
 * 理想の盤面(GLOSSARY.md)から、今の場に足りないものを読む。試し回し(ideal-board-playout.ts)が、手を選ぶ手がかりに使う。
 *
 * カードの名前は、入力として受け取った理想の盤面とデッキの 60 枚からだけ読む。この処理の側にカードの名前を書かない
 * (Issue 77 の決定事項「制約」の 4)。ルールの判定(ワザに必要なエネルギーを払えるか)は骨組みの関数から借りる。
 */

import { calculateOpponentAttackDamage } from "./battle-style-solo-play-rules.ts";
import { EvolutionStage } from "./card-record-schema.ts";
import {
  attachesEnergyFromHandRepeatedly,
  entersBenchFromHandByAbility,
  hasAbilityWorkingOnlyWithoutEnergy,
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
  listAttackCandidatesWithCostsBeforeAttackOfTurn,
} from "./continuous-effects.ts";
import { findCardEffects } from "./effect-operations.ts";
import {
  type EnergyForAttackCondition,
  type IdealBoard,
  listBoardsInBuildOrder,
  type PokemonInPlayCondition,
} from "./ideal-board.ts";
import { type GameState, listUnpaidCost, PokemonInPlay } from "./state.ts";

/** 理想の盤面の条件と、その条件が何番目に作る盤面のものか(途中の盤面が先、理想の盤面が最後)。 */
interface OrderedCondition<Condition> {
  readonly boardIndex: number;
  readonly condition: Condition;
}

/** 攻撃役(GLOSSARY.md)の 1 匹が、理想の盤面に書かれたワザを使うのに足りないエネルギー。 */
export interface AttackEnergyShortfall {
  readonly attackName: string;
  /** 条件が何番目に作る盤面のものか。大きいほど理想の盤面に近い。 */
  readonly boardIndex: number;
  readonly pokemon: PokemonInPlay;
  /** 払えていないエネルギーの個数。0 なら、エネルギーは足りている。 */
  readonly unpaidCount: number;
}

/** まだ場にいない攻撃役と、理想の盤面に書かれたそのワザ。 */
export interface MissingAttacker {
  readonly attackName: string;
  readonly boardIndex: number;
  readonly card: Card;
}

export interface IdealBoardGuide {
  /**
   * 場にいない攻撃役を、これからベンチに出せるか。攻撃役のカード(たねポケモンか、手札からベンチに出る特性を持つもの。
   * 途中の盤面の攻撃役を含む)か、次の攻撃役へ進化できるたねポケモン(seedsNextAttacker)が、手札か、まだ見ていない
   * カード(山札とサイド)に残っているとき。
   */
  readonly awaitsAnotherAttackerOnBench: (state: GameState) => boolean;
  /** 理想の盤面に足りないポケモンを場に出すのに、あといくつベンチの空きが要るか。 */
  readonly countBenchSlotsStillNeeded: (state: GameState) => number;
  /** 場の pokemon に手札のエネルギー energy をつけたときの、ワザ attackName に足りないエネルギーの個数。 */
  readonly countUnpaidAfterAttaching: (
    state: GameState,
    pokemon: PokemonInPlay,
    attackName: string,
    energy: Card
  ) => number;
  /** attacker が energies をつけて場にいたとしたときの、ワザ attackName に足りないエネルギーの個数。 */
  readonly countUnpaidIfInPlayWith: (
    state: GameState,
    attacker: Card,
    attackName: string,
    energies: readonly Card[]
  ) => number;
  /** このカードを使うと、たねポケモンを手札の 2 進化ポケモンに進化させられるか。 */
  readonly evolvesBasicToStage2: (card: Card) => boolean;
  /** 理想の盤面で、このポケモンが使うと書かれたワザの名前。攻撃役でなければ undefined。 */
  readonly findAttackNameOf: (pokemonName: string) => string | undefined;
  /**
   * 場のたねポケモン target を 1 進化ポケモン evolution に進化させると、手札の「たねポケモンを 2 進化ポケモンに進化させる
   * カード」をその番に使えなくなるか。target と evolution が、まだ作ろうとする盤面の攻撃役(2 進化ポケモン)の進化の系統で、
   * 場のそのたねポケモンのうち、その番に進化できるものの数が、手札のそのカードの枚数以下のとき。その番のうちに攻撃役のカードを手札に加えられれば、
   * たねポケモンのままなら攻撃役に進化させられるが、1 進化ポケモンにした番は、もう進化させられない
   * (docs/pokemon-tcg/basic-rules.md 77 行)。
   */
  readonly givesUpDirectEvolution: (
    state: GameState,
    evolution: Card,
    target: PokemonInPlay
  ) => boolean;
  /**
   * 場に足りない攻撃役のカードが手札にあり、引き足さなくても進化させられるか。進化の系統の 1 進化ポケモンが場にいるか、
   * たねポケモンが場にいて、進化させるための道のカード(1 進化ポケモンか、たねポケモンを 2 進化ポケモンに進化させるカード)が
   * 手札にある。この手札を山札に戻すと、そろっている攻撃役を手放す。
   */
  readonly holdsAttackerRouteInHand: (state: GameState) => boolean;
  /**
   * 攻撃役 attacker のカードが手札にあり、引き足さなくても進化させられるか(holdsAttackerRouteInHand の、攻撃役 1 匹ぶんの
   * 判定)。
   */
  readonly holdsRouteInHandOf: (state: GameState, attacker: Card) => boolean;
  /**
   * まだ作ろうとする盤面の攻撃役か、その進化の系統のポケモンか。場に足りていても、攻撃役がきぜつした後の次の攻撃役に
   * なるので、手札の予備をほかのポケモンより残すために使う。
   */
  readonly isAttackerLinePokemon: (
    state: GameState,
    pokemonName: string
  ) => boolean;
  /**
   * 場の pokemon が、これから使う攻撃役として失えないか。攻撃役そのものと、まだ場にいない攻撃役の数ぶんの、その進化の
   * 系統のポケモン(進化とエネルギーが進んでいるものから数える)。系統のポケモンがそれより多く場にいれば、余りは
   * 失っても攻撃役を作れるので、バトル場で相手の攻撃を受ける役に回せる。
   */
  readonly isNeededForAttackers: (
    state: GameState,
    pokemon: PokemonInPlay
  ) => boolean;
  /**
   * まだ作ろうとする盤面に、場にいると書かれたポケモンか。きぜつすると、その盤面を作り直すことになる。
   */
  readonly isPursuedBoardPokemon: (
    state: GameState,
    pokemonName: string
  ) => boolean;
  /** バトル場にいると書かれたポケモンか。 */
  readonly isWantedInActive: (pokemonName: string) => boolean;
  /**
   * pokemon に手でエネルギーをつけるのを、後に回すか。エネルギーがついていない間だけ働く特性を持ち、まだエネルギーが
   * ついていないポケモンにつけると、その特性を失う。デッキに、手札のエネルギーを番に何回でもつけられる特性があれば、
   * エネルギーは手札に持っておいて後からまとめてつけられるので、急いで特性を失う理由が無い。
   */
  readonly keepsAbilityByStayingWithoutEnergy: (
    pokemon: PokemonInPlay
  ) => boolean;
  /** 場にいる攻撃役ごとの、足りないエネルギー。作る順の早い盤面の条件から並べる。 */
  readonly listAttackEnergyShortfalls: (
    state: GameState
  ) => AttackEnergyShortfall[];
  /** 場に要る数に足りていない攻撃役。作る順の早い盤面の条件から並べる。 */
  readonly listMissingAttackers: (state: GameState) => MissingAttacker[];
  /** 手札に加えたいカードの名前(場に出すと近づくカードのうち、手札に足りない分)。並びと数え方は listPiecesToPlay と同じ。 */
  readonly listPiecesToAcquire: (state: GameState) => string[];
  /**
   * 手札から場に出すと理想の盤面に近づくカードの名前。先に要るものから並べ、2 枚要るカードは 2 回並べる。
   */
  readonly listPiecesToPlay: (state: GameState) => string[];
  /**
   * たねポケモン basicName を場に足すと、場の攻撃役がきぜつした後の、次の攻撃役を作れるようになるか。そのたねポケモン
   * から進化する、まだ作ろうとする盤面の攻撃役のカードのうち、手札、山札、サイド(サイドは対戦の中で取る)にある枚数が、
   * 場にいる進化前のポケモン(たねポケモンと 1 進化ポケモン)の数より多いとき。
   */
  readonly seedsNextAttacker: (state: GameState, basicName: string) => boolean;
}

function evolvesBasicToStage2(card: Card): boolean {
  return findCardEffects(card, "whenPlayed").some(({ effect }) =>
    effect.steps.some(
      ({ operation }) => operation === "evolveBasicToStage2FromHand"
    )
  );
}

/** 番の終わりに自分でトラッシュされるエネルギーか。つけた番にしか働かない。 */
export function isDiscardedAtEndOfOwnTurn(card: Card): boolean {
  return (
    isEnergy(card) &&
    findCardEffects(card, "triggeredAtEndOfOwnTurn").some(({ effect }) =>
      effect.steps.some(({ operation }) => operation === "discardSelf")
    )
  );
}

function collectConditions(idealBoard: IdealBoard): {
  readonly attacks: OrderedCondition<EnergyForAttackCondition>[];
  readonly pokemon: OrderedCondition<PokemonInPlayCondition>[];
} {
  const attacks: OrderedCondition<EnergyForAttackCondition>[] = [];
  const pokemon: OrderedCondition<PokemonInPlayCondition>[] = [];
  listBoardsInBuildOrder(idealBoard).forEach((conditions, boardIndex) => {
    for (const condition of conditions) {
      if (condition.kind === "energyForAttack") {
        attacks.push({ boardIndex, condition });
      } else {
        pokemon.push({ boardIndex, condition });
      }
    }
  });
  return { attacks, pokemon };
}

/** 進化ポケモンの進化の系統。basicName はたねポケモン、stage1Name は 2 進化ポケモンの進化前の 1 進化ポケモン。 */
interface EvolutionLine {
  readonly basicName: string | undefined;
  readonly isStage2: boolean;
  readonly stage1Name: string | undefined;
}

/**
 * pokemon が自分で持つワザ attackName に足りないエネルギーの個数。そのワザを持たなければ undefined。この番にワザを
 * 使った後(ワザの効果で山札からカードを加える途中)でも、次の番に使うワザとして数える。
 */
function countUnpaid(
  state: GameState,
  pokemon: PokemonInPlay,
  attackName: string
): number | undefined {
  const { candidates, units } = listAttackCandidatesWithCostsBeforeAttackOfTurn(
    state,
    pokemon
  );
  const candidate = candidates.find(
    ({ usable }) =>
      usable.attack.name === attackName &&
      usable.owner === pokemon &&
      usable.usedAs === undefined
  );
  return candidate === undefined
    ? undefined
    : listUnpaidCost(candidate.cost, units).length;
}

/**
 * 理想の盤面とデッキの 60 枚から、足りないものを読む道具を作る。デッキごとに 1 回作り、試し回しのたびには作らない
 * (カードの名前から記録を引く表を、試し回しのたびに作り直さないため)。
 */
export function createIdealBoardGuide(
  idealBoard: IdealBoard,
  deckCards: readonly Card[]
): IdealBoardGuide {
  const conditions = collectConditions(idealBoard);
  const cardsByName = new Map(deckCards.map((card) => [card.name, card]));
  const stage2Evolvers = [...cardsByName.values()].filter(evolvesBasicToStage2);
  const attackNames = new Map(
    conditions.attacks.map(({ condition }) => [
      condition.pokemonName,
      condition.attackName,
    ])
  );
  const namesWantedInActive = new Set(
    conditions.pokemon
      .filter(({ condition }) => condition.position === "active")
      .map(({ condition }) => condition.pokemonName)
  );

  /** 進化の系統のたねポケモンの名前と、その系統の 1 進化ポケモンの名前。進化を経ずに場に出るポケモンは undefined。 */
  const findEvolutionLine = (card: Card): EvolutionLine | undefined => {
    if (isBasicPokemon(card) || entersBenchFromHandByAbility(card)) {
      return undefined;
    }
    const isStage2 = card.stage === EvolutionStage.Stage2;
    return {
      basicName: isStage2 ? card.basicPokemonOfEvolutionLine : card.evolvesFrom,
      isStage2,
      stage1Name: isStage2 ? card.evolvesFrom : undefined,
    };
  };

  /**
   * たねポケモンを 2 進化ポケモンにするための道のカードの名前。道は、たねポケモンを 2 進化ポケモンに進化させるカードと、
   * 進化の系統の 1 進化ポケモンの 2 通り。どちらかが手札にあれば、その道のカードだけを並べる(claimsOneInHand は、手札の
   * カードを 1 枚、このポケモンのために数える)。どちらも手札に無ければ両方を並べ、先に手に入ったほうで進化させる。
   */
  const listEvolverNames = (
    line: EvolutionLine,
    claimsOneInHand: (name: string) => boolean
  ): string[] => {
    const directEvolvers = stage2Evolvers.map((evolver) => evolver.name);
    const stage1Names =
      line.stage1Name !== undefined && cardsByName.has(line.stage1Name)
        ? [line.stage1Name]
        : [];
    const held = [...directEvolvers, ...stage1Names].find(claimsOneInHand);
    return held === undefined ? [...directEvolvers, ...stage1Names] : [held];
  };

  /**
   * 場に足りない進化ポケモン card 1 匹を完成させるのに要るカードの名前。claimsOneInPlay は、場のポケモンを 1 匹、この
   * ポケモンの進化元として数える(数えられなければ偽)。
   */
  const listPiecesOfEvolvedPokemon = (
    card: Card,
    line: EvolutionLine,
    claims: {
      readonly inHand: (name: string) => boolean;
      readonly inPlay: (name: string) => boolean;
    }
  ): string[] => {
    const evolvesFromStage1InPlay =
      line.stage1Name !== undefined && claims.inPlay(line.stage1Name);
    const needsBasic =
      !evolvesFromStage1InPlay &&
      line.basicName !== undefined &&
      cardsByName.has(line.basicName) &&
      !claims.inPlay(line.basicName);
    return [
      ...(needsBasic && line.basicName !== undefined ? [line.basicName] : []),
      card.name,
      ...(line.isStage2 && !evolvesFromStage1InPlay
        ? listEvolverNames(line, claims.inHand)
        : []),
    ];
  };

  const lastBoardIndex = idealBoard.intermediateBoards.length;
  /**
   * カード cardName の特性を使うのに要るポケモンが、場にいず、進化の道が手札にそろってもいないか(そろっていれば、次の番
   * には場にいる)。
   */
  const awaitsPokemonInPlay = (state: GameState, cardName: string): boolean => {
    const card = cardsByName.get(cardName);
    return (
      card !== undefined &&
      listPokemonRequiredInPlayByAbilities(card).some(
        (filter) =>
          !(
            state
              .listPokemonInPlay()
              .some((pokemon) =>
                matchesPokemonFilter(state, pokemon, filter)
              ) ||
            state.hand.some(
              (held) =>
                matchesCardFilter(held, filter) &&
                holdsRouteInHandOf(state, held)
            )
          )
      )
    );
  };
  const deckAttachesEnergyRepeatedly = deckCards.some(
    attachesEnergyFromHandRepeatedly
  );

  const listAttackEnergyShortfalls = (
    state: GameState
  ): AttackEnergyShortfall[] =>
    conditions.attacks.flatMap(({ boardIndex, condition }) =>
      state.findAllInPlay(condition.pokemonName).flatMap((pokemon) => {
        const unpaidCount = countUnpaid(state, pokemon, condition.attackName);
        return unpaidCount === undefined
          ? []
          : [
              {
                attackName: condition.attackName,
                boardIndex,
                pokemon,
                unpaidCount,
              },
            ];
      })
    );

  /**
   * 途中の盤面を、まだ作ろうとするか。その盤面の攻撃役がすでにワザを使えるエネルギーを持っているか、後に作る盤面の
   * 攻撃役が場にいれば、もう作ろうとしない(途中の盤面は先へ進むための足場で、進んだ後に作り直すものではないため)。
   * 理想の盤面は、いつも作ろうとする。
   */
  const isBoardPursued = (state: GameState, boardIndex: number): boolean => {
    if (boardIndex === lastBoardIndex) {
      return true;
    }
    const hasLaterAttackerInPlay = conditions.attacks.some(
      (attack) =>
        attack.boardIndex > boardIndex &&
        state.countInPlay(attack.condition.pokemonName) > 0
    );
    if (hasLaterAttackerInPlay) {
      return false;
    }
    const ownAttacks = conditions.attacks.filter(
      (attack) => attack.boardIndex === boardIndex
    );
    return !(
      ownAttacks.length > 0 &&
      ownAttacks.every(({ condition }) =>
        state
          .findAllInPlay(condition.pokemonName)
          .some(
            (pokemon) => countUnpaid(state, pokemon, condition.attackName) === 0
          )
      )
    );
  };

  /** 条件ごとの、条件に書かれた数。 */
  const countsWrittenInConditions: ReadonlyMap<PokemonInPlayCondition, number> =
    new Map(
      conditions.pokemon.map(({ condition }) => [condition, condition.count])
    );
  /** 攻撃役の条件のうち、進化の系統を持つものと、その系統のたねポケモンの名前。条件を書いた順。 */
  const attackerConditionsWithBasic = conditions.pokemon.flatMap(
    ({ condition }) => {
      const card = cardsByName.get(condition.pokemonName);
      const basicName =
        card === undefined ? undefined : findEvolutionLine(card)?.basicName;
      return basicName === undefined || !attackNames.has(condition.pokemonName)
        ? []
        : [{ basicName, condition }];
    }
  );

  /** 場、手札、山札(山札全体を見るまでは、サイドかもしれないカードを含む)にある、名前が name のカードの枚数。 */
  const countObtainable = (state: GameState, name: string): number =>
    state.countInPlay(name) +
    state.countInHand(name) +
    state.listCardsPossiblyInDeck().filter((card) => card.name === name).length;

  /**
   * 条件ごとの、場に要る数。サイドにしか無いと分かっている攻撃役は、サイドを取って手に入るまで作れない。その数を、同じ
   * たねポケモンから進化する別の攻撃役のうち、まだ手に入る枚数に余りがあるものに足す(デッキに 2 枚ある攻撃役の 2 匹目を、
   * 代わりの攻撃役にする)。代わりが無ければ、どこにも足さない。
   */
  const countWantedByCondition = (
    state: GameState
  ): ReadonlyMap<PokemonInPlayCondition, number> => {
    const prized = attackerConditionsWithBasic.filter(({ condition }) =>
      state.isKnownToBeOnlyInPrizes(condition.pokemonName)
    );
    // 試し回しの中で何度も呼ばれる。サイドにしか無い攻撃役がいなければ、条件に書かれた数のまま
    if (prized.length === 0) {
      return countsWrittenInConditions;
    }
    const wanted = new Map(countsWrittenInConditions);
    for (const { basicName, condition } of prized) {
      const substitute = attackerConditionsWithBasic.find(
        (other) =>
          other.condition !== condition &&
          other.basicName === basicName &&
          countObtainable(state, other.condition.pokemonName) >
            (wanted.get(other.condition) ?? 0)
      );
      if (substitute !== undefined) {
        wanted.set(
          substitute.condition,
          (wanted.get(substitute.condition) ?? 0) + condition.count
        );
      }
    }
    return wanted;
  };

  /** card をいま場に出してバトル場に置いたとき、次の相手の攻撃を受けても、きぜつしないか。 */
  const survivesNextOpponentAttackIfPlaced = (
    state: GameState,
    card: Card
  ): boolean => {
    // 場にある間ずっと働く効果は場のポケモンから集めるので、ベンチに置いた形にしてから数え、すぐ外す
    const hypothetical = new PokemonInPlay(card, state.turn);
    state.bench.push(hypothetical);
    const maxHp = calculateMaxHp(state, hypothetical);
    state.bench.pop();
    return maxHp > calculateOpponentAttackDamage(state.opponentTurnCount + 1);
  };

  /**
   * card が場にいないために、同じ盤面 boardIndex の、場に足りないポケモンのうち手札にあるものの特性を使えないか(その特性を
   * 使う条件が「自分の場に、条件に合うポケモンがいる」で、card がその条件に合う)。card は、ベンチにいても、この役を
   * 果たす。足りないポケモンが手札に無いうちは、card を先に場に出しても、その特性をまだ使えない。
   */
  const enablesAbilityOfMissingPokemon = (
    state: GameState,
    boardIndex: number,
    card: Card
  ): boolean => {
    // 場にある間ずっと働く効果は場のポケモンから集めるので、ベンチに置いた形にしてから確かめ、すぐ外す
    const hypothetical = new PokemonInPlay(card, state.turn);
    state.bench.push(hypothetical);
    const enables = conditions.pokemon.some((other) => {
      const dependent = cardsByName.get(other.condition.pokemonName);
      return (
        other.boardIndex === boardIndex &&
        dependent !== undefined &&
        dependent !== card &&
        state.countInHand(dependent.name) > 0 &&
        state.countInPlay(dependent.name) < other.condition.count &&
        listPokemonRequiredInPlayByAbilities(dependent).some((filter) =>
          state
            .listPokemonInPlay()
            .every(
              (pokemon) =>
                matchesPokemonFilter(state, pokemon, filter) ===
                (pokemon === hypothetical)
            )
        )
      );
    });
    state.bench.pop();
    return enables;
  };

  /**
   * 条件のポケモンが場に足りなければ、そのカードと足りない数。wantedCount は、場に要る数。サイドに落ちていると分かっている
   * ポケモンは、サイドを取って手に入るまで、足りないものに数えない(それを場に出すためのカードを集めない)。バトル場にいると
   * 書かれたポケモンも、いま出してバトル場に置くと次の相手の攻撃できぜつするなら、数えない(バトル場に置けばサイドを取られ、ベンチに
   * 置いたままでは書かれた役を果たせない)。ただし、そのポケモンが場にいないと、手札にある同じ盤面の足りないポケモンの
   * 特性を使えないなら、数える(enablesAbilityOfMissingPokemon。ベンチに置いたままで、その役を果たす)。
   */
  const findMissingPokemon = (
    state: GameState,
    { boardIndex, condition }: OrderedCondition<PokemonInPlayCondition>,
    wantedCount: number
  ): { readonly card: Card; readonly missingCount: number } | undefined => {
    const card = cardsByName.get(condition.pokemonName);
    const missingCount = wantedCount - state.countInPlay(condition.pokemonName);
    return card === undefined ||
      !isPokemon(card) ||
      missingCount <= 0 ||
      state.isKnownToBeOnlyInPrizes(card.name) ||
      (condition.position === "active" &&
        !survivesNextOpponentAttackIfPlaced(state, card) &&
        !enablesAbilityOfMissingPokemon(state, boardIndex, card))
      ? undefined
      : { card, missingCount };
  };

  /** まだ作ろうとする盤面の攻撃役か、その進化の系統のポケモンの名前か。 */
  const isAttackerLinePokemon = (
    state: GameState,
    pokemonName: string
  ): boolean =>
    conditions.attacks.some(({ boardIndex, condition }) => {
      const attacker = cardsByName.get(condition.pokemonName);
      if (attacker === undefined || !isBoardPursued(state, boardIndex)) {
        return false;
      }
      const line = findEvolutionLine(attacker);
      return (
        pokemonName === attacker.name ||
        pokemonName === line?.basicName ||
        pokemonName === line?.stage1Name
      );
    });

  /**
   * 次の相手の攻撃で失うと見込むバトルポケモン。バトルポケモンが次の相手の攻撃できぜつし、代わりに攻撃を受けさせられる
   * ベンチポケモン(受けてもきぜつしないポケモンか、攻撃役の進化の系統でないポケモン)がいないとき。いれば、バトル
   * ポケモンを替えて残せるので、失うとは見込まない。
   */
  const findActiveLostToNextAttack = (
    state: GameState
  ): PokemonInPlay | undefined => {
    const { active } = state;
    const nextDamage = calculateOpponentAttackDamage(
      state.opponentTurnCount + 1
    );
    const survives = (pokemon: PokemonInPlay): boolean =>
      calculateMaxHp(state, pokemon) - pokemon.damage > nextDamage;
    if (active === undefined || survives(active)) {
      return undefined;
    }
    return state.bench.some(
      (pokemon) =>
        survives(pokemon) || !isAttackerLinePokemon(state, pokemon.name)
    )
      ? undefined
      : active;
  };

  /**
   * 場にいる、名前が name のポケモンのうち、次の自分の番にも場に残ると見込む数。次の相手の攻撃で失うと見込むバトル
   * ポケモン(findActiveLostToNextAttack)は数えない。
   */
  const countInPlayAfterNextAttack = (state: GameState, name: string): number =>
    state.countInPlay(name) -
    (findActiveLostToNextAttack(state)?.name === name ? 1 : 0);

  /** 名前ごとに、まだ数えていない枚数から 1 枚を数える関数を作る。countAll は、名前ごとの最初の枚数。 */
  const createClaimer = (
    countAll: (name: string) => number
  ): ((name: string) => boolean) => {
    const unclaimed = new Map<string, number>();
    return (name) => {
      const count = unclaimed.get(name) ?? countAll(name);
      unclaimed.set(name, Math.max(0, count - 1));
      return count > 0;
    };
  };

  /**
   * 手札から場に出すと理想の盤面に近づくカードの名前。場に足りないポケモンと、進化ポケモンなら進化の系統のたねポケモン、
   * 進化させるための道のカード(listEvolverNames)。足りないポケモン 1 匹ごとに、たねポケモン(場に、まだどの進化先にも
   * 数えていないものがいなければ)、そのポケモン、進化させるための道のカードの順に並べる。1 匹を完成させるのに要るものを
   * 先に並べるため。次の相手の攻撃で失うと見込むバトルポケモンは、進化元に数えない(countInPlayAfterNextAttack)。
   * 次の自分の番には場にいないので、その進化の系統のたねポケモンを、もう 1 匹足す。
   */
  const listPiecesToPlay = (state: GameState): string[] => {
    const pieces: string[] = [];
    const claims = {
      inHand: createClaimer((name) => state.countInHand(name)),
      inPlay: createClaimer((name) => countInPlayAfterNextAttack(state, name)),
    };
    const wanted = countWantedByCondition(state);
    const pursued = new Map<number, boolean>();
    for (const { boardIndex, condition } of conditions.pokemon) {
      const missing = findMissingPokemon(
        state,
        { boardIndex, condition },
        wanted.get(condition) ?? condition.count
      );
      if (missing === undefined) {
        continue;
      }
      const { card, missingCount } = missing;
      if (!pursued.has(boardIndex)) {
        pursued.set(boardIndex, isBoardPursued(state, boardIndex));
      }
      if (pursued.get(boardIndex) !== true) {
        continue;
      }
      const line = findEvolutionLine(card);
      for (let count = 0; count < missingCount; count += 1) {
        pieces.push(
          ...(line === undefined
            ? [card.name]
            : listPiecesOfEvolvedPokemon(card, line, claims))
        );
      }
    }
    return pieces;
  };

  /** 攻撃役 pokemonName が場に何匹要るか(サイドに落ちた攻撃役の代わりの分を含む)。場にいる条件が無ければ 1 匹。 */
  const countWantedAttackers = (
    state: GameState,
    pokemonName: string
  ): number => {
    const wanted = countWantedByCondition(state);
    const own = conditions.pokemon.filter(
      ({ condition }) => condition.pokemonName === pokemonName
    );
    return own.length === 0
      ? 1
      : own.reduce(
          (total, { condition }) => total + (wanted.get(condition) ?? 0),
          0
        );
  };

  /** まだ作ろうとする盤面の攻撃役のカード。同じポケモンは 1 回だけ並べる。 */
  const listPursuedAttackerCards = (state: GameState): Card[] => {
    const attackers = conditions.attacks.flatMap(
      ({ boardIndex, condition }) => {
        const attacker = cardsByName.get(condition.pokemonName);
        return attacker !== undefined && isBoardPursued(state, boardIndex)
          ? [attacker]
          : [];
      }
    );
    return [...new Set(attackers)];
  };

  /**
   * たねポケモンの名前ごとの、場に足りない攻撃役の数と、その系統の 1 進化ポケモンの名前。サイドにしか無いと分かっている
   * 攻撃役は、サイドを取るまで作れないので数えない。
   */
  const countMissingAttackersByLine = (
    state: GameState
  ): Map<string, { missing: number; stage1: Set<string> }> => {
    const lines = new Map<string, { missing: number; stage1: Set<string> }>();
    for (const attacker of listPursuedAttackerCards(state)) {
      const evolution = findEvolutionLine(attacker);
      if (evolution?.basicName === undefined) {
        continue;
      }
      const line = lines.get(evolution.basicName) ?? {
        missing: 0,
        stage1: new Set<string>(),
      };
      lines.set(evolution.basicName, line);
      if (evolution.stage1Name !== undefined) {
        line.stage1.add(evolution.stage1Name);
      }
      line.missing += state.isKnownToBeOnlyInPrizes(attacker.name)
        ? 0
        : Math.max(
            0,
            countWantedAttackers(state, attacker.name) -
              state.countInPlay(attacker.name)
          );
    }
    return lines;
  };

  /** 場のポケモンのうち、これから使う攻撃役として失えないもの。 */
  const listPokemonNeededForAttackers = (
    state: GameState
  ): Set<PokemonInPlay> => {
    const needed = new Set(
      listPursuedAttackerCards(state).flatMap(({ name }) =>
        state.findAllInPlay(name)
      )
    );
    for (const [basicName, { missing, stage1 }] of countMissingAttackersByLine(
      state
    )) {
      // 進化とエネルギーが進んでいるものから、失えないほうに数える。同じなら、ベンチポケモンを先に数える(同じポケモン
      // どうしを入れ替えても、次の相手の攻撃を受けるポケモンの数は変わらない)
      const preEvolutions = state
        .listPokemonInPlay()
        .filter(({ name }) => name === basicName || stage1.has(name))
        .sort(
          (left, right) =>
            Number(stage1.has(right.name)) - Number(stage1.has(left.name)) ||
            right.energies.length - left.energies.length ||
            Number(left === state.active) - Number(right === state.active)
        );
      for (const pokemon of preEvolutions.slice(0, missing)) {
        needed.add(pokemon);
      }
    }
    return needed;
  };

  const givesUpDirectEvolution = (
    state: GameState,
    evolution: Card,
    target: PokemonInPlay
  ): boolean => {
    const heldEvolverCount = stage2Evolvers.reduce(
      (total, evolver) => total + state.countInHand(evolver.name),
      0
    );
    if (heldEvolverCount === 0 || !isBasicPokemon(target.card)) {
      return false;
    }
    const leadsToAttacker = listPursuedAttackerCards(state).some((attacker) => {
      const line = findEvolutionLine(attacker);
      return (
        line?.isStage2 === true &&
        line.basicName === target.name &&
        line.stage1Name === evolution.name
      );
    });
    // その番に進化できないたねポケモン(場に出たばかり)には、手札のそのカードも使えないので、数えない
    const evolvableBasicCount = state
      .findAllInPlay(target.name)
      .filter((pokemon) => state.canEvolveThisTurn(pokemon)).length;
    return leadsToAttacker && evolvableBasicCount <= heldEvolverCount;
  };

  const seedsNextAttacker = (state: GameState, basicName: string): boolean => {
    const stage1Names = new Set<string>();
    let attackerCardCount = 0;
    for (const attacker of listPursuedAttackerCards(state)) {
      const line = findEvolutionLine(attacker);
      if (line?.basicName !== basicName) {
        continue;
      }
      if (line.stage1Name !== undefined) {
        stage1Names.add(line.stage1Name);
      }
      attackerCardCount +=
        state.countInHand(attacker.name) +
        state.countInDeck(attacker.name) +
        state.countInPrizes(attacker.name);
    }
    const preEvolutionCount = state
      .listPokemonInPlay()
      .filter(({ name }) => name === basicName || stage1Names.has(name)).length;
    return attackerCardCount > preEvolutionCount;
  };

  const awaitsAnotherAttackerOnBench = (state: GameState): boolean => {
    const remains = (name: string): boolean =>
      state.countInHand(name) +
        state.countInDeck(name) +
        state.countInPrizes(name) >
        0 && !state.isKnownToBeOnlyInPrizes(name);
    // 途中の盤面をもう作ろうとしなくても、その攻撃役のカードは、手に入ればベンチに出してワザを使える
    return conditions.attacks.some(({ condition }) => {
      const attacker = cardsByName.get(condition.pokemonName);
      if (attacker === undefined) {
        return false;
      }
      const basicName = findEvolutionLine(attacker)?.basicName;
      return basicName === undefined
        ? remains(attacker.name)
        : remains(basicName) && seedsNextAttacker(state, basicName);
    });
  };

  const listMissingAttackers = (state: GameState): MissingAttacker[] =>
    conditions.attacks.flatMap(({ boardIndex, condition }) => {
      const card = cardsByName.get(condition.pokemonName);
      return card === undefined ||
        state.countInPlay(condition.pokemonName) >=
          countWantedAttackers(state, condition.pokemonName) ||
        state.isKnownToBeOnlyInPrizes(condition.pokemonName)
        ? []
        : [{ attackName: condition.attackName, boardIndex, card }];
    });

  const holdsRouteInHandOf = (state: GameState, attacker: Card): boolean => {
    const line = findEvolutionLine(attacker);
    if (line === undefined || state.countInHand(attacker.name) === 0) {
      return false;
    }
    const { basicName, stage1Name } = line;
    if (stage1Name !== undefined && state.countInPlay(stage1Name) > 0) {
      return true;
    }
    const routeNames = [
      ...stage2Evolvers.map((evolver) => evolver.name),
      ...(stage1Name === undefined ? [] : [stage1Name]),
    ];
    return (
      basicName !== undefined &&
      state.countInPlay(basicName) > 0 &&
      routeNames.some((name) => state.countInHand(name) > 0)
    );
  };

  return {
    awaitsAnotherAttackerOnBench,
    countBenchSlotsStillNeeded: (state) =>
      listPiecesToPlay(state).filter((name) => {
        const card = cardsByName.get(name);
        return (
          card !== undefined &&
          (isBasicPokemon(card) || entersBenchFromHandByAbility(card))
        );
      }).length,
    countUnpaidAfterAttaching: (state, pokemon, attackName, energy) => {
      // ついているポケモンで決まる供給(進化ポケモンについていれば 3 個ぶん、など)は、つけた形にしないと求められない。
      // 複製を作らず、つけてから数え、すぐ外す
      pokemon.energies.push(energy);
      const unpaidCount = countUnpaid(state, pokemon, attackName);
      pokemon.energies.pop();
      return unpaidCount ?? Number.POSITIVE_INFINITY;
    },
    countUnpaidIfInPlayWith: (state, attacker, attackName, energies) => {
      // 場にある間ずっと働く効果は場のポケモンから集めるので、ベンチに置いた形にしてから数え、すぐ外す
      const hypothetical = new PokemonInPlay(attacker, state.turn);
      hypothetical.energies.push(...energies);
      state.bench.push(hypothetical);
      const unpaidCount = countUnpaid(state, hypothetical, attackName);
      state.bench.pop();
      return unpaidCount ?? Number.POSITIVE_INFINITY;
    },
    evolvesBasicToStage2,
    findAttackNameOf: (pokemonName) => attackNames.get(pokemonName),
    givesUpDirectEvolution,
    holdsAttackerRouteInHand: (state) =>
      listMissingAttackers(state).some(({ card }) =>
        holdsRouteInHandOf(state, card)
      ),
    holdsRouteInHandOf,
    isAttackerLinePokemon,
    isNeededForAttackers: (state, pokemon) =>
      listPokemonNeededForAttackers(state).has(pokemon),
    isPursuedBoardPokemon: (state, pokemonName) =>
      conditions.pokemon.some(
        ({ boardIndex, condition }) =>
          condition.pokemonName === pokemonName &&
          isBoardPursued(state, boardIndex)
      ),
    isWantedInActive: (pokemonName) => namesWantedInActive.has(pokemonName),
    keepsAbilityByStayingWithoutEnergy: (pokemon) =>
      deckAttachesEnergyRepeatedly &&
      pokemon.energies.length === 0 &&
      hasAbilityWorkingOnlyWithoutEnergy(pokemon.card),
    listAttackEnergyShortfalls,
    listMissingAttackers,
    listPiecesToAcquire: (state) => {
      const unusedInHand = new Map<string, number>();
      const missing = listPiecesToPlay(state).filter((name) => {
        const unused = unusedInHand.get(name) ?? state.countInHand(name);
        unusedInHand.set(name, Math.max(0, unused - 1));
        return unused <= 0;
      });
      // 特性を使うのに要るポケモンがまだ場にいないカードは、先に手に入れても働かないので、ほかの足りないカードの後に回す
      return [
        ...missing.filter((name) => !awaitsPokemonInPlay(state, name)),
        ...missing.filter((name) => awaitsPokemonInPlay(state, name)),
      ];
    },
    listPiecesToPlay,
    seedsNextAttacker,
  };
}
