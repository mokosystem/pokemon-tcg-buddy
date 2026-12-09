/**
 * 手を選ぶエージェントが、対戦風の一人回しを 1 手進める(Issue 85)。選んだ手の並び(GLOSSARY.md)のファイルを最初から
 * なぞり、次に選ぶ場面か、勝敗を標準出力に書く。
 *
 * bun run advance:agent-chosen-moves-game -- --deck <デッキコード> --turn-order <first|second> --trial <試行の番号>
 *   --moves <選んだ手の並びのファイル> [--choose <番号[,番号…]|none> --reason <理由>]
 *
 * --choose と --reason を省くと、手を足さずに今の場面(履歴は対戦の最初から)を書く。ファイルが無ければ、どの対戦かの 1 行目
 * だけのファイルを作る。--choose と --reason を渡すと、その手を並びの末尾に足してから、次の場面(履歴は前の場面より後の分)を
 * 書く。場面に合わない手は、ファイルを変えずに、足せない理由を標準エラーに書いて終了コード 1 で終える。
 */

import {
  appendChosenMove,
  replayChosenMoves,
} from "../src/chosen-moves-replay.ts";
import {
  appendChosenMoveToFile,
  buildChosenMovesGame,
  formatReturnedMarkdown,
  parseCommandArguments,
  readChosenMoveOptions,
  readGameIdentityOptions,
  readOrCreateChosenMovesFile,
  readRequiredOption,
  runReportingInputErrors,
} from "./agent-chosen-moves-game.ts";

runReportingInputErrors(() => {
  const values = parseCommandArguments([
    "choose",
    "deck",
    "moves",
    "reason",
    "trial",
    "turn-order",
  ]);
  const identity = readGameIdentityOptions(values);
  const movesPath = readRequiredOption("--moves", values.moves);
  const move = readChosenMoveOptions(values);
  const game = buildChosenMovesGame(identity);
  const moves = readOrCreateChosenMovesFile(movesPath, identity);
  if (move === undefined) {
    console.log(
      formatReturnedMarkdown({
        identity,
        moveCount: moves.length,
        outcome: replayChosenMoves(game, moves),
        showsWholeHistory: true,
      })
    );
    return;
  }
  const appended = appendChosenMove(game, moves, move);
  if (appended.kind === "rejected") {
    console.error(`手を足せない: ${appended.problem}`);
    process.exitCode = 1;
    return;
  }
  appendChosenMoveToFile(movesPath, move);
  console.log(
    formatReturnedMarkdown({
      identity,
      moveCount: moves.length + 1,
      outcome: appended.outcome,
      showsWholeHistory: false,
    })
  );
});
