/**
 * プレイヤーの行動(トレーナーズを使う、特性を使う、エネルギーをつける、にげる、ワザを使う)を、
 * カードの記録にある効果の翻訳とともに実行する。プレイングの判断基準(PlayingPolicy)はこの関数で行動する。
 *
 * 翻訳が無いカードは、カードを使う基本処理(トラッシュする、場に出す、つける)だけが起きる
 * (docs/solo-play-simulator-design.md「翻訳が無いカードと計算の前提」)。
 */

import { calculateAttackDamage } from "./attack-damage.ts";
import {
  addDamageToOpponentField,
  knockOutOwnPokemonAtOrAboveMaxHp,
} from "./battle-style-solo-play-rules.ts";
import { trimBenchToLimit } from "./bench-limit.ts";
import { type Attack, CardCategory } from "./card-record-schema.ts";
import type { Card } from "./cards.ts";
import { areConditionsMet, type EffectSource } from "./conditions.ts";
import {
  calculateBenchLimit,
  calculateRetreatCost,
  findEvolutionNameAllowedByEffect,
  isAbilityNegated,
  isFreshEvolutionAllowedByEffect,
  listAttackCandidatesWithCosts,
  listOwnEnergiesWorkingAsTypes,
  resolveEnergyProvision,
  toEnergyUnits,
  type UsableAttack,
} from "./continuous-effects.ts";
import {
  chooseCards,
  choosePokemonUpTo,
  type EffectContext,
} from "./effect-choices.ts";
import {
  canStartEffect,
  countHeadsUntilTails,
  findCardEffects,
  markAbilityUsed,
  resolveAbilityTriggers,
  resolveAttachedFromHandTriggers,
  runEffect,
} from "./effect-operations.ts";
import {
  canPayCost,
  classifyOnceInTurnKind,
  type GameState,
  IllegalMove,
  type PokemonInPlay,
} from "./state.ts";

// ---- トレーナーズ ----

/** サポートの基本ルールの例外の印(先攻の最初の番でも使える)。 */
function supporterOptionsOf(card: Card): {
  usableOnFirstTurnGoingFirst: boolean;
} {
  return {
    usableOnFirstTurnGoingFirst: findCardEffects(card, "whenPlayed").some(
      (cardEffect) => cardEffect.usableOnFirstTurnGoingFirst === true
    ),
  };
}

/**
 * グッズ・サポート・スタジアムを、手札にあるとしたら使えるか(手札にあるかは見ない)。基本ルールの制限と、翻訳の
 * 使える条件の両方を見る。山札のカードを手札に加えた後に使えるかを、加える前に見積もるときにも使う。
 * そのときの手札は今の手札のままとして見る(加える前に使ったカードが手札から減ることは見ない)。
 */
export function canPlayTrainerIfInHand(
  context: EffectContext,
  card: Card
): boolean {
  const { state } = context;
  const onceInTurnKind = classifyOnceInTurnKind(card);
  if (onceInTurnKind !== undefined && state.hasUsedOnceInTurn(onceInTurnKind)) {
    return false;
  }
  const source: EffectSource = { card, pokemon: undefined };
  const effectsAreUsable = findCardEffects(card, "whenPlayed").every(
    (cardEffect) => canStartEffect(state, cardEffect.effect, source, card)
  );
  switch (card.category) {
    case CardCategory.Goods:
      return effectsAreUsable;
    case CardCategory.Supporter:
      // 先攻の最初の番の制限は canUseSupporter が見る
      return (
        state.canUseSupporter(supporterOptionsOf(card)) && effectsAreUsable
      );
    case CardCategory.Stadium:
      return state.stadium?.name !== card.name;
    default:
      return false;
  }
}

/** グッズ・サポート・スタジアムを手札から使えるか。基本ルールの制限と、翻訳の使える条件の両方を見る。 */
export function canPlayTrainerFromHand(
  context: EffectContext,
  card: Card
): boolean {
  return (
    context.state.hand.includes(card) && canPlayTrainerIfInHand(context, card)
  );
}

/** グッズ・サポートを使う、またはスタジアムを出す。グッズとサポートは基本処理の後に効果の翻訳を実行する。 */
export function playTrainerFromHand(context: EffectContext, card: Card): void {
  if (!canPlayTrainerFromHand(context, card)) {
    throw new IllegalMove(`${card.name} は今使えない`);
  }
  const { state } = context;
  switch (card.category) {
    case CardCategory.Goods:
      state.useGoods(card);
      break;
    case CardCategory.Supporter:
      state.useSupporter(card, supporterOptionsOf(card));
      break;
    default:
      state.playStadium(card);
      // 前のスタジアム(ゼロの大空洞)がトラッシュされてベンチの上限が下がったら、ベンチをトラッシュする
      trimBenchToLimit(context);
      // ポケモンのどうぐの効果を無くすスタジアム(ジャミングタワー)で最大 HP が下がり、のっているダメージが最大 HP 以上になった
      // ポケモンはこの時点できぜつする。ベンチを減らしてから判定する順は、きぜつの後にベンチを減らしてからバトル場に
      // 出す順と同じ。ダメージを受けた時点のきぜつではないので、原因は自分のカードの効果として渡す(相手のポケモンから
      // ワザのダメージを受けてきぜつしたときに働く効果を働かせない。カードの記録 049457 の裁定のデータ)
      knockOutOwnPokemonAtOrAboveMaxHp(context, "ownCardEffect");
      return;
  }
  const effects = findCardEffects(card, "whenPlayed");
  if (effects.length === 0) {
    // 相手の場や手札に働く効果だけのカード(カードの記録の excludedEffects)は、使っても何も起きない。履歴を読む人が
    // 結果の行が無い理由を読み取れるように、そのことを履歴に書く
    state.record(
      `${card.name}: 対戦風の一人回しでは効果を扱わないカードのため、何も起きない`
    );
  }
  for (const cardEffect of effects) {
    runEffect(
      context,
      cardEffect.effect,
      { card, pokemon: undefined },
      card.name
    );
  }
}

export function attachToolFromHand(
  context: EffectContext,
  card: Card,
  target: PokemonInPlay
): void {
  context.state.attachToolFromHand(card, target);
}

export function canUseStadiumEffect(context: EffectContext): boolean {
  const { state } = context;
  const { stadium } = state;
  if (stadium === undefined || state.hasUsedStadiumEffect) {
    return false;
  }
  const effects = findCardEffects(stadium, "activatedOncePerTurn");
  return (
    effects.length > 0 &&
    effects.every((cardEffect) =>
      canStartEffect(
        state,
        cardEffect.effect,
        { card: stadium, pokemon: undefined },
        undefined
      )
    )
  );
}

/** 場のスタジアムの「自分の番ごとに 1 回」の効果を使う。 */
export function useStadiumEffect(context: EffectContext): void {
  const { stadium } = context.state;
  if (stadium === undefined || !canUseStadiumEffect(context)) {
    throw new IllegalMove("スタジアムの効果は今使えない");
  }
  context.state.hasUsedStadiumEffect = true;
  context.state.record(`スタジアム ${stadium.name} の効果を使う`);
  for (const cardEffect of findCardEffects(stadium, "activatedOncePerTurn")) {
    runEffect(
      context,
      cardEffect.effect,
      { card: stadium, pokemon: undefined },
      stadium.name
    );
  }
}

// ---- 特性 ----

function findAbilityTranslation(card: Card, abilityName: string) {
  if (card.record.category !== CardCategory.Pokemon) {
    return;
  }
  return card.record.abilities.find((ability) => ability.name === abilityName)
    ?.translation;
}

/** 場のポケモンの、使うことを選ぶ特性(番に 1 回など)を今使えるか。 */
export function canUseAbility(
  context: EffectContext,
  pokemon: PokemonInPlay,
  abilityName: string
): boolean {
  const { state } = context;
  const translation = findAbilityTranslation(pokemon.card, abilityName);
  if (
    translation?.kind !== "activatedInPlay" ||
    !state.listPokemonInPlay().includes(pokemon) ||
    isAbilityNegated(state, pokemon)
  ) {
    return false;
  }
  return (
    !isAbilityUsedUp(state, pokemon, abilityName) &&
    canStartEffect(
      state,
      translation.effect,
      { card: pokemon.card, pokemon },
      undefined
    )
  );
}

/** pokemon の特性 abilityName を、1 回の番に使える回数まで、この番にもう使ったか。 */
function isAbilityUsedUp(
  state: GameState,
  pokemon: PokemonInPlay,
  abilityName: string
): boolean {
  const translation = findAbilityTranslation(pokemon.card, abilityName);
  if (translation?.kind !== "activatedInPlay") {
    return false;
  }
  return (
    (translation.usageLimit === "oncePerTurnPerPokemon" &&
      pokemon.abilitiesUsedThisTurn.has(abilityName)) ||
    (translation.usageLimit === "oncePerTurnPerAbilityName" &&
      state.abilityNamesUsedThisTurn.includes(abilityName))
  );
}

/**
 * ベンチポケモン pokemon が、バトル場に出れば、特性 abilityName を今使えるか。使う条件のうち「自分がバトル場にいる」を
 * 満たしたものとして、残りの条件と、1 回の番に使える回数を確かめる。この条件を持たない特性は偽。
 */
export function canUseAbilityOnceActive(
  context: EffectContext,
  pokemon: PokemonInPlay,
  abilityName: string
): boolean {
  const { state } = context;
  const translation = findAbilityTranslation(pokemon.card, abilityName);
  if (
    translation?.kind !== "activatedInPlay" ||
    !state.bench.includes(pokemon) ||
    isAbilityNegated(state, pokemon)
  ) {
    return false;
  }
  const { useConditions } = translation.effect;
  const otherConditions = useConditions.filter(
    ({ condition }) => condition !== "selfIsActive"
  );
  return (
    otherConditions.length < useConditions.length &&
    !isAbilityUsedUp(state, pokemon, abilityName) &&
    canStartEffect(
      state,
      { ...translation.effect, useConditions: otherConditions },
      { card: pokemon.card, pokemon },
      undefined
    )
  );
}

export function useAbility(
  context: EffectContext,
  pokemon: PokemonInPlay,
  abilityName: string
): void {
  const translation = findAbilityTranslation(pokemon.card, abilityName);
  if (
    translation?.kind !== "activatedInPlay" ||
    !canUseAbility(context, pokemon, abilityName)
  ) {
    throw new IllegalMove(`${pokemon.name} の特性 ${abilityName} は今使えない`);
  }
  markAbilityUsed(context.state, pokemon, abilityName);
  runEffect(
    context,
    translation.effect,
    { card: pokemon.card, pokemon },
    abilityName
  );
}

/**
 * 手札にあるカードの特性(ファイアローex の「エキサイトダイブ」)を今使えるか。手札のカードの特性は、
 * 場のポケモンの特性を無くす効果を受けない(公式 Q&A「ロケット団の監視塔」、2026-09-23 確認)。
 */
export function canUseAbilityFromHand(
  context: EffectContext,
  card: Card,
  abilityName: string
): boolean {
  const translation = findAbilityTranslation(card, abilityName);
  return (
    translation?.kind === "activatedFromHand" &&
    context.state.hand.includes(card) &&
    canStartEffect(
      context.state,
      translation.effect,
      { card, pokemon: undefined },
      card
    )
  );
}

export function useAbilityFromHand(
  context: EffectContext,
  card: Card,
  abilityName: string
): void {
  const translation = findAbilityTranslation(card, abilityName);
  if (
    translation?.kind !== "activatedFromHand" ||
    !canUseAbilityFromHand(context, card, abilityName)
  ) {
    throw new IllegalMove(`${card.name} の特性 ${abilityName} は今使えない`);
  }
  markAbilityUsed(context.state, undefined, abilityName, card);
  runEffect(
    context,
    translation.effect,
    { card, pokemon: undefined },
    abilityName
  );
}

/**
 * 手札のたねポケモンをベンチに出す。「手札からベンチに出したとき」の特性があり使えるなら、使うかを問い合わせる。
 * 対戦の準備でベンチに出したとき(engine.ts の setupGame)はきっかけにならない(公式 Q&A「ニャースex」、2026-09-23 確認)。
 */
export function placeBasicPokemonOnBenchFromHand(
  context: EffectContext,
  card: Card
): PokemonInPlay {
  const { state } = context;
  const pokemon = state.placeOnBench(card, {
    benchLimit: calculateBenchLimit(state),
    from: "hand",
  });
  resolveAbilityTriggers(
    context,
    pokemon,
    "triggeredWhenPlacedOnBenchFromHand"
  );
  return pokemon;
}

// ---- エネルギー、進化、にげる ----

/** 手札からエネルギーをつける(1 番に 1 回)。「手札からつけたとき」の効果(テレパス超エネルギー)を続けて実行する。 */
export function attachEnergyFromHandToPokemon(
  context: EffectContext,
  energy: Card,
  target: PokemonInPlay
): void {
  context.state.attachEnergyFromHand(energy, target);
  resolveAttachedFromHandTriggers(context, energy, target);
}

/**
 * 手札の進化ポケモンで、場のポケモンを今進化させられるか。基本ルール(最初の番、出したばかりの番、進化前の名前)に加え、
 * 進化前の名前が違っても進化させられる効果(イーブイex の「にじいろDNA」)を見る。
 */
export function canEvolvePokemonFromHand(
  context: EffectContext,
  target: PokemonInPlay,
  card: Card
): boolean {
  const { state } = context;
  return (
    card.evolvesFrom !== undefined &&
    state.hand.includes(card) &&
    (state.canEvolve(target, card) ||
      (state.canEvolveThisTurn(target) &&
        findEvolutionNameAllowedByEffect(state, target, card) !== undefined) ||
      canEvolveFreshPokemonByEffect(state, target, card))
  );
}

/** 出したばかりのポケモンを、進化させられる効果(活力の森)で進化させられるか。最初の自分の番は除く。 */
function canEvolveFreshPokemonByEffect(
  state: GameState,
  target: PokemonInPlay,
  card: Card
): boolean {
  return (
    state.turn >= 2 &&
    target.isFresh(state.turn) &&
    card.evolvesFrom === target.name &&
    isFreshEvolutionAllowedByEffect(state, target, card)
  );
}

export function evolvePokemonFromHand(
  context: EffectContext,
  target: PokemonInPlay,
  card: Card
): void {
  if (!canEvolvePokemonFromHand(context, target, card)) {
    throw new IllegalMove(`${target.name} を ${card.name} に進化させられない`);
  }
  const { state } = context;
  const asIfNamed = state.canEvolve(target, card)
    ? undefined
    : findEvolutionNameAllowedByEffect(state, target, card);
  const ignoreFreshness = canEvolveFreshPokemonByEffect(state, target, card);
  state.evolve(
    target,
    card,
    asIfNamed === undefined
      ? { from: "hand", ignoreFreshness }
      : { asIfNamed, from: "hand", ignoreFreshness }
  );
  resolveAbilityTriggers(context, target, "triggeredWhenEvolvedFromHand");
}

function sumEnergyUnits(
  state: GameState,
  pokemon: PokemonInPlay,
  energies: readonly Card[]
): number {
  return energies.reduce(
    (total, energy) =>
      total +
      toEnergyUnits(resolveEnergyProvision(state, pokemon, energy)).length,
    0
  );
}

/**
 * にげる。トラッシュするエネルギーは、にげるエネルギーの数に足り、どの 1 枚を除いても足りなくなる組にする
 * (1 枚で 3 個ぶんとして働くエネルギーのように、ちょうどにならない組は許す)。
 */
export function retreatActive(
  context: EffectContext,
  benchPokemon: PokemonInPlay,
  energiesToDiscard: readonly Card[]
): void {
  const { state } = context;
  const { active } = state;
  if (active === undefined) {
    throw new IllegalMove("バトル場にポケモンがいない");
  }
  const cost = calculateRetreatCost(state, active);
  const paid = sumEnergyUnits(state, active, energiesToDiscard);
  const isMinimal = energiesToDiscard.every(
    (energy) => paid - sumEnergyUnits(state, active, [energy]) < cost
  );
  if (paid < cost || !isMinimal) {
    throw new IllegalMove(
      `にげるエネルギー ${cost} 個に対して ${paid} 個ぶんをトラッシュしようとした`
    );
  }
  state.retreat(benchPokemon, energiesToDiscard);
}

// ---- ワザ ----

/**
 * バトルポケモンが今使えるワザ(エネルギーが足り、先攻の最初の番ではなく、効果の使える条件を満たすもの)。
 * バトルポケモンが、前の自分の番に使ったワザの効果でこの番にワザを使えないときは空を返す(見るのはワザを使うバトル
 * ポケモンの turnUnableToAttack だけで、ワザを持っているベンチのポケモンのものは見ない)。
 * この番にワザを 1 回使ったあとは、1 回目を使ったポケモンがバトル場に残っていて、2 回目を使える効果(「おまつりおんど」)が
 * あるときだけ、2 回目に使えるワザを返す。勝敗が決まった後は空を返す。
 */
export function listUsableAttacksOfActive(
  context: EffectContext
): UsableAttack[] {
  const { state } = context;
  const { active } = state;
  if (
    active === undefined ||
    !state.canAttack() ||
    state.decision !== undefined ||
    active.turnUnableToAttack === state.turn
  ) {
    return [];
  }
  if (
    state.attacks.has(state.turn) &&
    (state.hasUsedSecondAttack || state.firstAttackerThisTurn !== active)
  ) {
    return [];
  }
  const source: EffectSource = { card: active.card, pokemon: active };
  const { candidates, units } = listAttackCandidatesWithCosts(state, active);
  return candidates
    .filter(
      ({ cost, usable: { attack } }) =>
        canPayCost(cost, units) &&
        (attack.effect === undefined ||
          areConditionsMet(state, attack.effect.useConditions, source))
    )
    .map(({ usable }) => usable);
}

/**
 * 使えるワザの一覧の 2 つの候補が、同じワザを同じ経路で使うものか。名前だけでは、ヤドキングの「ひらめきチャレンジ」で
 * 山札の上のヤドキングの「ちょうねんりき」を使う候補と、自身の「ちょうねんりき」を直接使う候補を区別できない。
 */
function isSameUsableAttack(left: UsableAttack, right: UsableAttack): boolean {
  return (
    left.attack.name === right.attack.name &&
    left.owner === right.owner &&
    left.usedAs?.name === right.usedAs?.name &&
    left.discardsDeckTopFirst === right.discardsDeckTopFirst
  );
}

interface EnergyToDiscard {
  readonly energy: Card;
  readonly pokemon: PokemonInPlay;
}

/**
 * トラッシュしたエネルギーの枚数でダメージが決まるワザ(メガリザードンXex の「インフェルノX」。カードの記録 048353)で、
 * トラッシュするエネルギーを選ばせる。ほかの形のワザでは undefined。先にポケモンを 0 匹以上選び、選んだポケモンごとに
 * エネルギーを 0 枚以上選ぶ。エネルギーだけを選ばせないのは、同じカードは同じ参照を枚数分並べて表しており、どのポケモンの
 * 1 枚か決まらないため(effect-operations.ts の moveChosenEnergies と同じ)。1 枚も選ばなくてよい(同じ記録の裁定のデータ)。
 */
function chooseEnergiesToDiscardForDamage(
  context: EffectContext,
  attack: Attack,
  label: string
): EnergyToDiscard[] | undefined {
  const { damage } = attack;
  if (damage.kind !== "perEnergyDiscardedFromOwnPokemon") {
    return undefined;
  }
  const holders = listOwnEnergiesWorkingAsTypes(
    context.state,
    damage.energyTypes
  );
  const chosenPokemon = choosePokemonUpTo(
    context,
    holders.map(({ pokemon }) => pokemon),
    holders.length,
    `${label}: エネルギーをトラッシュするポケモン`
  );
  const chosenHolders = holders.filter(({ pokemon }) =>
    chosenPokemon.includes(pokemon)
  );
  const chosen: EnergyToDiscard[] = [];
  for (const [index, { energies, pokemon }] of chosenHolders.entries()) {
    const laterHolders = chosenHolders.slice(index + 1).map((later) => ({
      choosableCount: later.energies.length,
      pokemon: later.pokemon,
    }));
    const chosenOfPokemon = chooseCards(context, {
      candidates: energies,
      discardsForDamage: {
        choosableLater: laterHolders.reduce(
          (total, { choosableCount }) => total + choosableCount,
          0
        ),
        chosenSoFar: chosen.length,
        damagePerCard: damage.unit,
        holder: pokemon,
        laterHolders,
      },
      maxCount: energies.length,
      minCount: 0,
      purpose: `${label}: ${pokemon.name} からトラッシュするエネルギー`,
    });
    chosen.push(...chosenOfPokemon.map((energy) => ({ energy, pokemon })));
  }
  return chosen;
}

/**
 * バトルポケモンでワザを使う。記録の規則で求めたダメージを相手のバトル場のダメージに足してから、効果の翻訳を実行する。
 * ダメージを効果より先に足すのは、カードテキストがダメージ、効果の順に書かれ、効果がダメージの数え方を変える記録が
 * 無いため(docs/solo-play-simulator-design.md「対戦風の一人回し」)。トラッシュしたエネルギーの枚数でダメージが決まる
 * ワザは、トラッシュするエネルギーを選ばせてから、選んだ枚数のダメージを足し、その後でトラッシュする(ダメージは
 * トラッシュする前に求める。カードの記録 048353 の裁定のデータ)。使うワザは、使えるワザの一覧
 * (listUsableAttacksOfActive)の候補の 1 つで受け取る。
 */
export function useAttack(context: EffectContext, chosen: UsableAttack): void {
  const { state } = context;
  const { active } = state;
  const usable = listUsableAttacksOfActive(context).find((candidate) =>
    isSameUsableAttack(candidate, chosen)
  );
  const attackName =
    chosen.usedAs === undefined
      ? chosen.attack.name
      : `${chosen.usedAs.name}(${chosen.attack.name})`;
  if (active === undefined || usable === undefined) {
    throw new IllegalMove(`ワザ ${attackName} は今使えない`);
  }
  state.observePokemonAction?.("attacks", active.card);
  if (state.attacks.has(state.turn)) {
    state.hasUsedSecondAttack = true;
    state.record(`${active.name} が 2 回目のワザ ${attackName} を使う`);
  } else {
    state.attacks.set(state.turn, usable.attack.name);
    state.firstAttackerThisTurn = active;
    state.record(`${active.name} がワザ ${attackName} を使う`);
  }
  if (usable.discardsDeckTopFirst) {
    state.discardFromDeckTop(1);
  }
  const energiesToDiscard = chooseEnergiesToDiscardForDamage(
    context,
    usable.attack,
    attackName
  );
  const damage = calculateAttackDamage(
    state,
    active,
    usable.attack,
    usable.attack.damage.kind === "perHeadsUntilTails"
      ? countHeadsUntilTails(state, attackName)
      : energiesToDiscard?.length
  );
  if (damage !== undefined) {
    addDamageToOpponentField(state, "active", damage, attackName);
  }
  if (energiesToDiscard !== undefined) {
    for (const { energy, pokemon } of energiesToDiscard) {
      state.discardAttachedEnergy(pokemon, energy);
    }
    state.record(
      `${attackName}: エネルギー ${energiesToDiscard.length} 枚をトラッシュ(${energiesToDiscard.map(({ energy, pokemon }) => `${pokemon.name} の ${energy.name}`).join("、")})`
    );
  }
  const { effect } = usable.attack;
  if (effect !== undefined) {
    runEffect(
      context,
      effect,
      { card: active.card, pokemon: active },
      attackName
    );
  }
}

/** 自分の番の終わりに自動で起きる効果(イグニッションエネルギーのトラッシュ)を実行する。 */
export function resolveEndOfTurnTriggers(context: EffectContext): void {
  for (const pokemon of context.state.listPokemonInPlay()) {
    for (const energy of [...pokemon.energies]) {
      for (const cardEffect of findCardEffects(
        energy,
        "triggeredAtEndOfOwnTurn"
      )) {
        const source: EffectSource = { card: energy, pokemon };
        if (
          areConditionsMet(
            context.state,
            cardEffect.effect.useConditions,
            source
          )
        ) {
          runEffect(
            context,
            cardEffect.effect,
            source,
            `番の終わり ${energy.name}`
          );
        }
      }
    }
  }
}
