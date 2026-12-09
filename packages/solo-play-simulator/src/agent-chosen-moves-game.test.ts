/**
 * 手を選ぶエージェントが対戦を 1 手ずつ進めるコマンドの共有部分(scripts/agent-chosen-moves-game.ts)を、記録済みのデッキと
 * 改善用の種の対戦で確かめる。
 */

import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendChosenMoveToFile,
  buildChosenMovesGame,
  formatAgentChosenMovesGameHistoryMarkdown,
  formatDeckAndIdealBoardMarkdown,
  formatReturnedMarkdown,
  InvalidCommandArguments,
  readChosenMoveOptions,
  readChosenMovesFile,
  readGameIdentityOptions,
  readOrCreateChosenMovesFile,
} from "../scripts/agent-chosen-moves-game.ts";
import { buildMeasuredDeckCards } from "../scripts/measurement-jobs.ts";
import { MEASUREMENT_BASE_SEEDS } from "../scripts/measurement-process-pool.ts";
import { createFirstActionPolicy } from "./action-list-playing-policies.ts";
import {
  type ChosenMove,
  ChosenMovesFileError,
  type ChosenMovesGameIdentity,
  TurnOrder,
} from "./chosen-moves-file.ts";
import {
  appendChosenMove,
  type ChosenMovesReplayOutcome,
  type PendingChoice,
  replayChosenMoves,
} from "./chosen-moves-replay.ts";
import { deriveTrialSeed } from "./random.ts";
import { runBattleStyleSoloPlayTrial } from "./simulate.ts";
import { PRIZE_COUNT } from "./state.ts";

/** メガリザードンYex デッキ(記録済みのデッキ)。 */
const DECK_CODE = "DxKGxx-6pqCKy-xxJ8Yc";
/** 手を足すたびに対戦を最初からなぞり直すので、勝敗まで進めるテストには長めの制限時間を渡す。 */
const WHOLE_GAME_TIMEOUT_MS = 60_000;

const DECIDED_RESULT_LINES_PATTERN =
  /\n- 勝敗: (勝ち|負け)\n- 勝敗が決まった理由: /;
const DECIDED_TURN_LINE_PATTERN =
  /\n- 勝敗が決まった番: (自分|相手)の \d+ 回目の番\n/;
const INTERMEDIATE_BOARD_LINE_PATTERN = /\n1\. .+ が \d+ 匹/;
const ENERGY_CONDITION_LINE_PATTERN =
  /\n- .+ が、ワザ .+ を使えるエネルギーを持つ/;

function identityOf(
  turnOrder: ChosenMovesGameIdentity["turnOrder"],
  trialIndex: number
): ChosenMovesGameIdentity {
  return { deckCode: DECK_CODE, trialIndex, turnOrder };
}

/** 選べる手の先頭から、選べる数を使い切りながら、下限の数だけ選ぶ(下限が 0 で上限が 1 以上なら 1 つ選ぶ)。 */
function chooseFromFirstOptions(pendingChoice: PendingChoice): ChosenMove {
  const count = Math.max(
    pendingChoice.minCount,
    Math.min(1, pendingChoice.maxCount)
  );
  const chosenNumbers = pendingChoice.options
    .flatMap(({ choosableCount }, index) =>
      Array.from({ length: choosableCount }, () => index + 1)
    )
    .slice(0, count);
  return { chosenNumbers, reason: `${pendingChoice.purpose} の先頭を選ぶ` };
}

interface PlayedGame {
  readonly moves: readonly ChosenMove[];
  readonly outcome: ChosenMovesReplayOutcome;
  readonly pendingChoices: readonly PendingChoice[];
}

/** 先頭の手を選び続けて、勝敗が決まるか、maxMoveCount 個の手を足すまで進める。 */
function playChoosingFirstOptions(
  identity: ChosenMovesGameIdentity,
  maxMoveCount = Number.POSITIVE_INFINITY
): PlayedGame {
  const game = buildChosenMovesGame(identity);
  const moves: ChosenMove[] = [];
  const pendingChoices: PendingChoice[] = [];
  let outcome = replayChosenMoves(game, moves);
  while (outcome.kind === "awaitingChoice" && moves.length < maxMoveCount) {
    pendingChoices.push(outcome.pendingChoice);
    const move = chooseFromFirstOptions(outcome.pendingChoice);
    const appended = appendChosenMove(game, moves, move);
    if (appended.kind === "rejected") {
      throw new Error(
        `${moves.length + 1} 手目を足せない: ${appended.problem}`
      );
    }
    moves.push(move);
    ({ outcome } = appended);
  }
  return { moves, outcome, pendingChoices };
}

function findSetupEvents(events: readonly string[]): string[] {
  return events.filter(
    (event) => event.includes("最初の手札") || event.includes("引き直す")
  );
}

describe("対戦の作り方", () => {
  test.each([
    [TurnOrder.First, 0],
    [TurnOrder.First, 3],
    [TurnOrder.Second, 0],
  ] as const)(
    "最初の手札と引き直しが、同じ種の計測の対戦と同じ(%s の試行 %d)",
    (turnOrder, trialIndex) => {
      const identity = identityOf(turnOrder, trialIndex);
      const wentFirst = turnOrder === TurnOrder.First;
      const measured = runBattleStyleSoloPlayTrial({
        cards: buildMeasuredDeckCards({ deckCode: DECK_CODE }),
        createPolicy: () => createFirstActionPolicy(),
        trialSeed: deriveTrialSeed(
          wentFirst
            ? MEASUREMENT_BASE_SEEDS.firstPlayer
            : MEASUREMENT_BASE_SEEDS.secondPlayer,
          trialIndex
        ),
        wentFirst,
      });
      const replayed = replayChosenMoves(buildChosenMovesGame(identity), []);
      const setupEvents = findSetupEvents(replayed.history.events);
      expect(setupEvents.length).toBeGreaterThanOrEqual(1);
      expect(setupEvents).toEqual(findSetupEvents(measured.events));
    }
  );

  test("記録済みのデッキに無いデッキコードは、引数の誤りにする", () => {
    expect(() =>
      buildChosenMovesGame({
        deckCode: "記録に無いデッキ",
        trialIndex: 0,
        turnOrder: TurnOrder.First,
      })
    ).toThrow(InvalidCommandArguments);
  });
});

describe("対戦を勝敗まで進める", () => {
  test.each([TurnOrder.First, TurnOrder.Second])(
    "先頭の手を選び続けると、%s の試行 0 が勝敗まで進む。勝敗が決まった並びには手を足せない",
    (turnOrder) => {
      const identity = identityOf(turnOrder, 0);
      const { moves, outcome, pendingChoices } =
        playChoosingFirstOptions(identity);
      expect(outcome.kind).toBe("decided");
      expect(pendingChoices.length).toBe(moves.length);
      const kinds: readonly PendingChoice["kind"][] = [
        "activeAtSetup",
        "attack",
        "benchAtSetup",
        "cards",
        "opponentFieldPosition",
        "optionalEffect",
        "pokemon",
        "pokemonToPromote",
        "turnAction",
      ];
      for (const pendingChoice of pendingChoices) {
        expect(kinds).toContain(pendingChoice.kind);
      }
      // 理由は、手 1 つにつき 1 つ、履歴の行の下に置かれる
      expect(outcome.history.chosenMoveNotesByEventIndex.size).toBe(
        moves.length
      );

      const movesBefore = [...moves];
      expect(
        appendChosenMove(buildChosenMovesGame(identity), moves, {
          chosenNumbers: [1],
          reason: "理由",
        })
      ).toEqual({
        kind: "rejected",
        problem: "勝敗が決まっているので、手を足せない",
      });
      expect(moves).toEqual(movesBefore);

      const markdown = formatReturnedMarkdown({
        identity,
        moveCount: moves.length,
        outcome,
        showsWholeHistory: false,
      });
      expect(markdown).toStartWith("# 勝敗が決まった(");
      expect(markdown).toContain("- 勝敗: ");
      expect(markdown).toContain("- 勝敗が決まった理由: ");
      expect(markdown).toContain(`- 選んだ手の数: ${moves.length}`);
    },
    WHOLE_GAME_TIMEOUT_MS
  );
});

describe("返す場面と履歴の文章", () => {
  const identity = identityOf(TurnOrder.First, 3);

  test("同じ対戦と同じ並びからは、同じ場面の文章になる", () => {
    const { moves } = playChoosingFirstOptions(identity, 8);
    const formatScene = () =>
      formatReturnedMarkdown({
        identity,
        moveCount: moves.length,
        outcome: replayChosenMoves(buildChosenMovesGame(identity), moves),
        showsWholeHistory: true,
      });
    expect(formatScene()).toStartWith(
      `# 次に選ぶ場面(先攻 / 試行 3 / ${moves.length + 1} 手目を選ぶ)`
    );
    expect(formatScene()).toBe(formatScene());
  });

  test("手を足した後の場面には、前の場面より後の履歴だけを載せる", () => {
    const { moves, outcome } = playChoosingFirstOptions(identity, 1);
    const sceneAfterMove = formatReturnedMarkdown({
      identity,
      moveCount: moves.length,
      outcome,
      showsWholeHistory: false,
    });
    expect(sceneAfterMove).toContain("## 履歴(前の場面より後)");
    expect(sceneAfterMove).not.toContain("最初の手札");
    expect(sceneAfterMove).toContain(`  - 理由: ${moves[0]?.reason}`);
    const wholeScene = formatReturnedMarkdown({
      identity,
      moveCount: moves.length,
      outcome,
      showsWholeHistory: true,
    });
    expect(wholeScene).toContain("## 履歴(対戦の最初から)");
    expect(wholeScene).toContain("最初の手札");
  });

  test("対戦の準備の間は、取ったサイドを 0 枚と書き、サイドをまだ置いていないことを書く", () => {
    const outcome = replayChosenMoves(buildChosenMovesGame(identity), []);
    if (outcome.kind !== "awaitingChoice") {
      throw new Error("最初の場面が無い");
    }
    expect(outcome.state.turn).toBe(0);
    expect(
      formatAgentChosenMovesGameHistoryMarkdown({
        identity,
        moveCount: 0,
        outcome,
      })
    ).toContain("- 取ったサイド: 自分 0 枚、相手 0 枚");
    expect(
      formatReturnedMarkdown({
        identity,
        moveCount: 0,
        outcome,
        showsWholeHistory: true,
      })
    ).toContain(
      `- サイドの残り: 自分 ${PRIZE_COUNT} 枚(対戦の準備の後に、山札の上から置く。`
    );
  });

  test("履歴の Markdown は、冒頭に対戦と勝敗を、手の行の下に選んだ手と理由を書き、同じ並びからは同じ内容になる", () => {
    const { moves, outcome } = playChoosingFirstOptions(identity, 12);
    const formatHistory = () =>
      formatAgentChosenMovesGameHistoryMarkdown({
        identity,
        moveCount: moves.length,
        outcome: replayChosenMoves(buildChosenMovesGame(identity), moves),
      });
    const markdown = formatHistory();
    expect(markdown.split("\n").slice(0, 8)).toEqual([
      "# 手を選ぶエージェントの対戦の履歴(先攻 / 試行 3)",
      "",
      `- デッキコード: ${DECK_CODE}`,
      "- 先攻・後攻: 先攻",
      "- 試行の番号: 3",
      "- 勝敗: まだ決まっていない(対戦の途中)",
      "- 取ったサイド: 自分 0 枚、相手 0 枚",
      `- 選んだ手の数: ${moves.length}`,
    ]);
    expect(markdown).toContain("\n## 対戦の準備\n");
    expect(markdown).toContain("\n## 自分の 1 回目の番\n");
    for (const move of moves) {
      expect(markdown).toContain(`  - 理由: ${move.reason}`);
    }
    // 場のポケモンを対象にする行動の行の下には、選んだ手、理由の順で行がある
    const lines = markdown.split("\n");
    const chosenOptionLineIndex = lines.findIndex((line) =>
      line.startsWith("  - 選んだ手: ")
    );
    expect(chosenOptionLineIndex).toBeGreaterThan(0);
    expect(lines[chosenOptionLineIndex - 1]).toStartWith("- ");
    expect(lines[chosenOptionLineIndex + 1]).toStartWith("  - 理由: ");
    expect(formatHistory()).toBe(markdown);
    expect(outcome.history.chosenMoveNotesByEventIndex.size).toBe(moves.length);
  });

  test(
    "勝敗が決まった対戦の履歴の Markdown は、勝敗と理由と番を書く",
    () => {
      const decidedIdentity = identityOf(TurnOrder.First, 0);
      const { moves, outcome } = playChoosingFirstOptions(decidedIdentity);
      const markdown = formatAgentChosenMovesGameHistoryMarkdown({
        identity: decidedIdentity,
        moveCount: moves.length,
        outcome,
      });
      expect(markdown).toMatch(DECIDED_RESULT_LINES_PATTERN);
      expect(markdown).toMatch(DECIDED_TURN_LINE_PATTERN);
    },
    WHOLE_GAME_TIMEOUT_MS
  );
});

describe("選んだ手の並びのファイル", () => {
  const directory = mkdtempSync(join(tmpdir(), "agent-chosen-moves-"));
  afterAll(() => {
    rmSync(directory, { force: true, recursive: true });
  });
  const identity = identityOf(TurnOrder.Second, 0);

  test("ファイルが無ければ、どの対戦かの 1 行目だけのファイルを、親のディレクトリごと作る", () => {
    const path = join(directory, "nested", "created.jsonl");
    expect(readOrCreateChosenMovesFile(path, identity)).toEqual([]);
    expect(readFileSync(path, "utf8")).toBe(
      `{"deckCode":"${DECK_CODE}","turnOrder":"second","trialIndex":0}\n`
    );
    expect(readChosenMovesFile(path)).toEqual({ identity, moves: [] });
  });

  test("ファイルの 1 行目と違う対戦で読むと、誤りにする", () => {
    const path = join(directory, "other-game.jsonl");
    readOrCreateChosenMovesFile(path, identity);
    expect(() =>
      readOrCreateChosenMovesFile(path, identityOf(TurnOrder.Second, 1))
    ).toThrow(ChosenMovesFileError);
  });

  test("足せない手ではファイルが変わらず、足せる手を足した後に読むと手が 1 つ増えている", () => {
    const path = join(directory, "appended.jsonl");
    const game = buildChosenMovesGame(identity);
    const moves = readOrCreateChosenMovesFile(path, identity);
    const first = replayChosenMoves(game, moves);
    if (first.kind !== "awaitingChoice") {
      throw new Error("最初の場面が無い");
    }
    const before = readFileSync(path, "utf8");
    const outOfList: ChosenMove = {
      chosenNumbers: [first.pendingChoice.options.length + 1],
      reason: "一覧に無い番号",
    };
    expect(appendChosenMove(game, moves, outOfList).kind).toBe("rejected");
    expect(readFileSync(path, "utf8")).toBe(before);

    const move = chooseFromFirstOptions(first.pendingChoice);
    expect(appendChosenMove(game, moves, move).kind).toBe("accepted");
    appendChosenMoveToFile(path, move);
    expect(readOrCreateChosenMovesFile(path, identity)).toEqual([move]);
  });

  test("無いファイルから履歴を書き出そうとすると、引数の誤りにする", () => {
    expect(() => readChosenMovesFile(join(directory, "missing.jsonl"))).toThrow(
      InvalidCommandArguments
    );
  });
});

describe("引数の読み取り", () => {
  test("どの対戦かを、デッキコード、先攻・後攻、試行の番号から読む", () => {
    expect(
      readGameIdentityOptions({
        deck: DECK_CODE,
        trial: "28",
        "turn-order": "second",
      })
    ).toEqual(identityOf(TurnOrder.Second, 28));
  });

  test.each([
    [
      "先攻・後攻が決まった値でない",
      { deck: DECK_CODE, trial: "0", "turn-order": "先攻" },
    ],
    [
      "試行の番号が整数でない",
      { deck: DECK_CODE, trial: "1.5", "turn-order": "first" },
    ],
    ["試行の番号が負", { deck: DECK_CODE, trial: "-1", "turn-order": "first" }],
    ["デッキコードが無い", { trial: "0", "turn-order": "first" }],
    [
      "記録済みのデッキに無い",
      { deck: "記録に無いデッキ", trial: "0", "turn-order": "first" },
    ],
  ])("%sと、引数の誤りにする", (_, values) => {
    expect(() => readGameIdentityOptions(values)).toThrow(
      InvalidCommandArguments
    );
  });

  test("足す手は、番号を , でつないだものか none と、理由から読む。どちらも無ければ手を足さない", () => {
    expect(readChosenMoveOptions({ choose: "1,1,3", reason: "理由" })).toEqual({
      chosenNumbers: [1, 1, 3],
      reason: "理由",
    });
    expect(readChosenMoveOptions({ choose: "none", reason: "理由" })).toEqual({
      chosenNumbers: [],
      reason: "理由",
    });
    expect(readChosenMoveOptions({})).toBeUndefined();
  });

  test.each([
    ["番号だけ", { choose: "1" }],
    ["理由だけ", { reason: "理由" }],
    ["整数として読めない番号", { choose: "1,a", reason: "理由" }],
    ["空の番号", { choose: "", reason: "理由" }],
  ])("%sを渡すと、引数の誤りにする", (_, values) => {
    expect(() => readChosenMoveOptions(values)).toThrow(
      InvalidCommandArguments
    );
  });
});

describe("デッキの 60 枚と理想の盤面の文章", () => {
  const markdown = formatDeckAndIdealBoardMarkdown(DECK_CODE);
  /** 一覧の表の行を、カード名、カード ID、枚数、ファイルの欄に分けたもの。 */
  const rows = markdown
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .map((line) => line.split("|").map((cell) => cell.trim()))
    // 見出しの行と区切りの行を除く
    .slice(2);

  test("カードごとに、リポジトリの最上位からの記録のファイルの場所を添え、枚数の合計は 60 枚", () => {
    // カード ID 049524(ラティアスex)の記録は、先頭のカード ID 046248 のファイルにある
    const row = rows.find((cells) => cells[2] === "049524");
    expect(row?.[4]).toBe(
      "packages/solo-play-simulator/src/card-records/pokemon/046248.json"
    );
    expect(rows.reduce((total, cells) => total + Number(cells[3]), 0)).toBe(60);
    for (const cells of rows) {
      // テストはパッケージのディレクトリか最上位で実行されるので、最上位からの相対パスを、このファイルの場所から解く
      expect(
        existsSync(join(import.meta.dir, "..", "..", "..", cells[4] ?? ""))
      ).toBe(true);
    }
  });

  test("理想の盤面の、途中の盤面と条件を書く", () => {
    expect(markdown).toContain("途中の盤面(作る順):");
    expect(markdown).toMatch(INTERMEDIATE_BOARD_LINE_PATTERN);
    expect(markdown).toContain("理想の盤面:");
    expect(markdown).toMatch(ENERGY_CONDITION_LINE_PATTERN);
  });
});
