/**
 * 記録済みのデッキ(recorded-decks.ts)の理想の盤面(GLOSSARY.md)。主軸ごとに 1 つ持ち、同じ主軸のデッキは同じものを使う
 * (Issue 77 の決定事項「理想の盤面を入力にして、開発責任者と進める(2026-11-27)」)。
 *
 * 理想の盤面は開発責任者の実戦の判断で、ルール上の事実ではない。ポケモンとワザの名前は、カードの記録の名前と一致させる。
 */

import type { IdealBoard } from "./ideal-board.ts";

/** 主軸ごとの理想の盤面と、それを使う記録済みのデッキ。 */
export interface RecordedIdealBoard {
  readonly deckCodes: readonly string[];
  readonly idealBoard: IdealBoard;
  /** 主軸の呼び名。人が読むためのもので、判定には使わない。 */
  readonly mainAxisName: string;
}

export const RECORDED_IDEAL_BOARDS: readonly RecordedIdealBoard[] = [
  {
    deckCodes: ["DxKGxx-6pqCKy-xxJ8Yc"],
    // 開発責任者が 2026-12-01 に書いた理想の盤面から直した。カードの記録は 047847、050400、048353、049482、048358、046248
    idealBoard: {
      conditions: [
        {
          count: 1,
          kind: "pokemonInPlay",
          pokemonName: "オドリドリex",
          position: "bench",
        },
        {
          count: 1,
          kind: "pokemonInPlay",
          pokemonName: "ラティアスex",
          position: "bench",
        },
        {
          count: 1,
          kind: "pokemonInPlay",
          pokemonName: "メガリザードンXex",
          position: "anywhere",
        },
        {
          attackName: "インフェルノX",
          kind: "energyForAttack",
          pokemonName: "メガリザードンXex",
        },
        {
          count: 1,
          kind: "pokemonInPlay",
          pokemonName: "メガリザードンYex",
          position: "anywhere",
        },
        {
          attackName: "プロージョンY",
          kind: "energyForAttack",
          pokemonName: "メガリザードンYex",
        },
      ],
      intermediateBoards: [
        [
          {
            count: 1,
            kind: "pokemonInPlay",
            pokemonName: "メガガルーラex",
            position: "active",
          },
          {
            count: 1,
            kind: "pokemonInPlay",
            pokemonName: "ファイアローex",
            position: "anywhere",
          },
          {
            attackName: "かぎづめハント",
            kind: "energyForAttack",
            pokemonName: "ファイアローex",
          },
        ],
      ],
    },
    mainAxisName: "メガリザードンXex とメガリザードンYex",
  },
];

/** デッキコードが指す記録済みのデッキの理想の盤面。無ければ undefined。 */
export function findRecordedIdealBoard(
  deckCode: string
): IdealBoard | undefined {
  return RECORDED_IDEAL_BOARDS.find((recorded) =>
    recorded.deckCodes.includes(deckCode)
  )?.idealBoard;
}
