/**
 * 並べて回す 1 プロセスの入口。引数の JSON(MeasurementWorkerJob と担当の試行の番号)を読み、計測の単位を回し、数えた結果を
 * JSON で標準出力に 1 回だけ書く。ほかの出力は標準エラーに書く。measurement-process-pool.ts の runMeasurementWorkers が起こす。
 */

import { readFileSync } from "node:fs";
import {
  createEmptyCardSwapMeasurementTally,
  createEmptyDeckMeasurementTally,
  type MeasuredDeck,
  type MeasuredGame,
  runCardSwapMeasurementUnit,
  runDeckMeasurementUnit,
  runMeasurementUntilCutoffs,
} from "../src/battle-style-solo-play-measurement.ts";
import {
  createJevPlayingPolicy,
  type JevChoiceRequest,
} from "../src/jev-playing-policy.ts";
import {
  collectLearningSamplesOfTrial,
  type LabeledFeatureSample,
  type LearnedWinRateModel,
} from "../src/learned-win-rate-evaluation.ts";
import {
  PLAYING_POLICY_SETTINGS,
  type PlayingPolicySettingName,
  selectLearningSampleGenerator,
} from "../src/playing-policy-candidates.ts";
import { deriveTrialSeed } from "../src/random.ts";
import { createPolicyRecordingTurnStart } from "../src/turn-start-recording.ts";
import { createPolicyRecordingUnusedActions } from "../src/unused-action-recording.ts";
import { createJevChoiceRequester } from "./jev-choice-request.ts";
import {
  buildMeasuredDeckCards,
  buildPlayingPolicyPreparation,
  CARD_SWAP_SUBJECT,
  type LearningDeck,
  type MeasurementWorkerJob,
  type MeasurementWorkerReport,
  measureNowEpochMilliseconds,
  type TrialIndexAssignment,
} from "./measurement-jobs.ts";

function readLearnedModel(path: string | undefined) {
  return path === undefined
    ? undefined
    : (JSON.parse(readFileSync(path, "utf8")) as LearnedWinRateModel);
}

/**
 * 設定の名前とデッキと学習の結果から、計測で回すデッキの材料を作る。recordsHistory が真なら、番の最初の手札と場、番を終えた
 * 時点で残っていた行動を履歴に書く(手の選び方は変わらない)。
 */
function buildMeasuredDeck(
  settingName: PlayingPolicySettingName,
  deck: LearningDeck,
  learnedModelPath: string | undefined,
  recordsHistory = false
): MeasuredDeck {
  const setting = PLAYING_POLICY_SETTINGS[settingName];
  const cards = buildMeasuredDeckCards(deck);
  const preparation = buildPlayingPolicyPreparation(
    deck,
    cards,
    readLearnedModel(learnedModelPath)
  );
  return {
    cards,
    createPolicy: (policySeed) => {
      const policy = setting.createPolicy(
        preparation,
        setting.parameters,
        policySeed
      );
      return recordsHistory
        ? createPolicyRecordingTurnStart(
            createPolicyRecordingUnusedActions(policy)
          )
        : policy;
    },
  };
}

type JobOf<Kind extends MeasurementWorkerJob["kind"]> = Extract<
  MeasurementWorkerJob,
  { kind: Kind }
> &
  TrialIndexAssignment;

function measureDeck(job: JobOf<"measureDeck">): MeasurementWorkerReport {
  const collectsGames = job.collectGameHistories === true;
  const deck = buildMeasuredDeck(
    job.settingName,
    { deckCode: job.deckCode },
    job.learnedModelPath,
    collectsGames
  );
  const games: MeasuredGame[] = [];
  return {
    ...(collectsGames ? { games } : {}),
    kind: "measureDeck",
    outcome: runMeasurementUntilCutoffs({
      createEmptyTally: createEmptyDeckMeasurementTally,
      cutoffsEpochMilliseconds: job.cutoffsEpochMilliseconds,
      firstTrialIndex: job.firstTrialIndex,
      maxUnits: job.maxUnits ?? Number.POSITIVE_INFINITY,
      measureNowEpochMilliseconds,
      runUnit: (trialIndex, tally) =>
        runDeckMeasurementUnit(
          {
            baseSeeds: job.baseSeeds,
            collectPokemonActions: job.collectPokemonActions === true,
            deck,
            measureNowEpochMilliseconds,
            ...(collectsGames
              ? { observeGame: (game: MeasuredGame) => games.push(game) }
              : {}),
          },
          trialIndex,
          tally
        ),
      trialIndexStride: job.trialIndexStride,
    }),
  };
}

function measureCardSwap(
  job: JobOf<"measureCardSwap">
): MeasurementWorkerReport {
  const before = buildMeasuredDeck(
    job.settingName,
    { deckCode: CARD_SWAP_SUBJECT.deckCode },
    job.beforeLearnedModelPath
  );
  const after = buildMeasuredDeck(
    job.settingName,
    CARD_SWAP_SUBJECT,
    job.afterLearnedModelPath
  );
  return {
    kind: "measureCardSwap",
    outcome: runMeasurementUntilCutoffs({
      createEmptyTally: createEmptyCardSwapMeasurementTally,
      cutoffsEpochMilliseconds: job.cutoffsEpochMilliseconds,
      firstTrialIndex: job.firstTrialIndex,
      maxUnits: job.maxUnits ?? Number.POSITIVE_INFINITY,
      measureNowEpochMilliseconds,
      runUnit: (trialIndex, tally) =>
        runCardSwapMeasurementUnit(
          {
            after,
            baseSeeds: job.baseSeeds,
            before,
            measureNowEpochMilliseconds,
          },
          trialIndex,
          tally
        ),
      trialIndexStride: job.trialIndexStride,
    }),
  };
}

/** 学習の対戦の回数の半分を先攻、半分を後攻で回し、担当の試行の記録を集める。 */
function collectLearningSamples(
  job: JobOf<"collectLearningSamples">
): MeasurementWorkerReport {
  const cards = buildMeasuredDeckCards(job.deck);
  const preparation = buildPlayingPolicyPreparation(job.deck, cards);
  const { deckCardNames } = preparation;
  const generator = selectLearningSampleGenerator(job.settingName);
  const samples: LabeledFeatureSample[] = [];
  const gamesPerTurnOrder = Math.floor(job.trainingGames / 2);
  // 親はプロセスの順で記録をつなぐ。連続した試行を配ると、勾配を足す順番がプロセス数によらない。
  const firstIndex = Math.floor(
    (gamesPerTurnOrder * job.firstTrialIndex) / job.trialIndexStride
  );
  const endIndex = Math.floor(
    (gamesPerTurnOrder * (job.firstTrialIndex + 1)) / job.trialIndexStride
  );
  for (let trialIndex = firstIndex; trialIndex < endIndex; trialIndex += 1) {
    for (const [baseSeed, wentFirst] of [
      [job.baseSeeds.firstPlayer, true],
      [job.baseSeeds.secondPlayer, false],
    ] as const) {
      samples.push(
        ...collectLearningSamplesOfTrial({
          cards,
          createGeneratorPolicy: (policySeed) =>
            generator.createPolicy(
              preparation,
              generator.parameters,
              policySeed
            ),
          deckCardNames,
          trialSeed: deriveTrialSeed(baseSeed, trialIndex),
          wentFirst,
        })
      );
    }
  }
  return { kind: "collectLearningSamples", samples };
}

/** 候補 5(Jev)の 1 デッキの計測。担当の試行の Jev への問い合わせの回数とトークン数も返す。 */
function measureJevDeck(job: JobOf<"measureJevDeck">): MeasurementWorkerReport {
  const apiKey = process.env.TYPESAFE_API_KEY;
  if (
    apiKey === undefined ||
    apiKey === "" ||
    apiKey.startsWith("encrypted:")
  ) {
    throw new Error(
      "TYPESAFE_API_KEY が無い。dotenvx run を通して起動していない"
    );
  }
  const requester = createJevChoiceRequester(apiKey);
  const usage = {
    firstInputTokens: 0,
    inputTokens: 0,
    maxInputTokens: 0,
    requests: 0,
  };
  const requestJevChoice = (request: JevChoiceRequest) => {
    const response = requester.requestJevChoice(request);
    const tokens = response.usage.input_tokens;
    usage.firstInputTokens ||= tokens;
    usage.inputTokens += tokens;
    usage.maxInputTokens = Math.max(usage.maxInputTokens, tokens);
    usage.requests += 1;
    return response;
  };
  const cards = buildMeasuredDeckCards({ deckCode: job.deckCode });
  try {
    const outcome = runMeasurementUntilCutoffs({
      createEmptyTally: createEmptyDeckMeasurementTally,
      cutoffsEpochMilliseconds: [Number.MAX_SAFE_INTEGER],
      firstTrialIndex: job.firstTrialIndex,
      maxUnits: job.maxUnits,
      measureNowEpochMilliseconds,
      runUnit: (trialIndex, tally) =>
        runDeckMeasurementUnit(
          {
            baseSeeds: job.baseSeeds,
            deck: {
              cards,
              createPolicy: () =>
                createJevPlayingPolicy({ cards, requestJevChoice }),
            },
            measureNowEpochMilliseconds,
          },
          trialIndex,
          tally
        ),
      trialIndexStride: job.trialIndexStride,
    });
    return { kind: "measureJevDeck", outcome, usage };
  } finally {
    requester.dispose();
  }
}

function runJob(
  job: MeasurementWorkerJob & TrialIndexAssignment
): MeasurementWorkerReport {
  switch (job.kind) {
    case "measureDeck":
      return measureDeck(job);
    case "measureCardSwap":
      return measureCardSwap(job);
    case "measureJevDeck":
      return measureJevDeck(job);
    default:
      return collectLearningSamples(job);
  }
}

const [, , argument] = process.argv;
if (argument === undefined) {
  throw new Error("仕事の JSON を引数に渡す");
}
console.log(
  JSON.stringify(
    runJob(JSON.parse(argument) as MeasurementWorkerJob & TrialIndexAssignment)
  )
);
