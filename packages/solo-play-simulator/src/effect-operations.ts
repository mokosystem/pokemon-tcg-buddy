/**
 * 効果の記法の基本操作を、骨組みの状態に対して実行する。操作ごとの処理は、記法の部品の一覧と
 * 1 対 1 に対応する表(operationRunners、firstStepTargetChecks)に置く。部品を足すときは、
 * card-record-schema.ts の部品とこの 2 つの表に 1 行ずつ足す(docs/solo-play-simulator-design.md「部品を足す手順」)。
 */

import {
  addDamageToOpponentField,
  decideLossIfNoOwnPokemonInPlay,
  knockOutOwnPokemon,
  OPPONENT_BENCH_POKEMON_COUNT,
} from "./battle-style-solo-play-rules.ts";
import { trimBenchToLimit } from "./bench-limit.ts";
import {
  type AttachCount,
  type BasicOperation,
  CardCategory,
  type CardEffect,
  type CardFilter,
  type DrawCount,
  type Effect,
  type EffectStep,
  EvolutionStage,
  type FieldPosition,
  type PokemonInPlayFilter,
} from "./card-record-schema.ts";
import { type Card, isEnergy, isPokemon, matchesCardFilter } from "./cards.ts";
import {
  areConditionsMet,
  type EffectSource,
  listHandExcludingOneCopy,
  matchesPokemonFilter,
} from "./conditions.ts";
import {
  calculateBenchLimit,
  countEmptyBenchSlots,
  isAbilityNegated,
  resolveEnergyProvision,
  toEnergyUnits,
} from "./continuous-effects.ts";
import {
  chooseCards,
  chooseCardsWithin,
  chooseHandCardsToDiscard,
  chooseOnePokemon,
  choosePokemonUpTo,
  type EffectContext,
  resolveOpponentFieldPositionForDamage,
} from "./effect-choices.ts";
import {
  type CardSource,
  DAMAGE_PER_COUNTER,
  type GameState,
  joinCardNames,
  type PokemonInPlay,
} from "./state.ts";

// ---- 対象の候補 ----

function listMatching(cards: readonly Card[], filter: CardFilter): Card[] {
  return cards.filter((card) => matchesCardFilter(card, filter));
}

function listMatchingOrAll(
  cards: readonly Card[],
  filter: CardFilter | undefined
): Card[] {
  return filter === undefined ? [...cards] : listMatching(cards, filter);
}

function listOwnPokemonMatching(
  state: GameState,
  filter: PokemonInPlayFilter
): PokemonInPlay[] {
  return state
    .listPokemonInPlay()
    .filter((pokemon) => matchesPokemonFilter(state, pokemon, filter));
}

function listHealingTargets(
  state: GameState,
  target: "all" | PokemonInPlayFilter
): PokemonInPlay[] {
  const candidates =
    target === "all"
      ? state.listPokemonInPlay()
      : listOwnPokemonMatching(state, target);
  return candidates.filter((pokemon) => pokemon.damage > 0);
}

/**
 * 山札から探すときに選ぶ最小の枚数。条件の付いたカードを探すときは 1 枚も選ばなくてよく
 * (公式 Q&A「テクノレーダー」: 山札から指定のカードを選ぶ場合、1 枚も選ばずに山札を切って終えられる)、
 * 好きなカードを探すときは必ず 1 枚選ぶ(公式 Q&A「ジュペッタ」「カシオペア」)。いずれも 2026-09-23 確認。
 */
function minCountForDeckSearch(filter: CardFilter, available: number): number {
  return Object.keys(filter).length === 0 ? Math.min(1, available) : 0;
}

function listOtherPokemonWithEnergy(
  state: GameState,
  holder: PokemonInPlay | undefined
): PokemonInPlay[] {
  return state
    .listPokemonInPlay()
    .filter((pokemon) => pokemon !== holder && pokemon.energies.length > 0);
}

function listBenchMatchingOrAll(
  state: GameState,
  filter: CardFilter | undefined
): PokemonInPlay[] {
  return filter === undefined
    ? [...state.bench]
    : state.bench.filter((pokemon) => matchesCardFilter(pokemon.card, filter));
}

function listEvolvableBasics(state: GameState): PokemonInPlay[] {
  return state
    .listPokemonInPlay()
    .filter(
      (pokemon) =>
        pokemon.card.stage === EvolutionStage.Basic &&
        state.canEvolveThisTurn(pokemon)
    );
}

/** ダメカンがのっている自分のポケモン。 */
function listPokemonWithDamage(state: GameState): PokemonInPlay[] {
  return state.listPokemonInPlay().filter((pokemon) => pokemon.damage > 0);
}

/** 条件に合うエネルギーがついている自分のポケモン。 */
function listPokemonWithEnergyMatching(
  state: GameState,
  filter: CardFilter
): PokemonInPlay[] {
  return state
    .listPokemonInPlay()
    .filter((pokemon) => listMatching(pokemon.energies, filter).length > 0);
}

function listRareCandyPairs(
  state: GameState
): { stage2: Card; target: PokemonInPlay }[] {
  const stage2Cards = state.hand.filter(
    (card) => isPokemon(card) && card.stage === EvolutionStage.Stage2
  );
  return listEvolvableBasics(state).flatMap((target) =>
    stage2Cards
      .filter((card) => card.basicPokemonOfEvolutionLine === target.name)
      .map((stage2) => ({ stage2, target }))
  );
}

// ---- 使えるかの判定 ----

type StepOf<Name extends EffectStep["operation"]> = Extract<
  EffectStep,
  { operation: Name }
>;

interface TargetCheckInput {
  /** 手札から使おうとしているカードを 1 枚除いた手札。 */
  readonly hand: readonly Card[];
  readonly source: EffectSource;
  readonly state: GameState;
}

type TargetCheck<Name extends EffectStep["operation"]> = (
  step: StepOf<Name>,
  input: TargetCheckInput
) => boolean;

function deckHasCards(_: unknown, { state }: TargetCheckInput): boolean {
  return state.deck.length > 0;
}

function alwaysHasTarget(): boolean {
  return true;
}

/** 効果の持ち主にエネルギーが 1 枚でもついているか。 */
function holderHasEnergyAttached(
  _: unknown,
  { source }: TargetCheckInput
): boolean {
  return source.pokemon !== undefined && source.pokemon.energies.length > 0;
}

/** トラッシュに条件に合うエネルギーがあり、つける先の自分のポケモンがいるか。 */
function discardHasEnergyForOwnPokemon(
  step: {
    readonly energyFilter: CardFilter;
    readonly targetFilter: PokemonInPlayFilter;
  },
  { state }: TargetCheckInput
): boolean {
  return (
    listMatching(state.discard, step.energyFilter).some(isEnergy) &&
    listOwnPokemonMatching(state, step.targetFilter).length > 0
  );
}

/**
 * 効果の最初の操作に対象があるか。対象が無いときは、その効果を使えない。公式 Q&A で確かめた例: ベンチに
 * ポケモンがいないときポケモンいれかえは使えない、ベンチが 5 匹のときなかよしポフィンは使えない、山札が 0 枚の
 * ときノココッチの「にげあしドロー」は使えない、最初の自分の番に偉大な大樹は使えない(2026-09-23 確認)。
 * 対象の有無は公開された情報(場、手札、トラッシュ、山札の枚数)だけで決め、山札の中身は見ない
 * (山札に目当てのカードが無くても探す効果は使える。公式 Q&A「ハイパーボール」)。
 */
const firstStepTargetChecks: {
  readonly [Name in EffectStep["operation"]]: TargetCheck<Name>;
} = {
  addCardsDiscardedFromDeckTopInThisEffectToHand: alwaysHasTarget,
  addDamageToOpponentField: alwaysHasTarget,
  addFromDiscardToHand: (step, { state }) =>
    listMatching(state.discard, step.filter).length >=
    Math.max(step.minCount, 1),
  attachEnergyFromDiscardDistributedToPokemon: discardHasEnergyForOwnPokemon,
  attachEnergyFromDiscardToEachChosenPokemon: discardHasEnergyForOwnPokemon,
  attachEnergyFromDiscardToOnePokemon: discardHasEnergyForOwnPokemon,
  attachEnergyFromHand: (step, { hand, state }) =>
    listMatching(hand, step.energyFilter).some(isEnergy) &&
    listOwnPokemonMatching(state, step.targetFilter).length > 0,
  attachEnergyFromHandDistributedToPokemon: (step, { hand, state }) =>
    listMatching(hand, step.energyFilter).some(isEnergy) &&
    listOwnPokemonMatching(state, step.targetFilter).length > 0,
  attachEnergyFromHandToSelf: (step, { hand, source }) =>
    listMatching(hand, step.energyFilter).some(isEnergy) &&
    source.pokemon !== undefined,
  branchOnCoinFlip: (step, input) => {
    // コインを投げる前に、オモテのときの最初の操作に対象があるかで決める(対象が無ければ効果を使えない決まりと同じ)
    const [first] = step.stepsWhenHeads;
    return first !== undefined && hasTargetForStep(first, input);
  },
  branchOnCondition: alwaysHasTarget,
  discardEnergyAttachedToSelf: holderHasEnergyAttached,
  discardFromDeckTop: deckHasCards,
  discardFromHand: (step, { hand }) =>
    listMatchingOrAll(hand, step.filter).length >= Math.max(step.minCount, 1),
  // 手札が 0 枚でも使える(公式 Q&A「ゼイユ」: 手札がゼイユだけのときも使える、2026-09-24 確認)
  discardHand: alwaysHasTarget,
  discardSelf: alwaysHasTarget,
  discardStadiumInPlay: (_, { state }) => state.stadium !== undefined,
  drawCards: deckHasCards,
  evolveBasicToStage2FromHand: (_, { state }) =>
    listRareCandyPairs(state).length > 0,
  evolveFromDeck: (_, { state }) =>
    state.deck.length > 0 && listEvolvableBasics(state).length > 0,
  healOwnPokemon: (step, { state }) =>
    listHealingTargets(state, step.target).length > 0,
  increaseAttackDamageThisTurn: alwaysHasTarget,
  knockOutSelf: (_, { source }) => source.pokemon !== undefined,
  lookAtDeckTopAndAttachEnergyToOwnPokemon: (step, { state }) =>
    state.deck.length > 0 &&
    listOwnPokemonMatching(state, step.targetFilter).length > 0,
  // 山札が 4 枚に満たなくても、ある分だけ見て使える(公式 Q&A「はしゃのほうこう」、2026-09-23 確認)
  lookAtDeckTopAndAttachEnergyToSelf: (_, { source, state }) =>
    state.deck.length > 0 && source.pokemon !== undefined,
  lookAtDeckTopAndTakeIntoHand: deckHasCards,
  moveAnyEnergyFromOwnPokemonToSelf: (_, { source, state }) =>
    listOtherPokemonWithEnergy(state, source.pokemon).length > 0,
  moveDamageCountersToOpponentField: (_, { state }) =>
    listPokemonWithDamage(state).length > 0,
  moveEnergyFromBenchToActive: (_, { state }) =>
    state.active !== undefined &&
    state.bench.some((pokemon) => pokemon.energies.length > 0),
  moveEnergyFromSwitchedOutPokemonToActive: alwaysHasTarget,
  moveEnergyToAnotherOwnPokemon: (step, { state }) =>
    state.listPokemonInPlay().length >= 2 &&
    listPokemonWithEnergyMatching(state, step.energyFilter).length > 0,
  placeDamageCountersOnEachOpponentPokemon: alwaysHasTarget,
  placeFromDiscardOntoBench: (step, { state }) =>
    countEmptyBenchSlots(state) > 0 &&
    listMatching(state.discard, step.filter).some(isPokemon),
  placeHandCardsOnDeckTop: (step, { hand }) => hand.length >= step.count,
  placeSelfOnBenchFromHand: (_, { state }) => countEmptyBenchSlots(state) > 0,
  preventSelfFromAttackingDuringOwnNextTurn: alwaysHasTarget,
  replaceSelfWithPokemonFromDeck: (_, { source, state }) =>
    state.deck.length > 0 && source.pokemon !== undefined,
  returnEnergyAttachedToSelfToHand: holderHasEnergyAttached,
  returnFromDiscardToDeck: (step, { state }) =>
    listMatching(state.discard, step.filter).length >=
    Math.max(step.minCount, 1),
  returnPokemonToHand: (step, { source, state }) =>
    step.target === "self"
      ? source.pokemon !== undefined
      : state.listPokemonInPlay().length > 0,
  returnSelfToDeck: alwaysHasTarget,
  searchDeckAndAttachEnergyDistributedToPokemon: (step, { state }) =>
    state.deck.length > 0 &&
    listOwnPokemonMatching(state, step.targetFilter).length > 0,
  searchDeckAndAttachEnergyToEachPokemon: deckHasCards,
  searchDeckAndAttachEnergyToOnePokemon: (step, { state }) =>
    state.deck.length > 0 &&
    listOwnPokemonMatching(state, step.targetFilter).length > 0,
  searchDeckAndAttachEnergyToSelf: (_, { source, state }) =>
    state.deck.length > 0 && source.pokemon !== undefined,
  searchDeckAndPlaceOnTopAfterShuffle: deckHasCards,
  searchDeckIntoHand: deckHasCards,
  searchDeckIntoHandAndAttachRest: deckHasCards,
  searchDeckIntoHandFromOneOfPicks: deckHasCards,
  searchDeckOntoBench: (_, { state }) =>
    state.deck.length > 0 && countEmptyBenchSlots(state) > 0,
  shuffleHandIntoDeck: alwaysHasTarget,
  switchActiveWithBench: (step, { state }) =>
    state.active !== undefined &&
    listBenchMatchingOrAll(state, step.benchFilter).length > 0,
  switchSelfWithActive: (_, { source, state }) =>
    state.active !== undefined &&
    source.pokemon !== undefined &&
    state.bench.includes(source.pokemon),
};

function hasTargetForStep<Name extends EffectStep["operation"]>(
  step: StepOf<Name>,
  input: TargetCheckInput
): boolean {
  const check: TargetCheck<Name> = firstStepTargetChecks[step.operation];
  return check(step, input);
}

/**
 * 効果を使い始められるか(使える条件、最初の操作の対象)。効果で自分の場のポケモンがいなくなるときも使え、使った時点で
 * 負けになる(battle-style-solo-play-rules.ts の decideLossIfNoOwnPokemonInPlay)。
 * cardBeingPlayed は手札から使おうとしているカード。手札を対象にする判定では、その 1 枚を除いた手札で数える。
 */
export function canStartEffect(
  state: GameState,
  effect: Effect,
  source: EffectSource,
  cardBeingPlayed: Card | undefined
): boolean {
  const [firstStep] = effect.steps;
  const input: TargetCheckInput = {
    hand: listHandExcludingOneCopy(state, cardBeingPlayed),
    source,
    state,
  };
  return (
    areConditionsMet(state, effect.useConditions, source) &&
    firstStep !== undefined &&
    hasTargetForStep(firstStep, input)
  );
}

// ---- 操作の実行 ----

interface OperationRun {
  readonly context: EffectContext;
  readonly label: string;
  /**
   * この効果の中でここまでに起きたこと。手札からトラッシュした枚数(ムクの「その枚数×3 枚ぶん引く」)と、
   * 入れ替えでベンチに下がったポケモン(ヒガナの信頼の「ベンチに入れ替えたポケモン」)。
   */
  readonly progress: {
    /** 山札の上からトラッシュしたカード(モルペコの「その中から」)。 */
    cardsDiscardedFromDeckTop: Card[];
    discardedCount: number;
    switchedOutPokemon: PokemonInPlay | undefined;
  };
  readonly source: EffectSource;
}

function calculateDrawCount(
  count: DrawCount,
  state: GameState,
  progress: OperationRun["progress"]
): number {
  switch (count.kind) {
    case "fixed":
      return count.value;
    case "perCardDiscardedEarlierInThisEffect":
      return progress.discardedCount * count.multiplier;
    default:
      return Math.max(0, count.handSize - state.hand.length);
  }
}

type OperationRunner<Name extends BasicOperation["operation"]> = (
  step: Extract<BasicOperation, { operation: Name }>,
  run: OperationRun
) => void;

function promoteIfActiveIsEmpty(context: EffectContext): void {
  const { state } = context;
  if (state.active !== undefined) {
    return;
  }
  const next = chooseOnePokemon(
    context,
    state.bench,
    "バトル場に出すベンチポケモン",
    "newActive"
  );
  if (next !== undefined) {
    state.promoteToActive(next);
  }
}

function returnToZone(
  context: EffectContext,
  target: PokemonInPlay | undefined,
  zone: "deck" | "hand"
): void {
  if (target === undefined) {
    return;
  }
  if (zone === "deck") {
    context.state.returnPokemonToDeck(target);
  } else {
    context.state.returnPokemonToHand(target);
  }
  // 場に「テラスタル」のポケモンがいなくなってベンチの上限が下がったときは、ベンチをトラッシュしてから
  // バトル場に出す(公式 Q&A「ゼロの大空洞」、2026-09-23 確認)
  trimBenchToLimit(context);
  decideLossIfNoOwnPokemonInPlay(context.state);
  if (context.state.decision === undefined) {
    promoteIfActiveIsEmpty(context);
  }
}

/**
 * 山札かトラッシュの条件に合うポケモンを、ベンチの空きの範囲でベンチに出す。どちらも条件の付いた選び方なので 0 枚でもよい。
 * 進化段階は記録の条件で決める。効果が進化段階を指定しなければ進化ポケモンも出せる(公式 Q&A「おうのごうれい」
 * 「さいきのいのり」、検索語「トラッシュから進化ポケモンをベンチ」、2026-09-25 確認)。
 */
function placeOntoBenchFrom(
  run: OperationRun,
  zone: Extract<CardSource, "deck" | "discard">,
  step: { readonly filter: CardFilter; readonly maxCount: number }
): void {
  const { state } = run.context;
  const cards = zone === "deck" ? state.deck : state.discard;
  const candidates = listMatching(cards, step.filter).filter(isPokemon);
  const chosen = chooseCardsWithin(
    run.context,
    candidates,
    {
      maxCount: Math.min(step.maxCount, countEmptyBenchSlots(state)),
      minCount: 0,
    },
    `${run.label}: ベンチに出すポケモン`,
    zone === "deck" ? "deck" : undefined
  );
  for (const card of chosen) {
    state.placeOnBench(card, {
      benchLimit: calculateBenchLimit(state),
      byEffect: true,
      from: zone,
    });
  }
}

/** 手札からエネルギーを 1〜maxCount 枚選び、1 匹につける(公式 Q&A「こんじきのほのお」: 2 枚までのところ 1 枚だけでもよい)。 */
function attachEnergyChosenFromHand(
  run: OperationRun,
  step: Extract<BasicOperation, { operation: "attachEnergyFromHand" }>
): void {
  const { context, label } = run;
  const { state } = context;
  const energies = listMatching(state.hand, step.energyFilter).filter(isEnergy);
  const chosen = chooseCardsWithin(
    context,
    energies,
    { maxCount: step.maxCount, minCount: 1 },
    `${label}: 手札からつけるエネルギー`
  );
  const target =
    chosen.length === 0
      ? undefined
      : chooseOnePokemon(
          context,
          listOwnPokemonMatching(state, step.targetFilter),
          `${label}: 手札のエネルギーをつけるポケモン`,
          "energyRecipient"
        );
  if (target === undefined) {
    return;
  }
  for (const energy of chosen) {
    state.attachEnergyByEffect(energy, target, "hand");
    resolveAttachedFromHandTriggers(context, energy, target);
  }
}

/**
 * 山札かトラッシュのエネルギーを、条件に合う自分のポケモンにつける操作の引数。minCount を持つのは
 * attachEnergyFromDiscardToOnePokemon だけで、ほかの部品は省略のまま 0 になる。
 */
type EnergyForOwnPokemonStep = Pick<
  StepOf<"attachEnergyFromDiscardToOnePokemon">,
  "energyFilter" | "maxCount" | "minCount" | "targetFilter"
>;

type EnergySourceZone = Extract<CardSource, "deck" | "discard">;

/**
 * 山札かトラッシュから、条件に合うエネルギーを minCount(省略すれば 0)〜maxCount 枚選ぶ。つける先の候補(条件に合う
 * 自分のポケモン)がいなければ選ばない。
 */
function chooseEnergiesForOwnPokemon(
  run: OperationRun,
  step: EnergyForOwnPokemonStep,
  zone: EnergySourceZone
): { chosen: readonly Card[]; targets: PokemonInPlay[] } {
  const { state } = run.context;
  const targets = listOwnPokemonMatching(state, step.targetFilter);
  const cards = zone === "deck" ? state.deck : state.discard;
  const chosen =
    targets.length === 0
      ? []
      : chooseCardsWithin(
          run.context,
          listMatching(cards, step.energyFilter).filter(isEnergy),
          { maxCount: step.maxCount, minCount: step.minCount ?? 0 },
          `${run.label}: ${ZONE_NAMES[zone]}から選ぶエネルギー`,
          zone === "deck" ? "deck" : undefined
        );
  return { chosen, targets };
}

const ZONE_NAMES = { deck: "山札", discard: "トラッシュ" } as const;

/**
 * 山札かトラッシュからエネルギーを minCount(省略すれば 0)〜maxCount 枚選び、1 匹にまとめてつける(公式 Q&A
 * 「バーニングチャージ」: 1 枚も選ばなくてよい)。山札から選んだときは、呼び出し側が山札を切る。
 */
function attachEnergyToOnePokemon(
  run: OperationRun,
  step: EnergyForOwnPokemonStep,
  zone: EnergySourceZone
): void {
  const { context, label } = run;
  const { state } = context;
  const { chosen, targets } = chooseEnergiesForOwnPokemon(run, step, zone);
  const target =
    chosen.length === 0
      ? undefined
      : chooseOnePokemon(
          context,
          targets,
          `${label}: ${ZONE_NAMES[zone]}のエネルギーをつけるポケモン`,
          "energyRecipient"
        );
  if (target !== undefined) {
    for (const energy of chosen) {
      state.attachEnergyByEffect(energy, target, zone);
    }
  }
}

/** 山札の上から見て、条件に合うエネルギーを効果の持ち主につけ、残りを山札に戻す。山札が見る枚数に満たなければある分だけ見る。 */
function lookAtDeckTopAndAttachToSelf(
  run: OperationRun,
  step: Extract<
    BasicOperation,
    { operation: "lookAtDeckTopAndAttachEnergyToSelf" }
  >
): void {
  const { context, label, source } = run;
  const { state } = context;
  const holder = source.pokemon;
  if (holder === undefined) {
    return;
  }
  const looked = state.deck.slice(0, step.lookCount);
  state.markDeckTopKnown(step.lookCount);
  const chosen = chooseCardsWithin(
    context,
    listMatching(looked, step.filter).filter(isEnergy),
    { maxCount: step.maxAttachCount, minCount: step.minAttachCount },
    `${label}: 山札の上から見て ${holder.name} につけるエネルギー`,
    "deckTop"
  );
  state.attachFromDeckTop(step.lookCount, chosen, holder, step.restPlacement);
}

/** 山札の上から見て、条件に合うエネルギーを選び、1 枚ずつつける先のポケモンを選ぶ。 */
function lookAtDeckTopAndAttachToOwnPokemon(
  run: OperationRun,
  step: Extract<
    BasicOperation,
    { operation: "lookAtDeckTopAndAttachEnergyToOwnPokemon" }
  >
): void {
  const { context, label } = run;
  const { state } = context;
  const targets = listOwnPokemonMatching(state, step.targetFilter);
  state.markDeckTopKnown(step.lookCount);
  const chosen = chooseCardsWithin(
    context,
    listMatching(state.deck.slice(0, step.lookCount), step.filter).filter(
      isEnergy
    ),
    { maxCount: step.maxAttachCount, minCount: step.minAttachCount },
    `${label}: 山札の上から見てつけるエネルギー`,
    "deckTop"
  );
  const assignments = chosen.flatMap((energy) => {
    const target = chooseOnePokemon(
      context,
      targets,
      `${label}: ${energy.name} をつけるポケモン`,
      "energyRecipient"
    );
    return target === undefined ? [] : [{ energy, target }];
  });
  state.attachFromDeckTopToEach(
    step.lookCount,
    assignments,
    step.restPlacement
  );
}

/** つけ替える元のポケモン、エネルギー、つけ替える先のポケモンの順に選ぶ。 */
function moveEnergyBetweenOwnPokemon(
  run: OperationRun,
  step: Extract<BasicOperation, { operation: "moveEnergyToAnotherOwnPokemon" }>
): void {
  const { context, label } = run;
  const { state } = context;
  const from = chooseOnePokemon(
    context,
    listPokemonWithEnergyMatching(state, step.energyFilter),
    `${label}: エネルギーをつけ替える元のポケモン`
  );
  const [energy] =
    from === undefined
      ? []
      : chooseCardsWithin(
          context,
          listMatching(from.energies, step.energyFilter),
          { maxCount: 1, minCount: 1 },
          `${label}: ${from.name} からつけ替えるエネルギー`
        );
  const to =
    from === undefined || energy === undefined
      ? undefined
      : chooseOnePokemon(
          context,
          state.listPokemonInPlay().filter((pokemon) => pokemon !== from),
          `${label}: ${energy.name} をつけ替える先のポケモン`,
          "energyRecipient"
        );
  if (from !== undefined && energy !== undefined && to !== undefined) {
    state.moveAttachedEnergy(from, to, energy);
  }
}

/** ポケモンを 0〜maxPokemonCount 匹選び、それぞれにトラッシュのエネルギーを 1 枚ずつつける。 */
function attachFromDiscardToEachChosenPokemon(
  run: OperationRun,
  step: Extract<
    BasicOperation,
    { operation: "attachEnergyFromDiscardToEachChosenPokemon" }
  >
): void {
  const { context, label } = run;
  const { state } = context;
  const targets = choosePokemonUpTo(
    context,
    listOwnPokemonMatching(state, step.targetFilter),
    step.maxPokemonCount,
    `${label}: トラッシュのエネルギーをつけるポケモン`,
    "energyRecipient"
  );
  for (const target of targets) {
    const [energy] = chooseCardsWithin(
      context,
      listMatching(state.discard, step.energyFilter).filter(isEnergy),
      { maxCount: 1, minCount: 1 },
      `${label}: ${target.name} につけるトラッシュのエネルギー`
    );
    if (energy !== undefined) {
      state.attachEnergyByEffect(energy, target, "discard");
    }
  }
}

/** トラッシュのエネルギーを 0〜maxCount 枚選び、1 枚ずつつける先のポケモンを選ぶ(同じポケモンに何枚つけてもよい)。 */
function attachEnergyDistributed(
  run: OperationRun,
  step: EnergyForOwnPokemonStep,
  zone: EnergySourceZone
): void {
  const { context, label } = run;
  const { state } = context;
  const { chosen, targets } = chooseEnergiesForOwnPokemon(run, step, zone);
  for (const energy of chosen) {
    const target = chooseOnePokemon(
      context,
      targets,
      `${label}: ${energy.name} をつけるポケモン`,
      "energyRecipient"
    );
    if (target !== undefined) {
      state.attachEnergyByEffect(energy, target, zone);
    }
  }
}

/** 手札からエネルギーを 1〜maxCount 枚選び、効果の持ち主につける。 */
function attachEnergyFromHandToHolder(
  run: OperationRun,
  step: Extract<BasicOperation, { operation: "attachEnergyFromHandToSelf" }>
): void {
  const { context, label, source } = run;
  const holder = source.pokemon;
  if (holder === undefined) {
    return;
  }
  const chosen = chooseCardsWithin(
    context,
    listMatching(context.state.hand, step.energyFilter).filter(isEnergy),
    { maxCount: step.maxCount, minCount: 1 },
    `${label}: ${holder.name} につける手札のエネルギー`
  );
  for (const energy of chosen) {
    context.state.attachEnergyByEffect(energy, holder, "hand");
    resolveAttachedFromHandTriggers(context, energy, holder);
  }
}

/** 手札からエネルギーを 0 枚以上選び、1 枚ずつつける先のポケモンを選ぶ(同じポケモンに何枚つけてもよい)。 */
function attachEnergyFromHandDistributed(
  run: OperationRun,
  step: Extract<
    BasicOperation,
    { operation: "attachEnergyFromHandDistributedToPokemon" }
  >
): void {
  const { context, label } = run;
  const { state } = context;
  const energies = listMatching(state.hand, step.energyFilter).filter(isEnergy);
  const chosen = chooseCardsWithin(
    context,
    energies,
    { maxCount: energies.length, minCount: 0 },
    `${label}: 手札からつけるエネルギー`
  );
  const targets = listOwnPokemonMatching(state, step.targetFilter);
  for (const energy of chosen) {
    const target = chooseOnePokemon(
      context,
      targets,
      `${label}: ${energy.name} をつけるポケモン`,
      "energyRecipient"
    );
    if (target !== undefined) {
      state.attachEnergyByEffect(energy, target, "hand");
      resolveAttachedFromHandTriggers(context, energy, target);
    }
  }
}

/** コインを 1 回投げる。オモテとウラは 1/2 ずつとする(docs/solo-play-simulator-design.md「順 4 から送られた論点の決定」の 1)。 */
function flipsHeads(state: GameState): boolean {
  state.noteUncertainOutcome();
  return state.random.nextFloat() < 0.5;
}

/** つけるエネルギーの上限。コインで決まるときは、ここでウラが出るまで投げる(オモテとウラは 1/2 ずつ)。 */
function calculateAttachCount(
  count: AttachCount,
  { context, label }: OperationRun
): number {
  return count.kind === "fixed"
    ? count.value
    : countHeadsUntilTails(context.state, label);
}

export function countHeadsUntilTails(state: GameState, label: string): number {
  let heads = 0;
  while (flipsHeads(state)) {
    heads += 1;
  }
  state.record(`${label}: コインのオモテ ${heads} 回`);
  return heads;
}

/** 山札からエネルギーを 0〜上限枚選び、効果の持ち主につけて切る。 */
function searchDeckAndAttachToHolder(
  run: OperationRun,
  step: Extract<
    BasicOperation,
    { operation: "searchDeckAndAttachEnergyToSelf" }
  >
): void {
  const { context, label, source } = run;
  const { state } = context;
  const holder = source.pokemon;
  const maxCount = calculateAttachCount(step.maxCount, run);
  if (holder !== undefined && maxCount > 0) {
    for (const energy of chooseCardsWithin(
      context,
      listMatching(state.deck, step.energyFilter).filter(isEnergy),
      { maxCount, minCount: 0 },
      `${label}: 山札から ${holder.name} につけるエネルギー`,
      "deck"
    )) {
      state.attachEnergyByEffect(energy, holder, "deck");
    }
  }
  state.shuffleDeck();
}

/** つけ替える元のポケモンを 0 匹以上選び、それぞれからエネルギーを 0 枚以上選んで、効果の持ち主につけ替える。 */
function moveEnergyToHolder(run: OperationRun): void {
  const holder = run.source.pokemon;
  if (holder === undefined) {
    return;
  }
  moveChosenEnergies(
    run,
    listOtherPokemonWithEnergy(run.context.state, holder),
    holder,
    Number.POSITIVE_INFINITY
  );
}

/**
 * つけ替える元のポケモン(origins)を 0 匹以上選び、それぞれから合計 maxTotal 個までのエネルギーを選んで to につけ替える。
 * 同じカードは同じ参照を枚数分並べて表すため、エネルギーだけを選ぶとどのポケモンの 1 枚か決まらず、元のポケモンから選ぶ。
 */
function moveChosenEnergies(
  run: OperationRun,
  origins: readonly PokemonInPlay[],
  to: PokemonInPlay,
  maxTotal: number
): void {
  const { context, label } = run;
  let remaining = maxTotal;
  for (const from of choosePokemonUpTo(
    context,
    origins,
    origins.length,
    `${label}: ${to.name} にエネルギーをつけ替える元のポケモン`
  )) {
    const chosen = chooseCardsWithin(
      context,
      from.energies,
      { maxCount: Math.min(remaining, from.energies.length), minCount: 0 },
      `${label}: ${from.name} から ${to.name} につけ替えるエネルギー`
    );
    for (const energy of chosen) {
      context.state.moveAttachedEnergy(from, to, energy);
    }
    remaining -= chosen.length;
  }
}

/** 山札から count 枚(山札が足りなければ全部)を選び、残りを切ってから、選んだ順に山札の上に置く。 */
function searchDeckAndPlaceOnTop(run: OperationRun, count: number): void {
  const { context, label } = run;
  const { state } = context;
  const chosen = chooseCardsWithin(
    context,
    state.deck,
    { maxCount: count, minCount: count },
    `${label}: 山札の上に置くカード(先頭がいちばん上)`,
    "deck"
  );
  state.placeOnDeckTopAfterShuffle(chosen);
}

function evolveFromDeck(run: OperationRun, canContinueToStage2: boolean): void {
  const { context, label } = run;
  const { state } = context;
  const basics = listEvolvableBasics(state);
  const basicNames = new Set(basics.map((pokemon) => pokemon.name));
  const [stage1] = chooseCardsWithin(
    context,
    state.deck.filter(
      (card) =>
        card.stage === EvolutionStage.Stage1 &&
        card.evolvesFrom !== undefined &&
        basicNames.has(card.evolvesFrom)
    ),
    { maxCount: 1, minCount: 0 },
    `${label}: 山札から進化させる 1進化ポケモン`,
    "deck"
  );
  const target =
    stage1 === undefined
      ? undefined
      : chooseOnePokemon(
          context,
          basics.filter((pokemon) => pokemon.name === stage1.evolvesFrom),
          `${label}: 進化させるたねポケモン`
        );
  if (stage1 !== undefined && target !== undefined) {
    state.evolve(target, stage1, { from: "deck" });
    const [stage2] = canContinueToStage2
      ? chooseCardsWithin(
          context,
          state.deck.filter((card) => card.evolvesFrom === stage1.name),
          { maxCount: 1, minCount: 0 },
          `${label}: 続けて進化させる 2進化ポケモン`,
          "deck"
        )
      : [];
    if (stage2 !== undefined) {
      state.evolve(target, stage2, { from: "deck", ignoreFreshness: true });
    }
  }
  state.shuffleDeck();
}

function searchIntoHandAndAttachRest(
  run: OperationRun,
  step: Extract<
    BasicOperation,
    { operation: "searchDeckIntoHandAndAttachRest" }
  >
): void {
  const { context, label } = run;
  const { state } = context;
  const candidates = listMatching(state.deck, step.filter);
  const chosen = chooseCards(context, {
    candidates,
    fromDeck: true,
    maxCount: Math.min(step.maxCount, candidates.length),
    minCount: 0,
    mustHaveDistinctTypes: step.requiresDistinctTypes,
    purpose: `${label}: 山札から選ぶエネルギー`,
  });
  // 1 枚だけ選んだときは、そのエネルギーを手札に加え、つけない(公式 Q&A「アカマツ」、2026-09-23 確認)
  const [toHand] =
    chosen.length <= 1
      ? chosen
      : chooseCardsWithin(
          context,
          chosen,
          { maxCount: 1, minCount: 1 },
          `${label}: 手札に加えるエネルギー`,
          "deck"
        );
  const rest = [...chosen];
  if (toHand !== undefined) {
    state.takeFromDeckToHand(toHand);
    rest.splice(rest.indexOf(toHand), 1);
  }
  for (const energy of rest) {
    const target = chooseOnePokemon(
      context,
      listOwnPokemonMatching(state, step.targetFilter),
      `${label}: ${energy.name} をつけるポケモン`,
      "energyRecipient"
    );
    if (target !== undefined) {
      state.attachEnergyByEffect(energy, target, "deck");
    }
  }
  state.shuffleDeck();
}

/**
 * 山札から、picks のうち 1 つの条件に合うカードを上限まで手札に加えて切る。1 枚目を全部の条件の候補から選ばせ、
 * それが合う最初の条件で残りを選ぶ(どの条件にするかを、選ぶカードで決める)。条件の付いた選び方なので 0 枚でもよい。
 */
function searchDeckIntoHandFromOneOfPicks(
  run: OperationRun,
  picks: readonly { readonly filter: CardFilter; readonly maxCount: number }[]
): void {
  const { context, label } = run;
  const { state } = context;
  const [first] = chooseCardsWithin(
    context,
    state.deck.filter((card) =>
      picks.some((candidate) => matchesCardFilter(card, candidate.filter))
    ),
    { maxCount: 1, minCount: 0 },
    `${label}: 山札から手札に加える 1 枚目のカード`,
    "deck"
  );
  const pick =
    first === undefined
      ? undefined
      : picks.find((candidate) => matchesCardFilter(first, candidate.filter));
  if (first !== undefined && pick !== undefined) {
    state.takeFromDeckToHand(first);
    for (const card of chooseCardsWithin(
      context,
      listMatching(state.deck, pick.filter),
      { maxCount: pick.maxCount - 1, minCount: 0 },
      `${label}: 山札から続けて手札に加えるカード`,
      "deck"
    )) {
      state.takeFromDeckToHand(card);
    }
  } else {
    state.record(`${label}: 山札から手札に加えたカードはない`);
  }
  state.shuffleDeck();
}

/** ついているエネルギーのカード 1 種(同じ参照)と、ついている枚数、1 枚がエネルギーとして働いている個数。 */
interface AttachedEnergyKind {
  readonly attachedCount: number;
  readonly energy: Card;
  readonly unitsPerCard: number;
}

function listAttachedEnergyKinds(
  state: GameState,
  pokemon: PokemonInPlay
): AttachedEnergyKind[] {
  return [...new Set(pokemon.energies)].map((energy) => ({
    attachedCount: pokemon.energies.filter((attached) => attached === energy)
      .length,
    energy,
    unitsPerCard: toEnergyUnits(resolveEnergyProvision(state, pokemon, energy))
      .length,
  }));
}

/**
 * pokemon についているエネルギーのうち、「エネルギーを units 個トラッシュする」効果で選べる組。カードの枚数が units 以下で、
 * 働いている個数の合計が units 以上の組にする。1 枚で units 個ぶん以上として働くカード 1 枚だけを選べ(公式の上級
 * プレイヤー用ルールガイド Ver. 3.4 の C-01、2026-11-21 確認)、1 枚で足りる場でも units 枚まで選べる(公式 Q&A
 * 「はかいのせんこう」、2026-11-21 確認)。にげるときの「足りて、どの 1 枚を除いても足りなくなる組」に限る形は、後者の
 * 回答に合わないので採らない(カードの記録 049482 の裁定のデータ)。同じカードは同じ参照を枚数分並べて表しているので、
 * 同じ参照のエネルギーは区別せず、同じ組を 2 度は並べない。
 */
function listEnergySetsDiscardableAsUnits(
  state: GameState,
  pokemon: PokemonInPlay,
  units: number
): Card[][] {
  let partialSets: { cards: Card[]; unitTotal: number }[] = [
    { cards: [], unitTotal: 0 },
  ];
  for (const kind of listAttachedEnergyKinds(state, pokemon)) {
    partialSets = partialSets.flatMap(({ cards, unitTotal }) =>
      Array.from(
        { length: Math.min(kind.attachedCount, units - cards.length) + 1 },
        (_, count) => ({
          cards: [
            ...cards,
            ...Array.from({ length: count }, () => kind.energy),
          ],
          unitTotal: unitTotal + count * kind.unitsPerCard,
        })
      )
    );
  }
  return partialSets
    .filter(({ unitTotal }) => unitTotal >= units)
    .map(({ cards }) => cards);
}

/** chosen が、同じ参照を枚数まで数えて set に収まるか。 */
function isContainedIn(chosen: readonly Card[], set: readonly Card[]): boolean {
  const remaining = [...set];
  return chosen.every((card) => {
    const index = remaining.indexOf(card);
    if (index < 0) {
      return false;
    }
    remaining.splice(index, 1);
    return true;
  });
}

/**
 * 選べる組(sets)のどれかになるまで、エネルギーを 1 枚ずつ選ばせる。候補は、これまでに選んだカードにその 1 枚を足したものを
 * 含む組があるカード。これまでに選んだカードがそのまま選べる組になっていれば、そこで止められる(最小 0 枚)。枚数の範囲だけを
 * 1 回で渡さないのは、範囲に収まるが選べない組(個数が足りない組)を、選ぶ側のどの実装も返せないようにするため。
 */
function chooseOneOfEnergySets(
  context: EffectContext,
  sets: readonly (readonly Card[])[],
  purpose: string
): Card[] {
  const chosen: Card[] = [];
  for (;;) {
    const candidates = [...new Set(sets.flat())].filter((energy) =>
      sets.some((set) => isContainedIn([...chosen, energy], set))
    );
    const canStopHere = sets.some(
      (set) => set.length === chosen.length && isContainedIn(chosen, set)
    );
    const [next] = chooseCards(context, {
      candidates,
      losesChosenFrom: "attachedEnergies",
      maxCount: Math.min(1, candidates.length),
      minCount: canStopHere ? 0 : 1,
      purpose,
    });
    if (next === undefined) {
      return chosen;
    }
    chosen.push(next);
  }
}

/**
 * 効果の持ち主についているエネルギーを units 個トラッシュするときの、トラッシュするカード。個数の合計が units に満たなければ
 * すべて(指定の数ぶん無いときは、指定に一番近い数を選ぶ。同ガイドの D-04)。選べる組が 1 つなら問い合わせない。
 */
function chooseEnergiesToDiscardAsUnits(
  context: EffectContext,
  holder: PokemonInPlay,
  units: number,
  purpose: string
): Card[] {
  const unitTotal = listAttachedEnergyKinds(context.state, holder).reduce(
    (total, kind) => total + kind.attachedCount * kind.unitsPerCard,
    0
  );
  if (unitTotal < units) {
    return [...holder.energies];
  }
  const sets = listEnergySetsDiscardableAsUnits(context.state, holder, units);
  const [onlySet] = sets;
  return sets.length === 1 && onlySet !== undefined
    ? onlySet
    : chooseOneOfEnergySets(context, sets, purpose);
}

/** 効果の持ち主についているエネルギーを、すべてか、決まった数(働いている個数)を選んでトラッシュする。 */
function discardEnergyAttachedToHolder(
  run: OperationRun,
  step: Extract<BasicOperation, { operation: "discardEnergyAttachedToSelf" }>
): void {
  const { context, label, source } = run;
  const holder = source.pokemon;
  if (holder === undefined) {
    return;
  }
  const chosen =
    step.count.kind === "all"
      ? [...holder.energies]
      : chooseEnergiesToDiscardAsUnits(
          context,
          holder,
          step.count.value,
          `${label}: ${holder.name} からトラッシュするエネルギー`
        );
  for (const energy of chosen) {
    context.state.discardAttachedEnergy(holder, energy);
  }
  context.state.record(
    `${label}: ${holder.name} のエネルギー ${chosen.length} 枚をトラッシュ(${joinCardNames(chosen)})`
  );
}

/**
 * 相手の場のダメージのうち opponentPositions の足す先に amount を足す。2 つを指すときは、どちらか 1 つをプレイングの
 * 判断基準に選ばせ、全量を足す。2 つに分けて足させないのは、実戦で相手のポケモン 1 匹を指してダメカンをのせる形に
 * 合わせるため(Issue 78 の決定事項「何をどちらに足すか」)。
 */
function addDamageToChosenOpponentFieldPosition(
  context: EffectContext,
  opponentPositions: readonly FieldPosition[],
  amount: number,
  label: string
): void {
  const position = resolveOpponentFieldPositionForDamage(
    context,
    opponentPositions,
    `${label}: 足す先(相手のバトル場のダメージか、相手のベンチのダメージか)`
  );
  addDamageToOpponentField(context.state, position, amount, label);
}

/** ダメカンののった自分のポケモンを 1 匹選び、ダメカンを maxCount 個まで取り除いて、その分を相手の場のダメージに足す。 */
function moveDamageCountersToOpponentField(
  run: OperationRun,
  step: {
    readonly maxCount: number;
    readonly opponentPositions: readonly FieldPosition[];
  }
): void {
  const { context, label } = run;
  const { state } = context;
  const pokemon = chooseOnePokemon(
    context,
    listPokemonWithDamage(state),
    `${label}: ダメカンを相手の場にのせ替えるポケモン`
  );
  if (pokemon === undefined) {
    return;
  }
  const moved =
    Math.min(pokemon.damage / DAMAGE_PER_COUNTER, step.maxCount) *
    DAMAGE_PER_COUNTER;
  pokemon.damage -= moved;
  addDamageToChosenOpponentFieldPosition(
    context,
    step.opponentPositions,
    moved,
    `${label}(${pokemon.name} から)`
  );
}

function evolveWithRareCandy(run: OperationRun): void {
  const { context, label } = run;
  const pairs = listRareCandyPairs(context.state);
  const [stage2] = chooseCardsWithin(
    context,
    [...new Set(pairs.map((pair) => pair.stage2))],
    { maxCount: 1, minCount: 1 },
    `${label}: 手札から出す 2進化ポケモン`
  );
  const target =
    stage2 === undefined
      ? undefined
      : chooseOnePokemon(
          context,
          pairs
            .filter((pair) => pair.stage2 === stage2)
            .map((pair) => pair.target),
          `${label}: ${stage2.name} に進化させるたねポケモン`
        );
  if (stage2 !== undefined && target !== undefined) {
    context.state.evolveSkippingStage1(target, stage2);
    // ふしぎなアメで手札から出した 2進化ポケモンも「手札から出して進化させたとき」に当たる(公式 Q&A「ふしぎなアメ」:
    // 手札からポケモンのカードを出して進化していれば、そのときに使える特性を使える。2026-09-24 確認)
    resolveAbilityTriggers(context, target, "triggeredWhenEvolvedFromHand");
  }
}

const operationRunners: {
  readonly [Name in BasicOperation["operation"]]: OperationRunner<Name>;
} = {
  addCardsDiscardedFromDeckTopInThisEffectToHand: (
    step,
    { context, label, progress }
  ) => {
    const { state } = context;
    const available = progress.cardsDiscardedFromDeckTop.filter((card) =>
      state.discard.includes(card)
    );
    for (const card of chooseCardsWithin(
      context,
      available,
      step,
      `${label}: 山札の上からトラッシュしたカードから手札に加えるカード`
    )) {
      state.takeFromDiscardToHand(card);
    }
  },
  addDamageToOpponentField: (step, { context, label }) =>
    addDamageToChosenOpponentFieldPosition(
      context,
      step.opponentPositions,
      step.amount,
      label
    ),
  addFromDiscardToHand: (step, { context, label }) => {
    const chosen = chooseCardsWithin(
      context,
      listMatching(context.state.discard, step.filter),
      step,
      `${label}: トラッシュから手札に加えるカード`
    );
    for (const card of chosen) {
      context.state.takeFromDiscardToHand(card);
    }
  },
  attachEnergyFromDiscardDistributedToPokemon: (step, run) =>
    attachEnergyDistributed(run, step, "discard"),
  attachEnergyFromDiscardToEachChosenPokemon: (step, run) =>
    attachFromDiscardToEachChosenPokemon(run, step),
  attachEnergyFromDiscardToOnePokemon: (step, run) =>
    attachEnergyToOnePokemon(run, step, "discard"),
  attachEnergyFromHand: (step, run) => attachEnergyChosenFromHand(run, step),
  attachEnergyFromHandDistributedToPokemon: (step, run) =>
    attachEnergyFromHandDistributed(run, step),
  attachEnergyFromHandToSelf: (step, run) =>
    attachEnergyFromHandToHolder(run, step),
  discardEnergyAttachedToSelf: (step, run) =>
    discardEnergyAttachedToHolder(run, step),
  discardFromDeckTop: (step, { context, progress }) => {
    progress.cardsDiscardedFromDeckTop.push(
      ...context.state.discardFromDeckTop(step.count)
    );
  },
  discardFromHand: (step, { context, label, progress }) => {
    const chosen = chooseHandCardsToDiscard(
      context,
      listMatchingOrAll(context.state.hand, step.filter),
      step,
      `${label}: トラッシュする手札`
    );
    context.state.discardFromHand(chosen);
    progress.discardedCount += chosen.length;
  },
  discardHand: (_, { context }) => {
    context.state.discardHand();
  },
  discardSelf: (_, { context, label, source }) => {
    const holder = source.pokemon;
    if (holder?.energies.includes(source.card)) {
      context.state.discardAttachedEnergy(holder, source.card);
      context.state.record(`${label}: ${source.card.name} をトラッシュ`);
    }
  },
  discardStadiumInPlay: (_, { context }) => {
    context.state.discardStadium();
    // ゼロの大空洞がトラッシュされてベンチの上限が下がったら、ベンチをトラッシュする
    trimBenchToLimit(context);
  },
  drawCards: (step, { context, label, progress }) => {
    const count = calculateDrawCount(step.count, context.state, progress);
    const drawn = context.state.draw(count);
    context.state.record(
      `${label}: ${drawn.length} 枚引く(${joinCardNames(drawn)})`
    );
  },
  evolveBasicToStage2FromHand: (_, run) => evolveWithRareCandy(run),
  evolveFromDeck: (step, run) => evolveFromDeck(run, step.canContinueToStage2),
  healOwnPokemon: (step, { context, label }) => {
    const targets = listHealingTargets(context.state, step.target);
    const heal = (pokemon: PokemonInPlay) => {
      const amount =
        step.amount === "all"
          ? pokemon.damage
          : Math.min(step.amount, pokemon.damage);
      pokemon.damage -= amount;
      context.state.record(`${label}: ${pokemon.name} の HP を ${amount} 回復`);
      if (step.returnHealedPokemonEnergyToHand) {
        for (const energy of [...pokemon.energies]) {
          context.state.returnAttachedEnergyToHand(pokemon, energy);
        }
      }
    };
    if (step.target === "all") {
      for (const pokemon of targets) {
        heal(pokemon);
      }
    } else {
      const pokemon = chooseOnePokemon(
        context,
        targets,
        `${label}: HP を回復するポケモン`
      );
      if (pokemon !== undefined) {
        heal(pokemon);
      }
    }
  },
  increaseAttackDamageThisTurn: (step, { context, label }) => {
    context.state.increaseAttackDamageThisTurn({
      amount: step.amount,
      attackerFilter: step.attackerFilter,
    });
    context.state.record(`${label}: この番のワザのダメージ +${step.amount}`);
  },
  knockOutSelf: (_, { context, source }) => {
    if (source.pokemon !== undefined) {
      knockOutOwnPokemon(context, source.pokemon, "ownCardEffect");
    }
  },
  lookAtDeckTopAndAttachEnergyToOwnPokemon: (step, run) =>
    lookAtDeckTopAndAttachToOwnPokemon(run, step),
  lookAtDeckTopAndAttachEnergyToSelf: (step, run) =>
    lookAtDeckTopAndAttachToSelf(run, step),
  lookAtDeckTopAndTakeIntoHand: (step, { context, label }) => {
    const looked = context.state.deck.slice(0, step.lookCount);
    context.state.markDeckTopKnown(step.lookCount);
    const chosen = chooseCardsWithin(
      context,
      listMatching(looked, step.filter),
      { maxCount: step.maxTakeCount, minCount: step.minTakeCount },
      `${label}: 山札の上から見て手札に加えるカード`,
      "deckTop"
    );
    context.state.takeFromDeckTop(step.lookCount, chosen, step.restPlacement);
  },
  moveAnyEnergyFromOwnPokemonToSelf: (_, run) => moveEnergyToHolder(run),
  moveDamageCountersToOpponentField: (step, run) =>
    moveDamageCountersToOpponentField(run, step),
  moveEnergyFromBenchToActive: (step, run) => {
    const { active, bench } = run.context.state;
    if (active !== undefined) {
      moveChosenEnergies(
        run,
        bench.filter((pokemon) => pokemon.energies.length > 0),
        active,
        step.maxCount
      );
    }
  },
  moveEnergyFromSwitchedOutPokemonToActive: (
    _,
    { context, label, progress }
  ) => {
    const { state } = context;
    const from = progress.switchedOutPokemon;
    const to = state.active;
    if (from === undefined || to === undefined) {
      return;
    }
    // ベンチに下がったポケモンにエネルギーがあれば、つけ替えないことは選べない(公式 Q&A「ヒガナの信頼」、2026-09-24 確認)
    for (const energy of chooseCardsWithin(
      context,
      from.energies,
      { maxCount: 1, minCount: 1 },
      `${label}: ${from.name} から ${to.name} につけ替えるエネルギー`
    )) {
      state.moveAttachedEnergy(from, to, energy);
    }
  },
  moveEnergyToAnotherOwnPokemon: (step, run) =>
    moveEnergyBetweenOwnPokemon(run, step),
  placeDamageCountersOnEachOpponentPokemon: (step, { context, label }) => {
    const damage = step.count * DAMAGE_PER_COUNTER;
    addDamageToOpponentField(context.state, "active", damage, label);
    addDamageToOpponentField(
      context.state,
      "bench",
      OPPONENT_BENCH_POKEMON_COUNT * damage,
      label
    );
  },
  placeFromDiscardOntoBench: (step, run) =>
    placeOntoBenchFrom(run, "discard", step),
  placeHandCardsOnDeckTop: (step, { context, label }) => {
    const chosen = chooseCardsWithin(
      context,
      context.state.hand,
      { maxCount: step.count, minCount: step.count },
      `${label}: 山札の上に置く手札(先頭がいちばん上)`
    );
    context.state.placeHandCardsOnDeckTop(chosen);
  },
  placeSelfOnBenchFromHand: (_, { context, source }) => {
    const { state } = context;
    state.placeOnBench(source.card, {
      benchLimit: calculateBenchLimit(state),
      byEffect: true,
      from: "hand",
    });
  },
  preventSelfFromAttackingDuringOwnNextTurn: (
    _,
    { context, label, source }
  ) => {
    const holder = source.pokemon;
    if (holder === undefined) {
      return;
    }
    // state.turn は自分の番だけを数える番号なので、次の自分の番は +1
    holder.turnUnableToAttack = context.state.turn + 1;
    context.state.record(
      `${label}: 次の自分の番、${holder.name} はワザを使えない`
    );
  },
  replaceSelfWithPokemonFromDeck: (step, { context, label, source }) => {
    const { state } = context;
    const holder = source.pokemon;
    const [card] =
      holder === undefined
        ? []
        : chooseCardsWithin(
            context,
            listMatching(state.deck, step.filter).filter(isPokemon),
            { maxCount: 1, minCount: 0 },
            `${label}: ${holder.name} と入れ替える山札のポケモン`,
            "deck"
          );
    if (holder !== undefined && card !== undefined) {
      state.replacePokemonWithDeckCard(holder, card);
    }
    state.shuffleDeck();
  },
  returnEnergyAttachedToSelfToHand: (step, { context, label, source }) => {
    const holder = source.pokemon;
    if (holder === undefined) {
      return;
    }
    const chosen = chooseCardsWithin(
      context,
      holder.energies,
      { maxCount: step.count, minCount: step.count },
      `${label}: ${holder.name} から手札に戻すエネルギー`
    );
    // 選んだ並びが holder.energies そのものでも、戻すたびに減る配列を読まないよう写してから回す
    for (const energy of [...chosen]) {
      context.state.returnAttachedEnergyToHand(holder, energy);
    }
  },
  returnFromDiscardToDeck: (step, { context, label }) => {
    const chosen = chooseCardsWithin(
      context,
      listMatching(context.state.discard, step.filter),
      step,
      `${label}: トラッシュから山札に戻すカード`
    );
    context.state.returnFromDiscardToDeck(chosen);
  },
  returnPokemonToHand: (step, { context, label, source }) =>
    returnToZone(
      context,
      step.target === "self"
        ? source.pokemon
        : chooseOnePokemon(
            context,
            context.state.listPokemonInPlay(),
            `${label}: 手札に戻すポケモン`,
            "returnedToHand"
          ),
      "hand"
    ),
  returnSelfToDeck: (_, { context, source }) =>
    returnToZone(context, source.pokemon, "deck"),
  searchDeckAndAttachEnergyDistributedToPokemon: (step, run) => {
    attachEnergyDistributed(run, step, "deck");
    run.context.state.shuffleDeck();
  },
  searchDeckAndAttachEnergyToEachPokemon: (step, { context, label }) => {
    const { state } = context;
    for (const target of listOwnPokemonMatching(state, step.targetFilter)) {
      const [energy] = chooseCardsWithin(
        context,
        listMatching(state.deck, step.energyFilter),
        { maxCount: 1, minCount: 0 },
        `${label}: ${target.name} につけるエネルギー`,
        "deck"
      );
      if (energy !== undefined) {
        state.attachEnergyByEffect(energy, target, "deck");
      }
    }
    state.shuffleDeck();
  },
  searchDeckAndAttachEnergyToOnePokemon: (step, run) => {
    attachEnergyToOnePokemon(run, step, "deck");
    run.context.state.shuffleDeck();
  },
  searchDeckAndAttachEnergyToSelf: (step, run) =>
    searchDeckAndAttachToHolder(run, step),
  searchDeckAndPlaceOnTopAfterShuffle: (step, run) =>
    searchDeckAndPlaceOnTop(run, step.count),
  searchDeckIntoHand: (step, { context, label }) => {
    const { state } = context;
    const handCountBefore = state.hand.length;
    for (const [pickIndex, pick] of step.picks.entries()) {
      const candidates = listMatching(state.deck, pick.filter);
      const candidatesOfLaterChoices = step.picks
        .slice(pickIndex + 1)
        .flatMap((later) => listMatching(state.deck, later.filter));
      const chosen = chooseCards(context, {
        candidates,
        ...(candidatesOfLaterChoices.length === 0
          ? {}
          : { candidatesOfLaterChoices }),
        fromDeck: true,
        maxCount: Math.min(pick.maxCount, candidates.length),
        minCount: minCountForDeckSearch(pick.filter, candidates.length),
        purpose: `${label}: 山札から手札に加えるカード`,
      });
      for (const card of chosen) {
        state.takeFromDeckToHand(card);
      }
    }
    if (state.hand.length === handCountBefore) {
      state.record(`${label}: 山札から手札に加えたカードはない`);
    }
    state.shuffleDeck();
  },
  searchDeckIntoHandAndAttachRest: (step, run) =>
    searchIntoHandAndAttachRest(run, step),
  searchDeckIntoHandFromOneOfPicks: (step, run) =>
    searchDeckIntoHandFromOneOfPicks(run, step.picks),
  searchDeckOntoBench: (step, run) => {
    placeOntoBenchFrom(run, "deck", step);
    run.context.state.shuffleDeck();
  },
  shuffleHandIntoDeck: (_, { context }) => context.state.returnHandToDeck(),
  switchActiveWithBench: (step, { context, label, progress }) => {
    const { state } = context;
    const benched = chooseOnePokemon(
      context,
      state.active === undefined
        ? []
        : listBenchMatchingOrAll(state, step.benchFilter),
      `${label}: バトル場と入れ替えるベンチポケモン`,
      "newActive"
    );
    if (benched !== undefined) {
      progress.switchedOutPokemon = state.active;
      state.switchActive(benched);
    }
  },
  switchSelfWithActive: (_, { context, source }) => {
    const holder = source.pokemon;
    if (holder !== undefined && context.state.bench.includes(holder)) {
      context.state.switchActive(holder);
    }
  },
};

function runOperation<Name extends BasicOperation["operation"]>(
  step: Extract<BasicOperation, { operation: Name }>,
  run: OperationRun
): void {
  const runner: OperationRunner<Name> = operationRunners[step.operation];
  runner(step, run);
}

/** 操作の列の 1 歩を、実行する基本操作の並びにする。条件やコインで分かれる歩は、ここで条件を判定し、コインを投げる。 */
function resolveBranch(step: EffectStep, run: OperationRun): BasicOperation[] {
  const { context, label, source } = run;
  switch (step.operation) {
    case "branchOnCondition":
      return areConditionsMet(context.state, [step.condition], source)
        ? step.stepsWhenMet
        : step.stepsOtherwise;
    case "branchOnCoinFlip": {
      const isHeads = flipsHeads(context.state);
      context.state.record(`${label}: コインは${isHeads ? "オモテ" : "ウラ"}`);
      return isHeads ? step.stepsWhenHeads : [];
    }
    default:
      return [step];
  }
}

/**
 * 効果を実行する。「のぞむなら」の効果は、起こすかを問い合わせてから実行する。途中で勝敗が決まったら、その時点で対戦が
 * 終わるので残りの操作は実行しない。
 */
export function runEffect(
  context: EffectContext,
  effect: Effect,
  source: EffectSource,
  label: string
): void {
  if (
    effect.isOptional &&
    !context.choices.choosesToApplyOptionalEffect(context.state, label, effect)
  ) {
    return;
  }
  const run: OperationRun = {
    context,
    label,
    progress: {
      cardsDiscardedFromDeckTop: [],
      discardedCount: 0,
      switchedOutPokemon: undefined,
    },
    source,
  };
  for (const step of effect.steps) {
    if (context.state.decision !== undefined) {
      return;
    }
    for (const inner of resolveBranch(step, run)) {
      if (context.state.decision !== undefined) {
        return;
      }
      runOperation(inner, run);
    }
  }
}

// ---- 特性を使った記録と、場に出したとき・進化させたときのきっかけ ----

export function markAbilityUsed(
  state: GameState,
  pokemon: PokemonInPlay | undefined,
  abilityName: string,
  cardInHand?: Card
): void {
  pokemon?.abilitiesUsedThisTurn.add(abilityName);
  state.abilityNamesUsedThisTurn.push(abilityName);
  // 手札にあるポケモンの特性は、場のポケモンが無いので、手札のカードの名前で書く
  const user = pokemon?.name ?? `手札の ${cardInHand?.name ?? "ポケモン"}`;
  state.record(`${user} の特性 ${abilityName} を使う`);
}

/**
 * 「手札からベンチに出したとき」「手札から出して進化させたとき」の特性で、使えるものを、使うかを問い合わせてから使う。
 * 対戦の準備でベンチに出したときと、山札から進化させたときは呼ばない(公式 Q&A「ニャースex」)。
 */
export function resolveAbilityTriggers(
  context: EffectContext,
  pokemon: PokemonInPlay,
  kind: "triggeredWhenPlacedOnBenchFromHand" | "triggeredWhenEvolvedFromHand"
): void {
  const { state } = context;
  const { card } = pokemon;
  if (card.record.category !== CardCategory.Pokemon) {
    return;
  }
  for (const ability of card.record.abilities) {
    const { translation } = ability;
    if (
      translation?.kind === kind &&
      !isAbilityNegated(state, pokemon) &&
      canStartEffect(state, translation.effect, { card, pokemon }, undefined) &&
      context.choices.choosesToApplyOptionalEffect(
        state,
        ability.name,
        translation.effect
      )
    ) {
      markAbilityUsed(state, pokemon, ability.name);
      runEffect(context, translation.effect, { card, pokemon }, ability.name);
    }
  }
}

// ---- カードの効果の検索と、手札からつけたときのきっかけ ----

export function findCardEffects<Kind extends CardEffect["kind"]>(
  card: Card,
  kind: Kind
): Extract<CardEffect, { kind: Kind }>[] {
  if (!("cardEffects" in card.record)) {
    return [];
  }
  return card.record.cardEffects.filter(
    (cardEffect): cardEffect is Extract<CardEffect, { kind: Kind }> =>
      cardEffect.kind === kind
  );
}

/** 手札からエネルギーをつけたときの効果(テレパス超エネルギー)を実行する。 */
export function resolveAttachedFromHandTriggers(
  context: EffectContext,
  energy: Card,
  target: PokemonInPlay
): void {
  const source: EffectSource = { card: energy, pokemon: target };
  for (const cardEffect of findCardEffects(
    energy,
    "triggeredWhenAttachedFromHand"
  )) {
    // ベンチが 5 匹のときテレパス超エネルギーはつけられるが、山札を見ることはできない
    // (公式 Q&A「テレパス超エネルギー」、2026-09-23 確認)。最初の操作に対象が無ければ効果は起きない
    if (canStartEffect(context.state, cardEffect.effect, source, undefined)) {
      runEffect(context, cardEffect.effect, source, energy.name);
    }
  }
}
