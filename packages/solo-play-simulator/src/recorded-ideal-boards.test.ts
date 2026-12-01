import { describe, expect, test } from "bun:test";
import { CardCategory } from "./card-record-schema.ts";
import { cardRecordTable } from "./card-record-table.ts";
import { buildDeck } from "./engine.ts";
import { listBoardsInBuildOrder } from "./ideal-board.ts";
import { RECORDED_DECKS } from "./recorded-decks.ts";
import { RECORDED_IDEAL_BOARDS } from "./recorded-ideal-boards.ts";

describe("記録済みのデッキの理想の盤面", () => {
  test("1 つのデッキが、2 つの理想の盤面を持たない", () => {
    const deckCodes = RECORDED_IDEAL_BOARDS.flatMap(
      (recorded) => recorded.deckCodes
    );
    expect(new Set(deckCodes).size).toBe(deckCodes.length);
  });

  for (const { deckCodes, idealBoard, mainAxisName } of RECORDED_IDEAL_BOARDS) {
    for (const deckCode of deckCodes) {
      test(`${mainAxisName}: 条件に書いたポケモンとワザが、デッキ ${deckCode} のカードの記録にある`, () => {
        const deck = RECORDED_DECKS.find(
          (candidate) => candidate.deckCode === deckCode
        );
        if (deck === undefined) {
          throw new Error(`記録済みのデッキに ${deckCode} が無い`);
        }
        const cards = buildDeck(cardRecordTable, deck.decklist);
        for (const condition of listBoardsInBuildOrder(idealBoard).flat()) {
          const card = cards.find(
            (candidate) => candidate.name === condition.pokemonName
          );
          expect(card?.record.category).toBe(CardCategory.Pokemon);
          if (
            condition.kind === "energyForAttack" &&
            card?.record.category === CardCategory.Pokemon
          ) {
            expect(card.record.attacks.map((attack) => attack.name)).toContain(
              condition.attackName
            );
          }
        }
      });
    }
  }
});
