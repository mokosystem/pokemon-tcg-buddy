/**
 * カードの記録の翻訳から読む、カードの性質。プレイングの判断基準が、カードの名前を見ずに手を選ぶために使う
 * (Issue 77 の決定事項「制約」の 4)。
 */

import { CardCategory } from "./card-record-schema.ts";
import type { Card } from "./cards.ts";

/** 手札から自分でベンチに出る特性を持つか(進化ポケモンでも、進化を経ずに場に出せる)。 */
export function entersBenchFromHandByAbility(card: Card): boolean {
  return (
    card.record.category === CardCategory.Pokemon &&
    card.record.abilities.some(
      ({ translation }) =>
        translation?.kind === "activatedFromHand" &&
        translation.effect.steps.some(
          ({ operation }) => operation === "placeSelfOnBenchFromHand"
        )
    )
  );
}
