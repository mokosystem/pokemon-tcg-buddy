/**
 * 履歴を出すときに、自分の番に 1 枚引いた後の手札と場を履歴に書く包み。開発責任者が履歴を読んで、その番に選べた手と
 * 選んだ手を見比べるための材料で、手を選ぶ基準そのものは変えない。
 */

import type { PlayingPolicy } from "./engine.ts";
import type { GameState, PokemonInPlay } from "./state.ts";

/** 同じ名前を「名前×枚数」にまとめて、最初に出てきた順に並べる。 */
export function summarizeNames(names: readonly string[]): string {
  const counts = new Map<string, number>();
  for (const name of names) {
    counts.set(name, (counts.get(name) ?? 0) + 1);
  }
  return [...counts]
    .map(([name, count]) => (count === 1 ? name : `${name}×${count}`))
    .join("、");
}

function describePokemon(pokemon: PokemonInPlay): string {
  const details = [
    ...(pokemon.damage > 0 ? [`ダメージ ${pokemon.damage}`] : []),
    ...(pokemon.energies.length > 0
      ? [
          `エネルギー ${summarizeNames(pokemon.energies.map((energy) => energy.name))}`,
        ]
      : []),
    ...(pokemon.tool === undefined ? [] : [`どうぐ ${pokemon.tool.name}`]),
  ];
  return details.length === 0
    ? pokemon.name
    : `${pokemon.name}(${details.join("、")})`;
}

function recordTurnStart(state: GameState): void {
  state.record(
    `手札 ${state.hand.length} 枚: ${summarizeNames(state.hand.map((card) => card.name))}`
  );
  const bench =
    state.bench.length === 0
      ? "なし"
      : state.bench.map(describePokemon).join("、");
  state.record(
    `自分の場: バトル場 ${state.active === undefined ? "なし" : describePokemon(state.active)} / ベンチ ${bench}`
  );
  state.record(
    `サイドの残り: 自分 ${state.prizes.length} 枚、相手 ${state.opponentRemainingPrizeCount} 枚。山札 ${state.deck.length} 枚`
  );
}

/** policy の選び方はそのままに、自分の番に 1 枚引いた後の手札、場、サイドの残りと山札の枚数を履歴に書く判断基準を返す。 */
export function createPolicyRecordingTurnStart(
  policy: PlayingPolicy
): PlayingPolicy {
  return {
    ...policy,
    playTurn: (context) => {
      recordTurnStart(context.state);
      policy.playTurn(context);
    },
  };
}
