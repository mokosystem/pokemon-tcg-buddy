import { describe, expect, test } from "bun:test";
import { formatGameHistoryLines } from "./game-history-lines.ts";

const EVENTS = [
  "[0] ヒトカゲ をバトル場に出す",
  "[相手 1] 相手の攻撃 0",
  "[1] 番の最初に引く: 基本炎エネルギー",
  "[1] エネルギー 基本炎エネルギー を ヒトカゲ につける(手札から)",
  "[1] サポート シアノ を使う",
  "[1] 山札から手札に加える: ファイアローex",
  "[1] 山札から手札に加える: ラティアスex",
  "[2] 山札から手札に加える: ヒトカゲ",
] as const;

describe("履歴の行の整形", () => {
  test("番が変わるたびに、空行にはさんだ見出しを出し、履歴の 1 行を箇条書きの 1 行にする", () => {
    expect(
      formatGameHistoryLines(EVENTS.slice(0, 4), { turnHeadingPrefix: "## " })
    ).toEqual([
      "",
      "## 対戦の準備",
      "",
      "- ヒトカゲ をバトル場に出す",
      "",
      "## 相手の 1 回目の番",
      "",
      "- 相手の攻撃 0",
      "",
      "## 自分の 1 回目の番",
      "",
      "- 番の最初に引く: 基本炎エネルギー",
      "- エネルギー 基本炎エネルギー を ヒトカゲ につける(手札から)",
    ]);
  });

  test("注記のある行の直下に理由の行を出し、選んだ手の文がある注記では、理由の行の上に選んだ手の行を出す", () => {
    const lines = formatGameHistoryLines(EVENTS.slice(0, 4), {
      chosenMoveNotesByEventIndex: new Map([
        [0, { reason: "準備の理由" }],
        [
          3,
          {
            chosenOptionLabel:
              "基本炎エネルギー を バトル場 の ヒトカゲ につける",
            reason: "エネルギーの理由",
          },
        ],
      ]),
      turnHeadingPrefix: "## ",
    });
    expect(lines.slice(3, 5)).toEqual([
      "- ヒトカゲ をバトル場に出す",
      "  - 理由: 準備の理由",
    ]);
    expect(lines.slice(-3)).toEqual([
      "- エネルギー 基本炎エネルギー を ヒトカゲ につける(手札から)",
      "  - 選んだ手: 基本炎エネルギー を バトル場 の ヒトカゲ につける",
      "  - 理由: エネルギーの理由",
    ]);
  });

  test("同じ頭の行が同じ番に続いたら 1 行にまとめ、番が変わったらまとめない", () => {
    expect(
      formatGameHistoryLines(EVENTS.slice(4), { turnHeadingPrefix: "#### " })
    ).toEqual([
      "",
      "#### 自分の 1 回目の番",
      "",
      "- サポート シアノ を使う",
      "- 山札から手札に加える: ファイアローex、ラティアスex",
      "",
      "#### 自分の 2 回目の番",
      "",
      "- 山札から手札に加える: ヒトカゲ",
    ]);
  });

  test("注記の行をはさんだ同じ頭の行は、まとめない", () => {
    expect(
      formatGameHistoryLines(EVENTS.slice(5, 7), {
        chosenMoveNotesByEventIndex: new Map([[0, { reason: "加えた理由" }]]),
        turnHeadingPrefix: "## ",
      }).slice(3)
    ).toEqual([
      "- 山札から手札に加える: ファイアローex",
      "  - 理由: 加えた理由",
      "- 山札から手札に加える: ラティアスex",
    ]);
  });

  test("書き始める添字より前の行は出さず、最初の見出しは書き始める行の番のものにし、注記は元の添字で引く", () => {
    expect(
      formatGameHistoryLines(EVENTS, {
        chosenMoveNotesByEventIndex: new Map([
          [2, { reason: "書かない行の理由" }],
          [4, { reason: "サポートの理由" }],
        ]),
        firstEventIndex: 3,
        turnHeadingPrefix: "### ",
      }).slice(0, 6)
    ).toEqual([
      "",
      "### 自分の 1 回目の番",
      "",
      "- エネルギー 基本炎エネルギー を ヒトカゲ につける(手札から)",
      "- サポート シアノ を使う",
      "  - 理由: サポートの理由",
    ]);
  });
});
