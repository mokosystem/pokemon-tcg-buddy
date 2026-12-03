/**
 * 計測で回した対戦の履歴を、開発責任者が読んで、おかしい手に印と理由をつけられる Markdown にする(Issue 77 の決定事項
 * 「理想の盤面を入力にして、開発責任者と進める(2026-11-27)」の進め方の 2)。負けた対戦はすべて、勝った対戦は一部を書く。
 */

import type { MeasuredGame } from "../src/battle-style-solo-play-measurement.ts";
import { DECISION_REASON_HEADINGS } from "./measurement-process-pool.ts";

/** 勝った対戦は、試行の番号がこの数で割り切れるものだけを書く。 */
const WON_GAME_SAMPLING_INTERVAL = 16;

/** 履歴の 1 行の前に付く番の印。「[3]」は自分の 3 回目の番、「[相手 2]」は相手の 2 回目の番、「[0]」は対戦の準備。 */
const EVENT_PATTERN = /^\[(?<opponent>相手 )?(?<ordinal>\d+)\] (?<text>.*)$/;

function describeTurnOrder(wentFirst: boolean): string {
  return wentFirst ? "先攻" : "後攻";
}

function describeOutcome({ result }: MeasuredGame): string {
  return result.outcome === "win"
    ? "勝ち"
    : `負け(${DECISION_REASON_HEADINGS[result.reason]})`;
}

function headingOfTurn(isOpponent: boolean, ordinal: string): string {
  if (isOpponent) {
    return `相手の ${ordinal} 回目の番`;
  }
  return ordinal === "0" ? "対戦の準備" : `自分の ${ordinal} 回目の番`;
}

/**
 * カードを 1 枚加えるたびに 1 行ずつ履歴に書かれる行の頭。同じ頭の行が続いたら、1 行にまとめてカードの名前を並べる
 * (1 枚のカードで加えたカードを、まとめて読めるようにするため)。
 */
const MERGED_LINE_PREFIXES = [
  "山札から手札に加える: ",
  "トラッシュから手札に加える: ",
] as const;

/** 箇条書きの行のうち、同じ頭で始まる行が続いたところを、1 行にまとめて名前を並べる。見出しと空行をまたいではまとめない。 */
function mergeRepeatedLines(lines: readonly string[]): string[] {
  const merged: string[] = [];
  for (const line of lines) {
    const previous = merged.at(-1);
    const head = MERGED_LINE_PREFIXES.map((prefix) => `- ${prefix}`).find(
      (candidate) =>
        line.startsWith(candidate) && previous?.startsWith(candidate) === true
    );
    if (head === undefined) {
      merged.push(line);
    } else {
      merged[merged.length - 1] = `${previous}、${line.slice(head.length)}`;
    }
  }
  return merged;
}

/** 履歴の行を、番ごとの見出しと箇条書きにする。 */
function formatEvents(events: readonly string[]): string[] {
  const lines: string[] = [];
  let currentHeading: string | undefined;
  for (const event of events) {
    const groups = EVENT_PATTERN.exec(event)?.groups;
    const heading =
      groups === undefined
        ? currentHeading
        : headingOfTurn(groups.opponent !== undefined, groups.ordinal ?? "");
    if (heading !== undefined && heading !== currentHeading) {
      lines.push("", `#### ${heading}`, "");
      currentHeading = heading;
    }
    lines.push(`- ${groups?.text ?? event}`);
  }
  return mergeRepeatedLines(lines);
}

function formatGame(game: MeasuredGame): string[] {
  const { result } = game;
  const owner = result.decidedTurn.owner === "self" ? "自分" : "相手";
  return [
    `### ${describeTurnOrder(game.wentFirst)} / 試行 ${game.trialIndex} / ${describeOutcome(game)}`,
    "",
    `取ったサイドは自分 ${result.takenPrizeCount} 枚、相手 ${result.opponentTakenPrizeCount} 枚。勝敗が決まったのは${owner}の ${result.decidedTurn.ordinal} 回目の番。`,
    ...formatEvents(result.events),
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
