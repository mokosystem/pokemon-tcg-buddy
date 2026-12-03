/**
 * Issue 70 で計測するプレイングの判断基準の設定の一覧。設定の名前は計測スクリプトの引数と設計文書の表に使う。
 * 候補 2〜4 は、設定(先を試す回数など)を 2 通りずつ測る(Issue 70 の決定事項「候補」)。
 */

import {
  createFirstActionPolicy,
  createPlayoutActionPolicy,
  createRandomActionPolicy,
} from "./action-list-playing-policies.ts";
import {
  chooseActiveDraw,
  chooseDrawBeforeEndingTurn,
} from "./active-draw-ability.ts";
import { calculateAttackDamage } from "./attack-damage.ts";
import { listUsableAttacksOfActive } from "./card-effects.ts";
import { CardCategory } from "./card-record-schema.ts";
import { type Card, isEnergy } from "./cards.ts";
import { listAttackCandidatesWithCosts } from "./continuous-effects.ts";
import { type EffectContext, firstCandidateChoices } from "./effect-choices.ts";
import { advanceBattleStyleSoloPlay, type PlayingPolicy } from "./engine.ts";
import { playHandAttacker } from "./hand-ability-attack.ts";
import type { IdealBoard } from "./ideal-board.ts";
import { createIdealBoardGuide } from "./ideal-board-guide.ts";
import {
  chooseEnergyAttachmentTowardIdealBoard,
  createIdealBoardHint,
  createIdealBoardPlayout,
  filterTurnActionsTowardIdealBoard,
} from "./ideal-board-playout.ts";
import {
  createLearnedEvaluationTrialScorer,
  type LearnedWinRateModel,
} from "./learned-win-rate-evaluation.ts";
import {
  type ActionOf,
  listAvailableAbilityActions,
  listAvailableHandActions,
  listAvailableRetreatActions,
  type PlayerAction,
  performAction,
} from "./player-actions.ts";
import { createPlayoutTrialScorer } from "./playout-trial-scorers.ts";
import { createSeededRandom, derivePolicySeed } from "./random.ts";
import {
  createSearchPolicy,
  type SearchHint,
  type TrialScore,
  type TrialScorer,
  type TrialScoreTieBreak,
} from "./search-policy.ts";
import {
  type GameState,
  listUnpaidCost,
  type PokemonInPlay,
  PRIZE_COUNT,
} from "./state.ts";
import { deferSwitchBeforeDrawing } from "./switch-before-drawing.ts";
import { createTurnSequenceSearchPolicy } from "./turn-sequence-search-policy.ts";
import { prepareWinningEnergyAttack } from "./winning-energy-attack.ts";

/** 計測する設定の名前。設計文書の表と計測スクリプトの引数に使う。 */
export type PlayingPolicySettingName =
  | "ideal-board-hinted-search-16"
  | "ideal-board-search-16"
  | "prize-progress-search"
  | "first-action"
  | "random-action"
  | "playout-win-rate-8"
  | "playout-win-rate-32"
  | "playout-prize-tie-break-8"
  | "playout-prize-tie-break-32"
  | "turn-sequence-32"
  | "turn-sequence-128"
  | "learned-evaluation-500"
  | "learned-evaluation-2000";

/** 設定の数。設定ごとに使う欄だけを持つ。 */
export interface PlayingPolicyParameters {
  /**
   * 探索が手がかり(理想の盤面に近づく手)を選ぶ、点数の差の幅(search-policy.ts の SearchHint)。省いた設定は、手がかりを
   * 使わない。
   */
  readonly hintMargin?: number;
  /** 調べる並びの数(候補 3)。 */
  readonly maxEvaluatedSequences?: number;
  /** 候補の手 1 つを何回試すか(候補 2、2b、4)。 */
  readonly samplesPerCandidate?: number;
  /** 1 つの並びの試し回しの回数(候補 3)。 */
  readonly samplesPerSequence?: number;
  /** デッキごとの学習の対戦の回数(候補 4)。 */
  readonly trainingGamesPerDeck?: number;
}

/**
 * デッキごとの入力と準備の結果。learnedModel は学習が要る設定(候補 4 と Issue 77 の設定)だけが使い、deckCards と idealBoard は
 * 理想の盤面を使う設定(名前が ideal-board で始まる設定)だけが使う。
 */
export interface PlayingPolicyPreparation {
  /** デッキの 60 枚の並びで最初に出てきた順のカードの名前。候補 4 の盤面の特徴に使う。 */
  readonly deckCardNames: readonly string[];
  /** デッキの 60 枚。理想の盤面に書かれた名前のカードの記録を引くのに使う。 */
  readonly deckCards?: readonly Card[];
  /** デッキの主軸の理想の盤面(GLOSSARY.md)。デッキの 60 枚と並ぶ入力。 */
  readonly idealBoard?: IdealBoard;
  readonly learnedModel?: LearnedWinRateModel;
}

export interface PlayingPolicySetting {
  /** Issue 70 の候補の番号("1"、"2"、"2b"、"3"、"4")。 */
  readonly candidate: string;
  /**
   * 準備が済んだデッキの情報と数から、試行ごとのプレイングの判断基準を作る。テストは数を 1〜2 に下げて渡し、
   * 計測は parameters をそのまま渡す。
   */
  readonly createPolicy: (
    preparation: PlayingPolicyPreparation,
    parameters: PlayingPolicyParameters,
    policySeed: number
  ) => PlayingPolicy;
  /** 計測で使う数。 */
  readonly parameters: PlayingPolicyParameters;
}

/** 候補 4 の 1 つの候補の手を試す回数(Issue 70 の実装計画「5.4」で決めた値。値を変えて比べた計測は無い)。 */
const LEARNED_EVALUATION_SAMPLES_PER_CANDIDATE = 4;
/** 候補 3 の 1 つの並びの試し回しの回数。 */
const TURN_SEQUENCE_SAMPLES_PER_SEQUENCE = 8;
/** 候補 3 が、ワザと効果の中の選択などを任せる候補 2b の試す回数。 */
const TURN_SEQUENCE_BASE_SAMPLES_PER_CANDIDATE = 8;

const playoutTrialScorer = createPlayoutTrialScorer(createPlayoutActionPolicy);

function chooseEnergyForAttack(context: EffectContext, seed: number) {
  const { state } = context;
  if (state.active === undefined) {
    return;
  }
  let bestGain = 0;
  const actions = listAvailableHandActions(context, isEnergy).filter(
    (action) => action.kind === "attachEnergy"
  );
  if (actions.length === 0) {
    return;
  }
  let best: (typeof actions)[number] | undefined;
  const potentials = state
    .listPokemonInPlay()
    .map((pokemon) => estimateAttackPotential(state, pokemon));
  for (const action of actions) {
    const trial = state.clone(createSeededRandom(seed));
    trial.remixUnseenCards();
    performAction({ choices: context.choices, state: trial }, action);
    const target = trial.listPokemonInPlay()[action.targetIndex];
    const before = potentials[action.targetIndex];
    if (target === undefined || before === undefined) {
      continue;
    }
    const gain =
      (estimateAttackPotential(trial, target) - before) /
      (action.targetIndex === 0 ? 1 : 2);
    if (gain > bestGain) {
      bestGain = gain;
      best = action;
    }
  }
  return best;
}
function estimateAttackPotential(
  state: GameState,
  pokemon: PokemonInPlay
): number {
  const { candidates, units } = listAttackCandidatesWithCosts(state, pokemon);
  return Math.max(
    0,
    ...candidates.map(
      ({ cost, usable }) =>
        (calculateAttackDamage(state, pokemon, usable.attack) ?? 0) /
        (1 + listUnpaidCost(cost, units).length) ** 2
    )
  );
}

function chooseRetreatBeforeKnockOut(context: EffectContext, seed: number) {
  const retreats = listAvailableRetreatActions(context.state);
  if (retreats.length === 0) {
    return;
  }
  const compare = (retreat?: ActionOf<"retreat">) => {
    const state = context.state.clone(createSeededRandom(seed));
    state.remixUnseenCards();
    const future = createPlayoutActionPolicy(seed);
    if (retreat) {
      performAction({ choices: future, state }, retreat);
    }
    advanceBattleStyleSoloPlay(
      { choices: future, state },
      future,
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
  const stay = compare();
  if (stay.opponentRemaining === context.state.opponentRemainingPrizeCount) {
    return;
  }
  let best = stay;
  let chosen: (typeof retreats)[number] | undefined;
  for (const retreat of retreats) {
    const result = compare(retreat);
    if (
      !result.lost &&
      result.ownRemaining <= stay.ownRemaining &&
      result.opponentRemaining > best.opponentRemaining
    ) {
      if (
        result.opponentRemaining === context.state.opponentRemainingPrizeCount
      ) {
        return retreat;
      }
      best = result;
      chosen = retreat;
    }
  }
  return chosen;
}

function createPrizeProgressPlayout(seed: number): PlayingPolicy {
  const playout = createPlayoutActionPolicy(seed);
  return {
    ...playout,
    choosePokemonToPromoteAfterKnockOut: (state, candidates) => {
      const most = Math.max(
        ...candidates.map((pokemon) => pokemon.energies.length)
      );
      return playout.choosePokemonToPromoteAfterKnockOut(
        state,
        candidates.filter((pokemon) => pokemon.energies.length === most)
      );
    },
    playTurn: (context) => {
      const draw = chooseActiveDraw(context);
      if (draw !== undefined) {
        performAction(context, draw);
      }
      const energyAbility = listAvailableAbilityActions(context).find(
        (action) => {
          const card =
            context.state.listPokemonInPlay()[action.pokemonIndex]?.card;
          if (card?.record.category !== CardCategory.Pokemon) {
            return false;
          }
          const effect = card.record.abilities.find(
            (entry) => entry.name === action.abilityName
          )?.translation;
          return (
            effect?.kind === "activatedInPlay" &&
            effect.effect.steps.some(
              (step) => step.operation === "attachEnergyFromHand"
            )
          );
        }
      );
      if (energyAbility !== undefined) {
        performAction(context, energyAbility);
      }
      playHandAttacker(context, seed);
      const energy = chooseEnergyForAttack(context, seed);
      if (energy !== undefined) {
        performAction(context, energy);
      }
      const trigger = listAvailableHandActions(
        context,
        (card) =>
          card.record.category === CardCategory.Pokemon &&
          card.record.abilities.some(
            (ability) =>
              ability.translation?.kind === "triggeredWhenPlacedOnBenchFromHand"
          )
      ).find((action) => action.kind === "placeOnBench");
      if (trigger !== undefined) {
        performAction(context, trigger);
      }
      playout.playTurn(context);
      const retreat = chooseRetreatBeforeKnockOut(context, seed);
      if (retreat !== undefined) {
        performAction(context, retreat);
      }
    },
  };
}

/**
 * 試し回しの手順から、探索の 1 回の試しの点数を出す関数を作る。同じ局面から続きを 4 通り試し、点数の高い 2 通りを平均する。
 * 1 通りの点数は、試し回しの勝敗と、自分が取ったサイドの割合の平均。勝てる試し回しが少ない局面でも、場が空になって早く負ける
 * 手より、自分がサイドを取り進める手を選ぶため。
 */
function createPrizeProgressTrialScorer(
  createPlayoutPolicy: (seed: number) => PlayingPolicy
): TrialScorer {
  const playToDecision = createPlayoutTrialScorer(createPlayoutPolicy);
  const scoreOneContinuation: TrialScorer = (input) => {
    const score = playToDecision(input);
    const damage = input.state.opponentFieldDamage;
    const partial =
      score.winRate === 0 && (damage.active > 0 || damage.bench > 0) ? 0.5 : 0;
    const progress =
      (PRIZE_COUNT - input.state.prizes.length + partial) / PRIZE_COUNT;
    return { ...score, winRate: (score.winRate + progress) / 2 };
  };
  return (input) => {
    let { seed } = input;
    const trials: TrialScore[] = [];
    for (let i = 0; i < 3; i += 1) {
      seed = derivePolicySeed(seed);
      const trial = input.state.clone(createSeededRandom(seed));
      trials.push(scoreOneContinuation({ ...input, seed, state: trial }));
    }
    const first = scoreOneContinuation(input);
    const best = [first, ...trials]
      .sort((left, right) => right.winRate - left.winRate)
      .slice(0, 2);
    return {
      prizeDifference:
        best.reduce((total, trial) => total + trial.prizeDifference, 0) /
        best.length,
      winRate:
        best.reduce((total, trial) => total + trial.winRate, 0) / best.length,
    };
  };
}

const playToDecision = createPlayoutTrialScorer(createPrizeProgressPlayout);
const scorePrizeProgress = createPrizeProgressTrialScorer(
  createPrizeProgressPlayout
);

/** 試しの点数を、試し回しの点数 7 と、学習した場の評価 1 の割合で合わせる。 */
function blendWithLearnedEvaluation(
  preparation: PlayingPolicyPreparation,
  scoreByPlayout: TrialScorer,
  createPlayoutPolicy: (seed: number) => PlayingPolicy
): TrialScorer {
  const { learnedModel } = preparation;
  if (learnedModel === undefined) {
    throw new Error("学習した場の評価がない");
  }
  const predict = createLearnedEvaluationTrialScorer(
    learnedModel,
    preparation.deckCardNames,
    createPlayoutPolicy
  );
  return (input) => {
    const copy = input.state.clone(createSeededRandom(input.seed));
    const modelScore = predict({ ...input, state: copy });
    const outcome = scoreByPlayout(input);
    return {
      ...outcome,
      winRate: (7 * outcome.winRate + modelScore.winRate) / 8,
    };
  };
}

/**
 * Issue 77 の改善で採った探索。1 手ずつ選ぶ探索に、引く特性を先に使う、引ける間は入れ替えを後に回す、費用なしで山札を探せる
 * 効果ではカードを比べる、相手の残りサイドが 1 枚なら取り切る手を先に試す、の 4 つを足したもの
 * (docs/playing-policy-improvement-log.md の第 52・53・56・59・61・62 回)。
 */
function createImprovementSearch(
  scoreTrial: TrialScorer,
  parameters: PlayingPolicyParameters,
  policySeed: number,
  hint?: SearchHint,
  filterActions: (
    context: EffectContext,
    actions: readonly PlayerAction[]
  ) => readonly PlayerAction[] = (_, actions) => actions,
  chooseLastAction?: (context: EffectContext) => PlayerAction | undefined
) {
  return createSearchPolicy({
    chooseBeforeEndingTurn: (context) =>
      chooseDrawBeforeEndingTurn(context) ?? chooseLastAction?.(context),
    chooseBeforeSearch: chooseActiveDraw,
    filterTurnActions: (context, actions) =>
      filterActions(
        context,
        deferSwitchBeforeDrawing(context, actions, policySeed)
      ),
    ...(hint === undefined ? {} : { hint }),
    prefersOptionalDeckSearch: true,
    prepareWinningAttack: (state) =>
      prepareWinningEnergyAttack(state, policySeed),
    samplesPerCandidate: requireParameter(parameters, "samplesPerCandidate"),
    scoreTrial,
    searchesEffectChoices: true,
    seed: policySeed,
    tieBreak: "prizeDifference",
  });
}

/** 理想の盤面を使う設定の、デッキごとの入力から、足りないものを読む道具を作る。 */
function createGuideOfPreparation(preparation: PlayingPolicyPreparation) {
  const { deckCards, idealBoard } = preparation;
  if (deckCards === undefined || idealBoard === undefined) {
    throw new Error("理想の盤面を使う設定に、デッキの 60 枚か理想の盤面がない");
  }
  return createIdealBoardGuide(idealBoard, deckCards);
}

function requireParameter(
  parameters: PlayingPolicyParameters,
  name: keyof PlayingPolicyParameters
): number {
  const value = parameters[name];
  if (value === undefined) {
    throw new Error(`設定の数 ${name} が無い`);
  }
  return value;
}

/** 試しの点数で 1 手ずつ選ぶ探索(候補 2、2b、4)を作る。 */
function createOneStepSearch(
  scoreTrial: TrialScorer,
  samplesPerCandidate: number,
  tieBreak: TrialScoreTieBreak,
  policySeed: number
) {
  return createSearchPolicy({
    samplesPerCandidate,
    scoreTrial,
    searchesEffectChoices: true,
    seed: policySeed,
    tieBreak,
  });
}

function createPlayoutSetting(
  candidate: string,
  samplesPerCandidate: number,
  tieBreak: TrialScoreTieBreak,
  scoreTrial: TrialScorer = playoutTrialScorer
): PlayingPolicySetting {
  return {
    candidate,
    createPolicy: (_, parameters, policySeed) =>
      createOneStepSearch(
        scoreTrial,
        requireParameter(parameters, "samplesPerCandidate"),
        tieBreak,
        policySeed
      ),
    parameters: { samplesPerCandidate },
  };
}

function createTurnSequenceSetting(
  maxEvaluatedSequences: number
): PlayingPolicySetting {
  return {
    candidate: "3",
    createPolicy: (_, parameters, policySeed) =>
      createTurnSequenceSearchPolicy(
        createOneStepSearch(
          playoutTrialScorer,
          requireParameter(parameters, "samplesPerCandidate"),
          "prizeDifference",
          policySeed
        ),
        {
          maxEvaluatedSequences: requireParameter(
            parameters,
            "maxEvaluatedSequences"
          ),
          samplesPerSequence: requireParameter(
            parameters,
            "samplesPerSequence"
          ),
          scoreTrial: playoutTrialScorer,
          seed: derivePolicySeed(policySeed),
          tieBreak: "prizeDifference",
        }
      ),
    parameters: {
      maxEvaluatedSequences,
      samplesPerCandidate: TURN_SEQUENCE_BASE_SAMPLES_PER_CANDIDATE,
      samplesPerSequence: TURN_SEQUENCE_SAMPLES_PER_SEQUENCE,
    },
  };
}

function createLearnedEvaluationSetting(
  trainingGamesPerDeck: number
): PlayingPolicySetting {
  return {
    candidate: "4",
    createPolicy: (preparation, parameters, policySeed) => {
      const { learnedModel } = preparation;
      if (learnedModel === undefined) {
        throw new Error("学習した場の評価の設定に、学習の結果が渡されていない");
      }
      return createOneStepSearch(
        createLearnedEvaluationTrialScorer(
          learnedModel,
          preparation.deckCardNames,
          createPlayoutActionPolicy
        ),
        requireParameter(parameters, "samplesPerCandidate"),
        "none",
        policySeed
      );
    },
    parameters: {
      samplesPerCandidate: LEARNED_EVALUATION_SAMPLES_PER_CANDIDATE,
      trainingGamesPerDeck,
    },
  };
}

/**
 * 理想の盤面を使う設定。探索の作りは prize-progress-search と同じで、試し回しの手順だけを、理想の盤面に近づく手を選ぶ手順
 * (ideal-board-playout.ts)に替える。samplesPerCandidate は、候補の手 1 つを何回試すか。
 */
function createIdealBoardSearchSetting(
  samplesPerCandidate: number,
  hintMargin?: number
): PlayingPolicySetting {
  return {
    candidate: "77",
    createPolicy: (preparation, parameters, policySeed) => {
      const guide = createGuideOfPreparation(preparation);
      const createPlayoutPolicy = (seed: number) =>
        createIdealBoardPlayout(guide, seed);
      const { hintMargin: margin } = parameters;
      const idealBoardHint = createIdealBoardHint(guide);
      const base = createImprovementSearch(
        blendWithLearnedEvaluation(
          preparation,
          createPrizeProgressTrialScorer(createPlayoutPolicy),
          createPlayoutPolicy
        ),
        parameters,
        policySeed,
        margin === undefined ? undefined : { ...idealBoardHint, margin },
        margin === undefined
          ? undefined
          : (context, actions) =>
              filterTurnActionsTowardIdealBoard(guide, context, actions),
        margin === undefined ? undefined : idealBoardHint.chooseBeforeEndingTurn
      );
      return {
        ...base,
        playTurn(context) {
          base.playTurn(context);
          if (listUsableAttacksOfActive(context).length > 0) {
            return;
          }
          // 探索がワザを使えないまま番を終えようとしたら、理想の盤面に足りない攻撃役へのエネルギーを 1 回だけ足して選び直す
          const energy = chooseEnergyAttachmentTowardIdealBoard(guide, {
            choices: firstCandidateChoices,
            state: context.state,
          });
          if (energy !== undefined) {
            base.performTurnAction(context, energy);
            base.playTurn(context);
          }
        },
      };
    },
    parameters: {
      ...(hintMargin === undefined ? {} : { hintMargin }),
      samplesPerCandidate,
      trainingGamesPerDeck: 500,
    },
  };
}

/** 手がかりを使う設定の、点数の差の幅。値を変えて比べた計測は無い(最初に置いた値)。 */
const IDEAL_BOARD_HINT_MARGIN = 0.05;

export const PLAYING_POLICY_SETTINGS: Readonly<
  Record<PlayingPolicySettingName, PlayingPolicySetting>
> = {
  "first-action": {
    candidate: "1",
    createPolicy: () => createFirstActionPolicy(),
    parameters: {},
  },
  "ideal-board-hinted-search-16": createIdealBoardSearchSetting(
    16,
    IDEAL_BOARD_HINT_MARGIN
  ),
  "ideal-board-search-16": createIdealBoardSearchSetting(16),
  "learned-evaluation-500": createLearnedEvaluationSetting(500),
  "learned-evaluation-2000": createLearnedEvaluationSetting(2000),
  "playout-prize-tie-break-8": createPlayoutSetting("2b", 8, "prizeDifference"),
  "playout-prize-tie-break-32": createPlayoutSetting(
    "2b",
    32,
    "prizeDifference"
  ),
  "playout-win-rate-8": createPlayoutSetting("2", 8, "none"),
  "playout-win-rate-32": createPlayoutSetting("2", 32, "none"),
  "prize-progress-search": {
    candidate: "77",
    createPolicy: (preparation, parameters, policySeed) => {
      const scoreWithModel = blendWithLearnedEvaluation(
        preparation,
        scorePrizeProgress,
        createPrizeProgressPlayout
      );
      const base = createImprovementSearch(
        scoreWithModel,
        parameters,
        policySeed
      );
      const trialRandom = createSeededRandom(derivePolicySeed(policySeed));
      return {
        ...base,
        playTurn(context) {
          base.playTurn(context);
          if (listUsableAttacksOfActive(context).length > 0) {
            return;
          }
          const energy = chooseEnergyForAttack(
            { choices: firstCandidateChoices, state: context.state },
            trialRandom.nextSeed()
          );
          if (energy !== undefined) {
            base.performTurnAction(context, energy);
            base.playTurn(context);
          }
        },
      };
    },
    parameters: { samplesPerCandidate: 64, trainingGamesPerDeck: 500 },
  },
  "random-action": {
    candidate: "1",
    createPolicy: (_, __, policySeed) => createRandomActionPolicy(policySeed),
    parameters: {},
  },
  "turn-sequence-32": createTurnSequenceSetting(32),
  "turn-sequence-128": createTurnSequenceSetting(128),
};

/** 設定の名前の一覧(計測の表の並び)。 */
export const PLAYING_POLICY_SETTING_NAMES: readonly PlayingPolicySettingName[] =
  [
    "first-action",
    "random-action",
    "playout-win-rate-8",
    "playout-win-rate-32",
    "playout-prize-tie-break-8",
    "playout-prize-tie-break-32",
    "turn-sequence-32",
    "turn-sequence-128",
    "learned-evaluation-500",
    "learned-evaluation-2000",
    "prize-progress-search",
    "ideal-board-search-16",
    "ideal-board-hinted-search-16",
  ];
const prizeProgressLearningGenerator = createPlayoutSetting(
  "77",
  32,
  "prizeDifference",
  playToDecision
);

/** 理想の盤面を使う設定の、盤面を学習する対戦の手順。試し回しを 1 通りずつ、候補ごとに 32 回試す。 */
const idealBoardLearningGenerator: PlayingPolicySetting = {
  candidate: "77",
  createPolicy: (preparation, parameters, policySeed) => {
    const guide = createGuideOfPreparation(preparation);
    return createOneStepSearch(
      createPlayoutTrialScorer((seed) => createIdealBoardPlayout(guide, seed)),
      requireParameter(parameters, "samplesPerCandidate"),
      "prizeDifference",
      policySeed
    );
  },
  parameters: { samplesPerCandidate: 32 },
};

/** 盤面を学習する対戦の手順。比較元の設定は Issue 70 の計測時と同じ手順を使う。 */
export function selectLearningSampleGenerator(
  settingName: PlayingPolicySettingName
): PlayingPolicySetting {
  switch (settingName) {
    case "ideal-board-hinted-search-16":
    case "ideal-board-search-16":
      return idealBoardLearningGenerator;
    case "prize-progress-search":
      return prizeProgressLearningGenerator;
    default:
      return PLAYING_POLICY_SETTINGS["playout-prize-tie-break-8"];
  }
}

export function isPlayingPolicySettingName(
  name: string
): name is PlayingPolicySettingName {
  return (PLAYING_POLICY_SETTING_NAMES as readonly string[]).includes(name);
}
