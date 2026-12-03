/**
 * 手を選ぶエージェントが読む、デッキの 60 枚(カードごとに、カードの記録のファイルの場所を添える)と理想の盤面を
 * 標準出力に書く(Issue 85)。
 *
 * bun run print:agent-chosen-moves-deck -- --deck <デッキコード>
 */

import {
  formatDeckAndIdealBoardMarkdown,
  parseCommandArguments,
  readRequiredOption,
  runReportingInputErrors,
} from "./agent-chosen-moves-game.ts";

runReportingInputErrors(() => {
  const values = parseCommandArguments(["deck"]);
  console.log(
    formatDeckAndIdealBoardMarkdown(readRequiredOption("--deck", values.deck))
  );
});
