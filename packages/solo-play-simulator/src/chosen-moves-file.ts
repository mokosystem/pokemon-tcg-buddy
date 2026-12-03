/**
 * 選んだ手の並び(GLOSSARY.md)のファイルの形。1 対戦 1 ファイルの JSON Lines で、1 行目にどの対戦か、2 行目から
 * 1 行に 1 手(選んだ番号の並びと理由)を、選んだ順に持つ(Issue 85 の決定事項「選んだ手の並び」)。
 *
 * JSON Lines にしたのは、末尾に 1 行足すだけで手を足せるため。1 行目に対戦を持たせたのは、履歴を書き出すときに
 * ファイルだけから対戦を作れ、別の対戦の引数で同じファイルに手を足す誤りを止められるため。ここはファイルの中身の文字列だけを
 * 扱い、ファイルの読み書きは scripts/ の入口が行う。
 */

import {
  array,
  type BaseIssue,
  type BaseSchema,
  getDotPath,
  type InferOutput,
  integer,
  minValue,
  nonEmpty,
  number,
  picklist,
  pipe,
  safeParse,
  strictObject,
  string,
} from "valibot";

/** 先攻か後攻か。ファイルと引数での書き方。 */
export const TurnOrder = { First: "first", Second: "second" } as const;

const ChosenMovesGameIdentitySchema = strictObject({
  deckCode: pipe(string(), nonEmpty()),
  trialIndex: pipe(number(), integer(), minValue(0)),
  turnOrder: picklist([TurnOrder.First, TurnOrder.Second]),
});

const ChosenMoveSchema = strictObject({
  chosenNumbers: array(pipe(number(), integer(), minValue(1))),
  reason: pipe(string(), nonEmpty()),
});

/** どの対戦の選んだ手の並びか。 */
export type ChosenMovesGameIdentity = InferOutput<
  typeof ChosenMovesGameIdentitySchema
>;

/** 選んだ手の並び(GLOSSARY.md)の 1 手。chosenNumbers は選べる手の番号(1 始まり)の並びで、1 つも選ばないときは空。 */
export type ChosenMove = InferOutput<typeof ChosenMoveSchema>;

export interface ChosenMovesFileContent {
  readonly identity: ChosenMovesGameIdentity;
  readonly moves: readonly ChosenMove[];
}

/** ファイルの中身が形に合わないとき。何行目のどこが合わないかを文に持つ。 */
export class ChosenMovesFileError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "ChosenMovesFileError";
  }
}

interface NumberedLine {
  readonly lineNumber: number;
  readonly text: string;
}

function parseLine<Output>(
  schema: BaseSchema<unknown, Output, BaseIssue<unknown>>,
  { lineNumber, text }: NumberedLine
): Output {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new ChosenMovesFileError(`${lineNumber} 行目: JSON として読めない`, {
      cause,
    });
  }
  const parsed = safeParse(schema, value);
  if (!parsed.success) {
    throw new ChosenMovesFileError(
      parsed.issues
        .map(
          (issue) =>
            `${lineNumber} 行目: ${getDotPath(issue) ?? "(行の全体)"}: ${issue.message}`
        )
        .join("\n")
    );
  }
  return parsed.output;
}

/** ファイルの中身(JSON Lines)を読む。空行は読み飛ばす。形に合わなければ ChosenMovesFileError を投げる。 */
export function parseChosenMovesText(text: string): ChosenMovesFileContent {
  const [identityLine, ...moveLines] = text
    .split("\n")
    .map((line, index): NumberedLine => ({ lineNumber: index + 1, text: line }))
    .filter((line) => line.text.trim() !== "");
  if (identityLine === undefined) {
    throw new ChosenMovesFileError("1 行目(どの対戦か)が無い");
  }
  return {
    identity: parseLine(ChosenMovesGameIdentitySchema, identityLine),
    moves: moveLines.map((line) => parseLine(ChosenMoveSchema, line)),
  };
}

/** 1 行目に書く行(末尾の改行を含まない)。欄の順は deckCode、turnOrder、trialIndex。 */
export function formatChosenMovesGameIdentityLine(
  identity: ChosenMovesGameIdentity
): string {
  // オブジェクトのリテラルで書かないのは、lint の整形が欄を名前の順に並べ替え、欄の順を決められないため
  return JSON.stringify(
    Object.fromEntries([
      ["deckCode", identity.deckCode],
      ["turnOrder", identity.turnOrder],
      ["trialIndex", identity.trialIndex],
    ])
  );
}

/** 手 1 つの行(末尾の改行を含まない)。欄の順は chosenNumbers、reason。 */
export function formatChosenMoveLine(move: ChosenMove): string {
  return JSON.stringify({
    chosenNumbers: move.chosenNumbers,
    reason: move.reason,
  });
}
