/**
 * 対戦の履歴(GameState の events)を、番ごとの見出しと箇条書きの行にする。計測の履歴と、手を選ぶエージェントの対戦の
 * 履歴(Issue 85)が同じ形になるように、1 か所に置く。
 */

/** 履歴の 1 行の下に書く、エージェントが選んだ手の注記(Issue 85 の決定事項「履歴の形」)。 */
export interface ChosenMoveNote {
  /** 場所を添えた手の文。履歴の行だけでは場のどのポケモンを選んだかが分からない手にだけ持たせる。 */
  readonly chosenOptionLabel?: string;
  readonly reason: string;
}

export interface GameHistoryLinesOptions {
  /** 履歴の何行目(events の添字)の下に、どの注記を書くか。省くと注記の行は無い。 */
  readonly chosenMoveNotesByEventIndex?: ReadonlyMap<number, ChosenMoveNote>;
  /** この添字より前の履歴の行は書かない(前の場面より後に増えた分だけを書くとき)。省くと最初から書く。 */
  readonly firstEventIndex?: number;
  /** 番ごとの見出しの頭(例: "#### ")。 */
  readonly turnHeadingPrefix: string;
}

/** 履歴の 1 行の前に付く番の印。「[3]」は自分の 3 回目の番、「[相手 2]」は相手の 2 回目の番、「[0]」は対戦の準備。 */
const EVENT_PATTERN = /^\[(?<opponent>相手 )?(?<ordinal>\d+)\] (?<text>.*)$/;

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

/**
 * 箇条書きの行のうち、同じ頭で始まる行が続いたところを、1 行にまとめて名前を並べる。見出しと空行、注記の行をまたいでは
 * まとめない(直前の行だけを見るため)。
 */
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

function formatChosenMoveNoteLines(note: ChosenMoveNote | undefined): string[] {
  if (note === undefined) {
    return [];
  }
  return [
    ...(note.chosenOptionLabel === undefined
      ? []
      : [`  - 選んだ手: ${note.chosenOptionLabel}`]),
    `  - 理由: ${note.reason}`,
  ];
}

/** 履歴の行を、番ごとの見出しと箇条書きにする。注記のある行の直下には、選んだ手(あれば)と理由の行を足す。 */
export function formatGameHistoryLines(
  events: readonly string[],
  options: GameHistoryLinesOptions
): string[] {
  const firstEventIndex = options.firstEventIndex ?? 0;
  const lines: string[] = [];
  let currentHeading: string | undefined;
  for (const [eventIndex, event] of events.entries()) {
    if (eventIndex < firstEventIndex) {
      continue;
    }
    const groups = EVENT_PATTERN.exec(event)?.groups;
    const heading =
      groups === undefined
        ? currentHeading
        : headingOfTurn(groups.opponent !== undefined, groups.ordinal ?? "");
    if (heading !== undefined && heading !== currentHeading) {
      lines.push("", `${options.turnHeadingPrefix}${heading}`, "");
      currentHeading = heading;
    }
    lines.push(
      `- ${groups?.text ?? event}`,
      ...formatChosenMoveNoteLines(
        options.chosenMoveNotesByEventIndex?.get(eventIndex)
      )
    );
  }
  return mergeRepeatedLines(lines);
}
