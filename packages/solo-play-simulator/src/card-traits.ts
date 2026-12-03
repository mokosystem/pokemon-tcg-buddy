/**
 * カードの記録の翻訳から読む、カードの性質。プレイングの判断基準が、カードの名前を見ずに手を選ぶために使う
 * (Issue 77 の決定事項「制約」の 4)。
 */

import {
  CardCategory,
  type PokemonInPlayFilter,
} from "./card-record-schema.ts";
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

/** 手札からベンチに出したときに働く特性を持つか。ベンチに出すと、その効果を得る。 */
export function hasAbilityTriggeredWhenPlacedOnBench(card: Card): boolean {
  return (
    card.record.category === CardCategory.Pokemon &&
    card.record.abilities.some(
      ({ translation }) =>
        translation?.kind === "triggeredWhenPlacedOnBenchFromHand"
    )
  );
}

/** 手札からベンチに出したときに働く特性の、山札を探して手札に加える効果の、条件と上限の並び。 */
export function listDeckSearchPicksWhenPlacedOnBench(card: Card) {
  if (card.record.category !== CardCategory.Pokemon) {
    return [];
  }
  return card.record.abilities
    .flatMap(({ translation }) =>
      translation?.kind === "triggeredWhenPlacedOnBenchFromHand"
        ? translation.effect.steps
        : []
    )
    .flatMap((step) =>
      step.operation === "searchDeckIntoHand" ? step.picks : []
    );
}

/** エネルギーがついていない間だけ働く特性を持つか。エネルギーをつけると、その特性が働かなくなる。 */
export function hasAbilityWorkingOnlyWithoutEnergy(card: Card): boolean {
  return (
    card.record.category === CardCategory.Pokemon &&
    card.record.abilities.some(
      ({ translation }) =>
        translation?.kind === "continuous" &&
        translation.continuousEffect.conditions.some(
          ({ condition }) => condition === "selfHasNoEnergyAttached"
        )
    )
  );
}

/** 番に何回でも、手札のエネルギーを場のポケモンにつけられる特性を持つか。 */
export function attachesEnergyFromHandRepeatedly(card: Card): boolean {
  return (
    card.record.category === CardCategory.Pokemon &&
    card.record.abilities.some(
      ({ translation }) =>
        translation?.kind === "activatedInPlay" &&
        translation.usageLimit === "unlimited" &&
        translation.effect.steps.some(({ operation }) =>
          operation.startsWith("attachEnergyFromHand")
        )
    )
  );
}

/**
 * card の特性を使う条件のうち、「自分の場に、条件に合うポケモンがいる」の条件。そのポケモンが場にいない間は、特性を使えない。
 */
export function listPokemonRequiredInPlayByAbilities(
  card: Card
): PokemonInPlayFilter[] {
  if (card.record.category !== CardCategory.Pokemon) {
    return [];
  }
  return card.record.abilities.flatMap(({ translation }) =>
    translation?.kind === "activatedInPlay" ||
    translation?.kind === "activatedFromHand"
      ? translation.effect.useConditions.flatMap((condition) =>
          condition.condition === "ownPokemonInPlayExists"
            ? [condition.filter]
            : []
        )
      : []
  );
}
