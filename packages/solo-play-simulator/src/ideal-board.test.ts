import { describe, expect, test } from "bun:test";
import { describeBoardCondition } from "./ideal-board.ts";

describe("理想の盤面の条件の文", () => {
  test.each([
    ["active", "バトル場に メガガルーラex が 1 匹"],
    ["bench", "ベンチに メガガルーラex が 1 匹"],
    ["anywhere", "場(バトル場かベンチ)に メガガルーラex が 1 匹"],
  ] as const)(
    "ポケモンが場にいる条件は、場所(%s)と名前と数を書く",
    (position, text) => {
      expect(
        describeBoardCondition({
          count: 1,
          kind: "pokemonInPlay",
          pokemonName: "メガガルーラex",
          position,
        })
      ).toBe(text);
    }
  );

  test("ワザを使えるエネルギーを持つ条件は、ポケモンとワザの名前を書く", () => {
    expect(
      describeBoardCondition({
        attackName: "かぎづめハント",
        kind: "energyForAttack",
        pokemonName: "ファイアローex",
      })
    ).toBe("ファイアローex が、ワザ かぎづめハント を使えるエネルギーを持つ");
  });
});
