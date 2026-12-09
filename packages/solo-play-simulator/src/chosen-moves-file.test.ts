import { describe, expect, test } from "bun:test";
import {
  ChosenMovesFileError,
  formatChosenMoveLine,
  formatChosenMovesGameIdentityLine,
  parseChosenMovesText,
  TurnOrder,
} from "./chosen-moves-file.ts";

const IDENTITY = {
  deckCode: "DxKGxx-6pqCKy-xxJ8Yc",
  trialIndex: 3,
  turnOrder: TurnOrder.Second,
} as const;
const IDENTITY_LINE = formatChosenMovesGameIdentityLine(IDENTITY);

describe("選んだ手の並びのファイルの形", () => {
  test("1 行目はデッキコード、先攻・後攻、試行の番号の順、手の行は番号の並び、理由の順に書く", () => {
    expect(IDENTITY_LINE).toBe(
      '{"deckCode":"DxKGxx-6pqCKy-xxJ8Yc","turnOrder":"second","trialIndex":3}'
    );
    expect(
      formatChosenMoveLine({ chosenNumbers: [1, 1, 2], reason: "理由" })
    ).toBe('{"chosenNumbers":[1,1,2],"reason":"理由"}');
  });

  test("整形した行を読むと、同じ対戦と、選んだ順の同じ手に戻る", () => {
    const moves = [
      { chosenNumbers: [2], reason: "1 手目の理由" },
      { chosenNumbers: [], reason: "1 つも選ばない理由" },
      { chosenNumbers: [1, 1, 3], reason: "同じ番号を繰り返す理由" },
    ];
    const text = `${[IDENTITY_LINE, ...moves.map(formatChosenMoveLine)].join("\n")}\n`;
    expect(parseChosenMovesText(text)).toEqual({ identity: IDENTITY, moves });
  });

  test("空行は読み飛ばす", () => {
    const text = `\n${IDENTITY_LINE}\n\n${formatChosenMoveLine({ chosenNumbers: [1], reason: "理由" })}\n\n`;
    expect(parseChosenMovesText(text).moves).toEqual([
      { chosenNumbers: [1], reason: "理由" },
    ]);
  });

  test("1 行目(どの対戦か)が無ければ誤りにする", () => {
    expect(() => parseChosenMovesText("\n")).toThrow(ChosenMovesFileError);
    expect(() => parseChosenMovesText("")).toThrow("1 行目");
  });

  test.each([
    ["欄が足りない", '{"deckCode":"DxKGxx-6pqCKy-xxJ8Yc","turnOrder":"first"}'],
    [
      "余計な欄がある",
      '{"deckCode":"DxKGxx-6pqCKy-xxJ8Yc","turnOrder":"first","trialIndex":0,"seed":1}',
    ],
    [
      "先攻・後攻が決まった値でない",
      '{"deckCode":"DxKGxx-6pqCKy-xxJ8Yc","turnOrder":"先攻","trialIndex":0}',
    ],
    [
      "試行の番号が負",
      '{"deckCode":"DxKGxx-6pqCKy-xxJ8Yc","turnOrder":"first","trialIndex":-1}',
    ],
  ])("1 行目の%sと、1 行目の誤りにする", (_, identityLine) => {
    expect(() => parseChosenMovesText(`${identityLine}\n`)).toThrow(
      ChosenMovesFileError
    );
    expect(() => parseChosenMovesText(`${identityLine}\n`)).toThrow("1 行目");
  });

  test.each([
    ["番号が 0", '{"chosenNumbers":[0],"reason":"理由"}'],
    ["番号が整数でない", '{"chosenNumbers":[1.5],"reason":"理由"}'],
    ["理由が空", '{"chosenNumbers":[1],"reason":""}'],
    ["理由の欄が無い", '{"chosenNumbers":[1]}'],
    ["余計な欄がある", '{"chosenNumbers":[1],"reason":"理由","note":"x"}'],
    ["JSON として読めない", '{"chosenNumbers":[1],"reason":"理由"'],
  ])("手の行の%sと、その行の番号を含む誤りにする", (_, moveLine) => {
    const text = `${IDENTITY_LINE}\n${formatChosenMoveLine({ chosenNumbers: [1], reason: "理由" })}\n${moveLine}\n`;
    expect(() => parseChosenMovesText(text)).toThrow(ChosenMovesFileError);
    expect(() => parseChosenMovesText(text)).toThrow("3 行目");
  });
});
