import { describe, expect, test } from "bun:test";
import { cardRecordTable } from "./card-record-table.ts";
import { listDeckCardEntries } from "./deck-card-listing.ts";
import { MissingCardRecordsError } from "./engine.ts";

describe("デッキの 60 枚の一覧", () => {
  test("デッキの並びのまま、カードの名前と、記録のファイルの置き場所を添える", () => {
    // ラティアスex のカード ID 049524 の記録は、先頭のカード ID 046248 のファイルにある(src/card-records/pokemon/046248.json)
    expect(
      listDeckCardEntries(cardRecordTable, [
        { cardId: "049524", count: 2 },
        { cardId: "050746", count: 7 },
      ])
    ).toEqual([
      {
        cardId: "049524",
        count: 2,
        name: "ラティアスex",
        recordPath: "pokemon/046248.json",
      },
      {
        cardId: "050746",
        count: 7,
        name: "基本炎エネルギー",
        recordPath: "energies/050746.json",
      },
    ]);
  });

  test("記録の無いカード ID があれば、すべて集めて示して止める", () => {
    expect(() =>
      listDeckCardEntries(cardRecordTable, [
        { cardId: "000001", count: 1 },
        { cardId: "050746", count: 1 },
        { cardId: "000002", count: 1 },
      ])
    ).toThrow(new MissingCardRecordsError(["000001", "000002"]));
  });
});
