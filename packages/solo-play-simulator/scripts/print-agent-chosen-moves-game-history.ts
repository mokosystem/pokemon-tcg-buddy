/**
 * 選んだ手の並び(GLOSSARY.md)のファイルから、手を選ぶエージェントの 1 対戦の履歴を Markdown に書き出す(Issue 85)。
 * どの対戦かはファイルの 1 行目から読む。同じ並びからは、いつ書き出しても同じ内容になる。
 *
 * bun run print:agent-chosen-moves-game-history -- --moves <選んだ手の並びのファイル> --output <書き出す Markdown のファイル>
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { replayChosenMoves } from "../src/chosen-moves-replay.ts";
import {
  buildChosenMovesGame,
  formatAgentChosenMovesGameHistoryMarkdown,
  parseCommandArguments,
  readChosenMovesFile,
  readRequiredOption,
  runReportingInputErrors,
} from "./agent-chosen-moves-game.ts";

runReportingInputErrors(() => {
  const values = parseCommandArguments(["moves", "output"]);
  const outputPath = readRequiredOption("--output", values.output);
  const { identity, moves } = readChosenMovesFile(
    readRequiredOption("--moves", values.moves)
  );
  const markdown = formatAgentChosenMovesGameHistoryMarkdown({
    identity,
    moveCount: moves.length,
    outcome: replayChosenMoves(buildChosenMovesGame(identity), moves),
  });
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, markdown);
  console.log(outputPath);
});
