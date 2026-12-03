import { describe, expect, test } from "bun:test";
import { cardRecordTable } from "./card-record-table.ts";
import { buildState } from "./card-test-support.ts";
import { buildDeck } from "./engine.ts";
import {
  extractWinRateFeatures,
  LEARNING_OPTIONS,
  listDeckCardNames,
  trainLearnedWinRateModel,
} from "./learned-win-rate-evaluation.ts";
import {
  PLAYING_POLICY_SETTING_NAMES,
  PLAYING_POLICY_SETTINGS,
  type PlayingPolicyParameters,
  selectLearningSampleGenerator,
} from "./playing-policy-candidates.ts";
import { RECORDED_DECKS, type RecordedDeck } from "./recorded-decks.ts";
import { findRecordedIdealBoard } from "./recorded-ideal-boards.ts";
import { runBattleStyleSoloPlayTrial } from "./simulate.ts";

/**
 * 判断基準ごとに 1 回ずつ回すデッキ。記録済みのデッキすべてにしているのは、デッキごとに違う部品(足す先を選ぶ効果、
 * トラッシュするエネルギーを選ぶワザなど)を、どの判断基準も勝敗まで進められることを確かめるため。
 */
function prepareTrialDeck({ deckCode, decklist, name }: RecordedDeck) {
  const cards = buildDeck(cardRecordTable, decklist);
  const deckCardNames = listDeckCardNames(cards);
  const [firstCard] = cards;
  if (firstCard === undefined) {
    throw new Error(`${name} のデッキが空`);
  }
  // 候補 4 には、重みがすべて 0 の学習結果を準備として渡す
  const zeroModel = trainLearnedWinRateModel(
    extractWinRateFeatures(buildState({ active: firstCard }), deckCardNames)
      .names,
    [],
    LEARNING_OPTIONS
  );
  return {
    cards,
    deckCardNames,
    idealBoard: findRecordedIdealBoard(deckCode),
    label: name,
    zeroModel,
  };
}

/**
 * 探索で 1 対戦を勝敗まで進めるテストの制限時間(ミリ秒)。Pull Request の検査の機械では、理想の盤面を使う設定と
 * メガリザードンYex デッキの組が 35 秒かかり、30 秒の制限時間を超えた(Issue 85 の決定事項「#84 のブランチの検査」)。
 */
const GAME_TIMEOUT_MS = 120_000;

/** 設定の数を 1〜2 に下げる(テストの時間を短くするため)。 */
function reduceParameters(
  parameters: PlayingPolicyParameters
): PlayingPolicyParameters {
  return Object.fromEntries(
    Object.keys(parameters).map((name) => [
      name,
      name === "maxEvaluatedSequences" ? 2 : 1,
    ])
  );
}

describe("計測する設定の一覧", () => {
  test("盤面を学習するための対戦では、改善用の設定と比較元の設定がそれぞれ指定した手順を使う", () => {
    expect(
      selectLearningSampleGenerator("prize-progress-search")
    ).toMatchObject({
      candidate: "77",
      parameters: { samplesPerCandidate: 32 },
    });
    expect(
      selectLearningSampleGenerator("ideal-board-hinted-search-16")
    ).toMatchObject({
      candidate: "77",
      parameters: { samplesPerCandidate: 32 },
    });
    expect(selectLearningSampleGenerator("learned-evaluation-500")).toBe(
      PLAYING_POLICY_SETTINGS["playout-prize-tie-break-8"]
    );
    expect(selectLearningSampleGenerator("learned-evaluation-2000")).toBe(
      PLAYING_POLICY_SETTINGS["playout-prize-tie-break-8"]
    );
  });

  test("Issue 70 の候補と Issue 77 の改善用の設定を列挙する", () => {
    const counts = new Map<string, number>();
    for (const name of PLAYING_POLICY_SETTING_NAMES) {
      const { candidate } = PLAYING_POLICY_SETTINGS[name];
      counts.set(candidate, (counts.get(candidate) ?? 0) + 1);
    }
    expect(Object.fromEntries(counts)).toEqual({
      "1": 2,
      "2": 2,
      "2b": 2,
      "3": 2,
      "4": 2,
      "77": 3,
    });
  });

  for (const {
    cards,
    deckCardNames,
    idealBoard,
    label,
    zeroModel,
  } of RECORDED_DECKS.map(prepareTrialDeck)) {
    for (const name of PLAYING_POLICY_SETTING_NAMES) {
      // 理想の盤面を使う設定は、理想の盤面を書いたデッキだけで回す(理想の盤面はデッキの 60 枚と並ぶ入力で、無ければ回せない)
      if (name.startsWith("ideal-board-") && idealBoard === undefined) {
        continue;
      }
      test(
        `${name}: 数を下げた判断基準で、${label} の対戦を先攻で 1 回、勝敗まで進められる`,
        () => {
          const setting = PLAYING_POLICY_SETTINGS[name];
          const preparation = {
            deckCardNames,
            deckCards: cards,
            ...(idealBoard === undefined ? {} : { idealBoard }),
            learnedModel: zeroModel,
          };
          const result = runBattleStyleSoloPlayTrial({
            cards,
            createPolicy: (policySeed) =>
              setting.createPolicy(
                preparation,
                reduceParameters(setting.parameters),
                policySeed
              ),
            trialSeed: 20_261_112,
            wentFirst: true,
          });
          expect(result.decidedTurn.ordinal).toBeGreaterThanOrEqual(1);
        },
        GAME_TIMEOUT_MS
      );
    }
  }

  test("理想の盤面を使う設定は、理想の盤面を渡さないと判断基準を作れない", () => {
    const [deck] = RECORDED_DECKS.map(prepareTrialDeck);
    if (deck === undefined) {
      throw new Error("記録済みのデッキが無い");
    }
    const setting = PLAYING_POLICY_SETTINGS["ideal-board-hinted-search-16"];
    expect(() =>
      setting.createPolicy(
        { deckCardNames: deck.deckCardNames, learnedModel: deck.zeroModel },
        setting.parameters,
        1
      )
    ).toThrow("理想の盤面");
  });
});
