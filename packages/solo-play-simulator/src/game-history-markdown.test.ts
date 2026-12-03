/**
 * 計測で回した対戦の履歴を、開発責任者が読む Markdown にする処理(scripts/game-history-markdown.ts)を確かめる。
 */

import { describe, expect, test } from "bun:test";
import { formatGameHistoriesMarkdown } from "../scripts/game-history-markdown.ts";
import type { MeasuredGame } from "./battle-style-solo-play-measurement.ts";

function buildGame(
  trialIndex: number,
  wentFirst: boolean,
  outcome: "win" | "loss"
): MeasuredGame {
  return {
    result: {
      decidedTurn: {
        ordinal: 4,
        owner: outcome === "win" ? "self" : "opponent",
      },
      events: [
        "[0] ヒトカゲ をバトル場に出す",
        "[相手 1] 相手の攻撃 0",
        "[1] 番の最初に引く: 基本炎エネルギー",
        "[1] エネルギー 基本炎エネルギー を ヒトカゲ につける(手札から)",
        "[1] サポート シアノ を使う",
        "[1] 山札から手札に加える: ファイアローex",
        "[1] 山札から手札に加える: ラティアスex",
        "[2] 山札から手札に加える: ヒトカゲ",
      ],
      opponentTakenPrizeCount: outcome === "win" ? 2 : 6,
      outcome,
      reason: outcome === "win" ? "ownPrizesTaken" : "opponentPrizesTaken",
      takenPrizeCount: outcome === "win" ? 6 : 3,
    },
    trialIndex,
    wentFirst,
  };
}

describe("対戦の履歴の Markdown", () => {
  const markdown = formatGameHistoriesMarkdown({
    conditionLines: ["- 設定: 試験用"],
    games: [
      buildGame(16, false, "win"),
      buildGame(5, false, "loss"),
      buildGame(3, true, "win"),
      buildGame(2, true, "loss"),
      buildGame(0, true, "win"),
    ],
    title: "対戦の履歴",
  });

  test("負けた対戦はすべて、勝った対戦は試行の番号が 16 で割り切れるものだけを、先攻、後攻の順に書く", () => {
    expect(
      markdown.split("\n").filter((line) => line.startsWith("### "))
    ).toEqual([
      "### 先攻 / 試行 2 / 負け(相手がサイドを取り切った)",
      "### 後攻 / 試行 5 / 負け(相手がサイドを取り切った)",
      "### 先攻 / 試行 0 / 勝ち",
      "### 後攻 / 試行 16 / 勝ち",
    ]);
  });

  test("履歴の行を、対戦の準備、相手の番、自分の番の見出しに分けて箇条書きにする", () => {
    expect(markdown).toContain(
      [
        "#### 対戦の準備",
        "",
        "- ヒトカゲ をバトル場に出す",
        "",
        "#### 相手の 1 回目の番",
        "",
        "- 相手の攻撃 0",
        "",
        "#### 自分の 1 回目の番",
        "",
        "- 番の最初に引く: 基本炎エネルギー",
        "- エネルギー 基本炎エネルギー を ヒトカゲ につける(手札から)",
      ].join("\n")
    );
  });

  test("山札から手札に加えた行が同じ番に続いたら 1 行にまとめ、番が変わったらまとめない", () => {
    expect(markdown).toContain(
      [
        "- サポート シアノ を使う",
        "- 山札から手札に加える: ファイアローex、ラティアスex",
        "",
        "#### 自分の 2 回目の番",
        "",
        "- 山札から手札に加える: ヒトカゲ",
      ].join("\n")
    );
  });
});
