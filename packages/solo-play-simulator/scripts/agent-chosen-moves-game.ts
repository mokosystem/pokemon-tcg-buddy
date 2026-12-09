/**
 * 手を選ぶエージェントが対戦風の一人回しを 1 手ずつ進めるコマンド(Issue 85)が共有する部分。デッキコード、先攻・後攻、
 * 試行の番号から対戦を作り、選んだ手の並び(GLOSSARY.md)のファイルを読み書きし、場面と履歴の Markdown を組み立てる。
 *
 * 種は改善用の種(GLOSSARY.md)に固定し、種を選ぶ引数は持たない。手を選ぶエージェントが読んでよいのは、改善用の種で
 * 回した対戦だけのため(Issue 85 の決定事項「手を選ぶエージェントが読むもの」)。読み込んだだけでは何も実行しない。
 */

import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { cardRecordTable } from "../src/card-record-table.ts";
import {
  type ChosenMove,
  type ChosenMovesFileContent,
  ChosenMovesFileError,
  type ChosenMovesGameIdentity,
  formatChosenMoveLine,
  formatChosenMovesGameIdentityLine,
  parseChosenMovesText,
  TurnOrder,
} from "../src/chosen-moves-file.ts";
import {
  type ChosenMovesGame,
  type ChosenMovesReplayOutcome,
  InvalidChosenMove,
  type ReplayedHistory,
} from "../src/chosen-moves-replay.ts";
import { listDeckCardEntries } from "../src/deck-card-listing.ts";
import type { BattleStyleSoloPlayResult } from "../src/engine.ts";
import { formatGameHistoryLines } from "../src/game-history-lines.ts";
import { describeBoardCondition } from "../src/ideal-board.ts";
import {
  formatPendingChoiceLines,
  formatVisibleSituationLines,
} from "../src/pending-choice-scene.ts";
import { deriveTrialSeed } from "../src/random.ts";
import { RECORDED_DECKS, type RecordedDeck } from "../src/recorded-decks.ts";
import { findRecordedIdealBoard } from "../src/recorded-ideal-boards.ts";
import { PRIZE_COUNT } from "../src/state.ts";
import { CARD_RECORDS_DIRECTORY } from "./card-record-files.ts";
import { buildMeasuredDeckCards } from "./measurement-jobs.ts";
import {
  DECISION_REASON_HEADINGS,
  MEASUREMENT_BASE_SEEDS,
  readIntegerOption,
} from "./measurement-process-pool.ts";

/** パッケージのディレクトリ(リポジトリの最上位からの相対パス)。カードの記録のファイルの場所を、最上位からの相対パスで書くために使う。 */
const PACKAGE_DIRECTORY = "packages/solo-play-simulator";

/** 引数が、コマンドの受け付ける形でない。入口は、スタックを出さずに文だけを標準エラーに書いて終える。 */
export class InvalidCommandArguments extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "InvalidCommandArguments";
  }
}

/**
 * 入口の処理を実行する。引数の誤り、ファイルの形の誤り、ファイルにある手がその対戦の場面に合わない誤りは、スタックを
 * 出さずに文だけを標準エラーに書き、終了コードを 1 にする。そのほかの例外は握らない(実装の誤りを隠さないため)。
 */
export function runReportingInputErrors(run: () => void): void {
  try {
    run();
  } catch (error) {
    if (
      error instanceof InvalidCommandArguments ||
      error instanceof ChosenMovesFileError ||
      error instanceof InvalidChosenMove
    ) {
      console.error(error.message);
      process.exitCode = 1;
      return;
    }
    throw error;
  }
}

/** 引数を読む処理を実行する。読む処理が投げた誤りは、引数の誤りにする。 */
function readCommandArguments<Arguments>(read: () => Arguments): Arguments {
  try {
    return read();
  } catch (cause) {
    if (cause instanceof Error) {
      throw new InvalidCommandArguments(`引数を読めない: ${cause.message}`, {
        cause,
      });
    }
    throw cause;
  }
}

/** 必ず渡す引数の値。省かれていれば止める。 */
export function readRequiredOption(
  name: string,
  value: string | undefined
): string {
  if (value === undefined) {
    throw new InvalidCommandArguments(`${name} を渡す`);
  }
  return value;
}

function findRecordedDeck(deckCode: string): RecordedDeck {
  const deck = RECORDED_DECKS.find(
    (candidate) => candidate.deckCode === deckCode
  );
  if (deck === undefined) {
    throw new InvalidCommandArguments(`記録済みのデッキに ${deckCode} が無い`);
  }
  return deck;
}

/** --deck、--turn-order、--trial から、どの対戦かを読む。 */
export function readGameIdentityOptions(values: {
  readonly deck?: string | undefined;
  readonly trial?: string | undefined;
  readonly "turn-order"?: string | undefined;
}): ChosenMovesGameIdentity {
  const turnOrder = readRequiredOption("--turn-order", values["turn-order"]);
  if (turnOrder !== TurnOrder.First && turnOrder !== TurnOrder.Second) {
    throw new InvalidCommandArguments(
      `--turn-order には ${TurnOrder.First} か ${TurnOrder.Second} を渡す(${turnOrder} は渡せない)`
    );
  }
  const trialIndex = readCommandArguments(() =>
    readIntegerOption("--trial", readRequiredOption("--trial", values.trial), 0)
  );
  if (trialIndex === undefined) {
    throw new InvalidCommandArguments("--trial を渡す");
  }
  return {
    deckCode: findRecordedDeck(readRequiredOption("--deck", values.deck))
      .deckCode,
    trialIndex,
    turnOrder,
  };
}

const CHOSEN_NUMBER_PATTERN = /^\d+$/;
/** --choose に渡す、1 つも選ばないことを表す値。 */
const CHOOSES_NOTHING = "none";

/** --choose と --reason から、足す手を読む。どちらも無ければ undefined(場面を見るだけ)。片方だけなら止める。 */
export function readChosenMoveOptions(values: {
  readonly choose?: string | undefined;
  readonly reason?: string | undefined;
}): ChosenMove | undefined {
  const { choose, reason } = values;
  if (choose === undefined && reason === undefined) {
    return undefined;
  }
  if (choose === undefined || reason === undefined) {
    throw new InvalidCommandArguments(
      "--choose と --reason は、両方を渡すか、両方を省く"
    );
  }
  const numberTexts = choose === CHOOSES_NOTHING ? [] : choose.split(",");
  if (!numberTexts.every((text) => CHOSEN_NUMBER_PATTERN.test(text))) {
    throw new InvalidCommandArguments(
      `--choose には、番号を , でつないだものか ${CHOOSES_NOTHING} を渡す(${choose} は渡せない)`
    );
  }
  return { chosenNumbers: numberTexts.map(Number), reason };
}

/** 引数を読む。受け付けない引数があれば、引数の誤りにする。 */
export function parseCommandArguments<OptionName extends string>(
  optionNames: readonly OptionName[]
): Partial<Record<OptionName, string>> {
  const { values } = readCommandArguments(() =>
    parseArgs({
      args: process.argv.slice(2),
      options: Object.fromEntries(
        optionNames.map((name) => [name, { type: "string" as const }])
      ),
      strict: true,
    })
  );
  return Object.fromEntries(
    Object.entries(values).filter(
      (entry): entry is [OptionName, string] => typeof entry[1] === "string"
    )
  ) as Partial<Record<OptionName, string>>;
}

/** デッキコード、先攻・後攻、試行の番号から、改善用の種(GLOSSARY.md)の計測と同じ対戦を作る。 */
export function buildChosenMovesGame(
  identity: ChosenMovesGameIdentity
): ChosenMovesGame {
  const wentFirst = identity.turnOrder === TurnOrder.First;
  const baseSeed = wentFirst
    ? MEASUREMENT_BASE_SEEDS.firstPlayer
    : MEASUREMENT_BASE_SEEDS.secondPlayer;
  return {
    cards: buildMeasuredDeckCards({
      deckCode: findRecordedDeck(identity.deckCode).deckCode,
    }),
    trialSeed: deriveTrialSeed(baseSeed, identity.trialIndex),
    wentFirst,
  };
}

/** ファイルを読む(無ければ止める)。 */
export function readChosenMovesFile(path: string): ChosenMovesFileContent {
  if (!existsSync(path)) {
    throw new InvalidCommandArguments(
      `選んだ手の並びのファイル ${path} が無い`
    );
  }
  return parseChosenMovesText(readFileSync(path, "utf8"));
}

/**
 * ファイルを読む。無ければ、1 行目(どの対戦か)だけのファイルを、親のディレクトリごと作る。あれば、1 行目が identity と
 * 同じことを確かめる(別の対戦の引数で、同じファイルに手を足す誤りを止めるため)。
 */
export function readOrCreateChosenMovesFile(
  path: string,
  identity: ChosenMovesGameIdentity
): readonly ChosenMove[] {
  if (!existsSync(path)) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${formatChosenMovesGameIdentityLine(identity)}\n`);
    return [];
  }
  const content = readChosenMovesFile(path);
  const identityLineOfFile = formatChosenMovesGameIdentityLine(
    content.identity
  );
  const identityLineOfArguments = formatChosenMovesGameIdentityLine(identity);
  if (identityLineOfFile !== identityLineOfArguments) {
    throw new ChosenMovesFileError(
      `${path} は別の対戦の並び(ファイルの 1 行目は ${identityLineOfFile}、引数は ${identityLineOfArguments})`
    );
  }
  return content.moves;
}

/** ファイルの末尾に、手を 1 行足す。 */
export function appendChosenMoveToFile(path: string, move: ChosenMove): void {
  appendFileSync(path, `${formatChosenMoveLine(move)}\n`);
}

function describeTurnOrder(identity: ChosenMovesGameIdentity): string {
  return identity.turnOrder === TurnOrder.First ? "先攻" : "後攻";
}

function describeGame(identity: ChosenMovesGameIdentity): string {
  return `${describeTurnOrder(identity)} / 試行 ${identity.trialIndex}`;
}

/** 勝敗、勝敗が決まった理由と番、取ったサイドの行。 */
function formatResultLines(result: BattleStyleSoloPlayResult): string[] {
  const owner = result.decidedTurn.owner === "self" ? "自分" : "相手";
  return [
    `- 勝敗: ${result.outcome === "win" ? "勝ち" : "負け"}`,
    `- 勝敗が決まった理由: ${DECISION_REASON_HEADINGS[result.reason]}`,
    `- 勝敗が決まった番: ${owner}の ${result.decidedTurn.ordinal} 回目の番`,
    `- 取ったサイド: 自分 ${result.takenPrizeCount} 枚、相手 ${result.opponentTakenPrizeCount} 枚`,
  ];
}

/** 場面と勝敗の文章に載せる履歴。showsWholeHistory が偽なら、前の場面より後に増えた分だけを載せる。 */
function formatHistorySectionLines(
  history: ReplayedHistory,
  showsWholeHistory: boolean
): string[] {
  return [
    showsWholeHistory ? "## 履歴(対戦の最初から)" : "## 履歴(前の場面より後)",
    ...formatGameHistoryLines(history.events, {
      chosenMoveNotesByEventIndex: history.chosenMoveNotesByEventIndex,
      ...(showsWholeHistory
        ? {}
        : { firstEventIndex: history.eventCountAtLastMove }),
      turnHeadingPrefix: "### ",
    }),
  ];
}

export interface ReturnedMarkdownOptions<
  Outcome extends ChosenMovesReplayOutcome,
> {
  readonly identity: ChosenMovesGameIdentity;
  /** 並びにある手の数。 */
  readonly moveCount: number;
  readonly outcome: Outcome;
  /** 真なら履歴を対戦の最初からすべて、偽なら前の場面より後の分だけ載せる。 */
  readonly showsWholeHistory: boolean;
}

/** 次に選ぶ場面の文章。 */
function formatSceneMarkdown(
  options: ReturnedMarkdownOptions<
    Extract<ChosenMovesReplayOutcome, { kind: "awaitingChoice" }>
  >
): string {
  const { identity, moveCount, outcome, showsWholeHistory } = options;
  return [
    `# 次に選ぶ場面(${describeGame(identity)} / ${moveCount + 1} 手目を選ぶ)`,
    "",
    ...formatPendingChoiceLines(outcome.pendingChoice),
    "",
    ...formatVisibleSituationLines(outcome.state),
    "",
    ...formatHistorySectionLines(outcome.history, showsWholeHistory),
    "",
    `選ぶには、同じ引数に --choose <番号> --reason "<理由>" を足して呼ぶ(複数は 1,3 のようにつなぐ。1 つも選ばないときは ${CHOOSES_NOTHING})`,
    "",
  ].join("\n");
}

/** 勝敗が決まったときに返す文章。 */
function formatDecidedGameMarkdown(
  options: ReturnedMarkdownOptions<
    Extract<ChosenMovesReplayOutcome, { kind: "decided" }>
  >
): string {
  const { identity, moveCount, outcome, showsWholeHistory } = options;
  return [
    `# 勝敗が決まった(${describeGame(identity)})`,
    "",
    ...formatResultLines(outcome.result),
    `- 選んだ手の数: ${moveCount}`,
    "",
    ...formatHistorySectionLines(outcome.history, showsWholeHistory),
    "",
  ].join("\n");
}

/** 並びをなぞった結果を、手を選ぶエージェントに返す文章にする。 */
export function formatReturnedMarkdown(
  options: ReturnedMarkdownOptions<ChosenMovesReplayOutcome>
): string {
  const { outcome } = options;
  return outcome.kind === "decided"
    ? formatDecidedGameMarkdown({ ...options, outcome })
    : formatSceneMarkdown({ ...options, outcome });
}

/** 勝敗がまだ決まっていない対戦の、勝敗と取ったサイドの行。 */
function formatUndecidedResultLines(
  outcome: Extract<ChosenMovesReplayOutcome, { kind: "awaitingChoice" }>
): string[] {
  const { state } = outcome;
  // 対戦の準備の間は、サイドをまだ置いていない(自分のサイドが空)ので、置いた枚数から引かずに 0 枚と書く
  const takenPrizeCount =
    state.turn === 0 ? 0 : PRIZE_COUNT - state.prizes.length;
  return [
    "- 勝敗: まだ決まっていない(対戦の途中)",
    `- 取ったサイド: 自分 ${takenPrizeCount} 枚、相手 ${PRIZE_COUNT - state.opponentRemainingPrizeCount} 枚`,
  ];
}

/** 1 対戦の履歴の Markdown。同じ並びからは、いつ書き出しても同じ内容になる(日時や機械の情報を書かない)。 */
export function formatAgentChosenMovesGameHistoryMarkdown(options: {
  readonly identity: ChosenMovesGameIdentity;
  readonly moveCount: number;
  readonly outcome: ChosenMovesReplayOutcome;
}): string {
  const { identity, moveCount, outcome } = options;
  return [
    `# 手を選ぶエージェントの対戦の履歴(${describeGame(identity)})`,
    "",
    `- デッキコード: ${identity.deckCode}`,
    `- 先攻・後攻: ${describeTurnOrder(identity)}`,
    `- 試行の番号: ${identity.trialIndex}`,
    ...(outcome.kind === "decided"
      ? formatResultLines(outcome.result)
      : formatUndecidedResultLines(outcome)),
    `- 選んだ手の数: ${moveCount}`,
    "- 自分の番の最初の 4 行は、番の最初に引いたカード、引いた後の手札、自分の場、サイドの残りと山札の枚数。「選択:」で始まる行は、効果の中で選んだもの。「理由:」の行は、その上の行の手を選んだ理由。「選んだ手:」の行は、場のどのポケモンを選んだかを、選んだ時点の場所で書いたもの",
    ...formatGameHistoryLines(outcome.history.events, {
      chosenMoveNotesByEventIndex: outcome.history.chosenMoveNotesByEventIndex,
      turnHeadingPrefix: "## ",
    }),
    "",
  ].join("\n");
}

function formatIdealBoardLines(deckCode: string): string[] {
  const idealBoard = findRecordedIdealBoard(deckCode);
  if (idealBoard === undefined) {
    return ["理想の盤面の記録が無い"];
  }
  return [
    "途中の盤面(作る順):",
    "",
    ...idealBoard.intermediateBoards.map(
      (conditions, index) =>
        `${index + 1}. ${conditions.map(describeBoardCondition).join(" / ")}`
    ),
    "",
    "理想の盤面:",
    "",
    ...idealBoard.conditions.map(
      (condition) => `- ${describeBoardCondition(condition)}`
    ),
  ];
}

/** デッキの 60 枚(カードごとに、カードの記録のファイルの場所を添える)と、理想の盤面の文章。 */
export function formatDeckAndIdealBoardMarkdown(deckCode: string): string {
  const { decklist } = findRecordedDeck(deckCode);
  return [
    `# デッキ ${deckCode}`,
    "",
    "## デッキの 60 枚",
    "",
    "| カード名 | カード ID | 枚数 | カードの記録のファイル |",
    "| --- | --- | --- | --- |",
    ...listDeckCardEntries(cardRecordTable, decklist).map(
      ({ cardId, count, name, recordPath }) =>
        `| ${name} | ${cardId} | ${count} | ${join(PACKAGE_DIRECTORY, CARD_RECORDS_DIRECTORY, recordPath)} |`
    ),
    "",
    "## 理想の盤面",
    "",
    ...formatIdealBoardLines(deckCode),
    "",
  ].join("\n");
}
