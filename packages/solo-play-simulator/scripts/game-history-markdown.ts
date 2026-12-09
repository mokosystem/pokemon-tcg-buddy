/**
 * 計測で回した対戦の履歴を、開発責任者が読んで、おかしい手に印と理由をつけられる Markdown にする(Issue 77 の決定事項
 * 「理想の盤面を入力にして、開発責任者と進める(2026-11-27)」の進め方の 2)。負けた対戦はすべて、勝った対戦は一部を書く。
 */

import type { MeasuredGame } from "../src/battle-style-solo-play-measurement.ts";
import { formatGameHistoryLines } from "../src/game-history-lines.ts";
import { DECISION_REASON_HEADINGS } from "./measurement-process-pool.ts";

/** 勝った対戦は、試行の番号がこの数で割り切れるものだけを書く。 */
const WON_GAME_SAMPLING_INTERVAL = 16;

function describeTurnOrder(wentFirst: boolean): string {
  return wentFirst ? "先攻" : "後攻";
}

function describeOutcome({ result }: MeasuredGame): string {
  return result.outcome === "win"
    ? "勝ち"
    : `負け(${DECISION_REASON_HEADINGS[result.reason]})`;
}

function formatGame(game: MeasuredGame): string[] {
  const { result } = game;
  const owner = result.decidedTurn.owner === "self" ? "自分" : "相手";
  return [
    `### ${describeTurnOrder(game.wentFirst)} / 試行 ${game.trialIndex} / ${describeOutcome(game)}`,
    "",
    `取ったサイドは自分 ${result.takenPrizeCount} 枚、相手 ${result.opponentTakenPrizeCount} 枚。勝敗が決まったのは${owner}の ${result.decidedTurn.ordinal} 回目の番。`,
    ...formatGameHistoryLines(result.events, { turnHeadingPrefix: "#### " }),
    "",
  ];
}

function compareGames(left: MeasuredGame, right: MeasuredGame): number {
  return (
    Number(right.wentFirst) - Number(left.wentFirst) ||
    left.trialIndex - right.trialIndex
  );
}

/**
 * 回した対戦から、負けた対戦のすべてと、勝った対戦の一部(試行の番号が決まった数で割り切れるもの)を、先攻、後攻の順、
 * 試行の番号の順に並べた Markdown にする。
 */
export function formatGameHistoriesMarkdown(options: {
  readonly conditionLines: readonly string[];
  readonly games: readonly MeasuredGame[];
  readonly title: string;
}): string {
  const sorted = options.games.toSorted(compareGames);
  const losses = sorted.filter(({ result }) => result.outcome === "loss");
  const sampledWins = sorted.filter(
    ({ result, trialIndex }) =>
      result.outcome === "win" && trialIndex % WON_GAME_SAMPLING_INTERVAL === 0
  );
  return [
    `# ${options.title}`,
    "",
    ...options.conditionLines,
    `- 回した対戦は ${options.games.length} 回。負けた対戦 ${losses.length} 回はすべて書き、勝った対戦は試行の番号が ${WON_GAME_SAMPLING_INTERVAL} で割り切れる ${sampledWins.length} 回を書く`,
    "- 自分の番の最初の 3 行は、1 枚引いた後の手札、自分の場、サイドの残りと山札の枚数。それより後の行は、その番に実際に選んだ手と、その結果",
    "- おかしい手には、その行の末尾に印と理由を書き足す",
    "",
    "## 負けた対戦",
    "",
    ...losses.flatMap(formatGame),
    "## 勝った対戦(一部)",
    "",
    ...sampledWins.flatMap(formatGame),
  ].join("\n");
}
