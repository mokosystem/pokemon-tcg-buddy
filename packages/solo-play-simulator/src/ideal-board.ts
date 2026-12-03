/**
 * 理想の盤面(GLOSSARY.md)の形。デッキの 60 枚と並ぶ入力で、主軸ごとに 1 つ持つ。プレイングの判断基準は、カードの名前を
 * ここから読み、処理の側には書かない(Issue 77 の決定事項「制約」の 4)。
 */

import type { FieldPosition } from "./card-record-schema.ts";

/** ポケモンが場のどこに何匹いるか。position の anywhere は、バトル場でもベンチでもよい。 */
export interface PokemonInPlayCondition {
  readonly count: number;
  readonly kind: "pokemonInPlay";
  readonly pokemonName: string;
  readonly position: FieldPosition | "anywhere";
}

/** ポケモンが、ワザを使えるエネルギーを持っているか(置き場所は問わない)。攻撃役(GLOSSARY.md)はこの条件から読む。 */
export interface EnergyForAttackCondition {
  readonly attackName: string;
  readonly kind: "energyForAttack";
  readonly pokemonName: string;
}

export type BoardCondition = PokemonInPlayCondition | EnergyForAttackCondition;

export interface IdealBoard {
  /** 理想の盤面の条件の並び。 */
  readonly conditions: readonly BoardCondition[];
  /** 途中の盤面(GLOSSARY.md)の条件の並び。作る順に並べる。 */
  readonly intermediateBoards: readonly (readonly BoardCondition[])[];
}

/** 途中の盤面を作る順に、最後に理想の盤面を並べた条件の並び。先に並ぶ盤面の条件ほど、先に満たそうとする。 */
export function listBoardsInBuildOrder(
  idealBoard: IdealBoard
): readonly (readonly BoardCondition[])[] {
  return [...idealBoard.intermediateBoards, idealBoard.conditions];
}

const BOARD_POSITION_LABELS = {
  active: "バトル場",
  anywhere: "場(バトル場かベンチ)",
  bench: "ベンチ",
} as const;

/** 理想の盤面の条件 1 つを、人が読む文にする。 */
export function describeBoardCondition(condition: BoardCondition): string {
  return condition.kind === "pokemonInPlay"
    ? `${BOARD_POSITION_LABELS[condition.position]}に ${condition.pokemonName} が ${condition.count} 匹`
    : `${condition.pokemonName} が、ワザ ${condition.attackName} を使えるエネルギーを持つ`;
}
