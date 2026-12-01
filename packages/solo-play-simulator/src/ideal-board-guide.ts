/**
 * 理想の盤面(GLOSSARY.md)から、今の場に足りないものを読む。試し回し(ideal-board-playout.ts)が、手を選ぶ手がかりに使う。
 *
 * カードの名前は、入力として受け取った理想の盤面とデッキの 60 枚からだけ読む。この処理の側にカードの名前を書かない
 * (Issue 77 の決定事項「制約」の 4)。ルールの判定(ワザに必要なエネルギーを払えるか)は骨組みの関数から借りる。
 */

import { EvolutionStage } from "./card-record-schema.ts";
import { entersBenchFromHandByAbility } from "./card-traits.ts";
import { type Card, isBasicPokemon, isEnergy, isPokemon } from "./cards.ts";
import { listAttackCandidatesWithCosts } from "./continuous-effects.ts";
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
  /** バトル場にいると書かれたポケモンか。 */
  readonly isWantedInActive: (pokemonName: string) => boolean;
  /** 場にいる攻撃役ごとの、足りないエネルギー。作る順の早い盤面の条件から並べる。 */
  readonly listAttackEnergyShortfalls: (
    state: GameState
  ) => AttackEnergyShortfall[];
  /** まだ場に 1 匹もいない攻撃役。作る順の早い盤面の条件から並べる。 */
  readonly listMissingAttackers: (state: GameState) => MissingAttacker[];
  /** 手札に加えたいカードの名前(場に出すと近づくカードのうち、手札に足りない分)。並びと数え方は listPiecesToPlay と同じ。 */
  readonly listPiecesToAcquire: (state: GameState) => string[];
  /**
   * 手札から場に出すと理想の盤面に近づくカードの名前。先に要るものから並べ、2 枚要るカードは 2 回並べる。
   */
  readonly listPiecesToPlay: (state: GameState) => string[];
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

/** pokemon が自分で持つワザ attackName に足りないエネルギーの個数。そのワザを持たなければ undefined。 */
function countUnpaid(
  state: GameState,
  pokemon: PokemonInPlay,
  attackName: string
): number | undefined {
  const { candidates, units } = listAttackCandidatesWithCosts(state, pokemon);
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

  /** 進化させるためのカードの名前。たねポケモンを 2 進化ポケモンに進化させるカード。デッキに無ければ 1 進化ポケモン。 */
  const listEvolverNames = (line: EvolutionLine): string[] => {
    if (stage2Evolvers.length > 0) {
      return stage2Evolvers.map((evolver) => evolver.name);
    }
    return line.stage1Name !== undefined && cardsByName.has(line.stage1Name)
      ? [line.stage1Name]
      : [];
  };

  /**
   * 場に足りない進化ポケモン card 1 匹を完成させるのに要るカードの名前。claimsOneInPlay は、場のポケモンを 1 匹、この
   * ポケモンの進化元として数える(数えられなければ偽)。
   */
  const listPiecesOfEvolvedPokemon = (
    card: Card,
    line: EvolutionLine,
    claimsOneInPlay: (name: string) => boolean
  ): string[] => {
    const evolvesFromStage1InPlay =
      line.stage1Name !== undefined && claimsOneInPlay(line.stage1Name);
    const needsBasic =
      !evolvesFromStage1InPlay &&
      line.basicName !== undefined &&
      cardsByName.has(line.basicName) &&
      !claimsOneInPlay(line.basicName);
    return [
      ...(needsBasic && line.basicName !== undefined ? [line.basicName] : []),
      card.name,
      ...(line.isStage2 && !evolvesFromStage1InPlay
        ? listEvolverNames(line)
        : []),
    ];
  };

  const lastBoardIndex = idealBoard.intermediateBoards.length;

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

  /**
   * 手札から場に出すと理想の盤面に近づくカードの名前。場に足りないポケモンと、進化ポケモンなら進化の系統のたねポケモン、
   * 進化させるためのカード(たねポケモンを 2 進化ポケモンに進化させるカード。デッキに無ければ 1 進化ポケモン)。足りない
   * ポケモン 1 匹ごとに、たねポケモン(場に、まだどの進化先にも数えていないものがいなければ)、そのポケモン、進化させるための
   * カードの順に並べる。1 匹を完成させるのに要るものを先に並べるため。
   */
  const listPiecesToPlay = (state: GameState): string[] => {
    const pieces: string[] = [];
    const unclaimedInPlay = new Map<string, number>();
    const claimsOneInPlay = (name: string): boolean => {
      const unclaimed = unclaimedInPlay.get(name) ?? state.countInPlay(name);
      unclaimedInPlay.set(name, Math.max(0, unclaimed - 1));
      return unclaimed > 0;
    };
    const pursued = new Map<number, boolean>();
    for (const { boardIndex, condition } of conditions.pokemon) {
      const card = cardsByName.get(condition.pokemonName);
      const missingCount =
        condition.count - state.countInPlay(condition.pokemonName);
      if (card === undefined || !isPokemon(card) || missingCount <= 0) {
        continue;
      }
      if (!pursued.has(boardIndex)) {
        pursued.set(boardIndex, isBoardPursued(state, boardIndex));
      }
      if (pursued.get(boardIndex) !== true) {
        continue;
      }
      const line = findEvolutionLine(card);
      for (let missing = 0; missing < missingCount; missing += 1) {
        pieces.push(
          ...(line === undefined
            ? [card.name]
            : listPiecesOfEvolvedPokemon(card, line, claimsOneInPlay))
        );
      }
    }
    return pieces;
  };

  return {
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
    isWantedInActive: (pokemonName) => namesWantedInActive.has(pokemonName),
    listAttackEnergyShortfalls,
    listMissingAttackers: (state) =>
      conditions.attacks.flatMap(({ boardIndex, condition }) => {
        const card = cardsByName.get(condition.pokemonName);
        return card === undefined ||
          state.countInPlay(condition.pokemonName) > 0
          ? []
          : [{ attackName: condition.attackName, boardIndex, card }];
      }),
    listPiecesToAcquire: (state) => {
      const unusedInHand = new Map<string, number>();
      return listPiecesToPlay(state).filter((name) => {
        const unused = unusedInHand.get(name) ?? state.countInHand(name);
        unusedInHand.set(name, Math.max(0, unused - 1));
        return unused <= 0;
      });
    },
    listPiecesToPlay,
  };
}
