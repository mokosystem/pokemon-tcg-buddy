/**
 * デッキの 60 枚の一覧。手を選ぶエージェントが、デッキのすべてのカードの記録を読めるように、カードごとに記録のファイルの
 * 置き場所を添える(Issue 85 の決定事項「手を選ぶエージェントが読むもの」)。
 */

import { resolveCardRecordPath } from "./card-record-validation.ts";
import {
  type CardRecordTable,
  type Decklist,
  MissingCardRecordsError,
} from "./engine.ts";

export interface DeckCardListingEntry {
  readonly cardId: string;
  readonly count: number;
  readonly name: string;
  /** カードの記録のファイルの置き場所(src/card-records/ からの相対パス)。 */
  readonly recordPath: string;
}

/** デッキの 1 行ごとに、カードの名前と記録のファイルの置き場所を添える。並びはデッキの並び。記録の無いカード ID は、すべて集めて示して止める。 */
export function listDeckCardEntries(
  recordTable: CardRecordTable,
  decklist: Decklist
): DeckCardListingEntry[] {
  const missingCardIds = decklist
    .map(({ cardId }) => cardId)
    .filter((cardId) => !recordTable.has(cardId));
  if (missingCardIds.length > 0) {
    throw new MissingCardRecordsError(missingCardIds);
  }
  return decklist.flatMap(({ cardId, count }) => {
    const record = recordTable.get(cardId);
    return record === undefined
      ? []
      : [
          {
            cardId,
            count,
            name: record.name,
            recordPath: resolveCardRecordPath(record),
          },
        ];
  });
}
