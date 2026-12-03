/**
 * 手を選ぶエージェントに返す「次に選ぶ場面」の文章(Issue 85 の決定事項「返す場面」)。何を選ぶかと、対戦の状況のうち
 * プレイヤーに見えるものを Markdown の行にする。
 *
 * 山札の並びは書かない。山札をすべて見る前は、サイドの中身も書かない。実際の対戦でプレイヤーに見えないものを見て選んだ
 * 手では、手の質を確かめられないため。
 */

import { calculateOpponentAttackDamage } from "./battle-style-solo-play-rules.ts";
import type { Card } from "./cards.ts";
import type {
  PendingChoice,
  PendingChoiceKind,
  PendingChoiceOption,
} from "./chosen-moves-replay.ts";
import { calculateMaxHp } from "./continuous-effects.ts";
import {
  compareCardIds,
  type GameState,
  type PokemonInPlay,
  PRIZE_COUNT,
} from "./state.ts";
import { summarizeNames } from "./turn-start-recording.ts";

const NOTHING = "なし";

const PENDING_CHOICE_KIND_LABELS: Readonly<Record<PendingChoiceKind, string>> =
  {
    activeAtSetup: "対戦の準備でバトル場に出すたねポケモン",
    attack: "使うワザ",
    benchAtSetup: "対戦の準備でベンチに出すたねポケモン",
    cards: "効果の中のカードの選択",
    opponentFieldPosition: "足す先",
    optionalEffect: "効果を起こすか",
    pokemon: "効果の中のポケモンの選択",
    pokemonToPromote: "きぜつした後に出すベンチポケモン",
    turnAction: "番の中の行動",
  };

function describeCountRange({ maxCount, minCount }: PendingChoice): string {
  return minCount === maxCount ? `${minCount}` : `${minCount}〜${maxCount}`;
}

function describeOption(
  { choosableCount, label }: PendingChoiceOption,
  index: number
): string {
  const repeating =
    choosableCount >= 2 ? `(同じ番号を ${choosableCount} 回まで選べる)` : "";
  return `${index + 1}. ${label}${repeating}`;
}

/** 何を選ぶ場面か(選択の種類、目的、選ぶ数、そのほかの情報)と、番号つきの選べる手の一覧を、Markdown の行にする。 */
export function formatPendingChoiceLines(
  pendingChoice: PendingChoice
): string[] {
  return [
    "## 選ぶこと",
    "",
    `- 種類: ${PENDING_CHOICE_KIND_LABELS[pendingChoice.kind]}`,
    `- 目的: ${pendingChoice.purpose}`,
    `- 選ぶ数: ${describeCountRange(pendingChoice)}`,
    ...pendingChoice.notes.map((note) => `- そのほかの情報: ${note}`),
    "",
    "## 選べる手",
    "",
    ...pendingChoice.options.map(describeOption),
  ];
}

/** 同じ名前を「名前×枚数」にまとめる。1 枚も無ければ「なし」。 */
function summarizeCardNames(cards: readonly Card[]): string {
  return cards.length === 0
    ? NOTHING
    : summarizeNames(cards.map((card) => card.name));
}

/** カード ID の昇順に並べてから、名前ごとの枚数にまとめる。もとの並び(山札の並び)を文章に出さないために使う。 */
function summarizeCardNamesByCardId(cards: readonly Card[]): string {
  return summarizeCardNames([...cards].sort(compareCardIds));
}

function describeTurn(state: GameState): string {
  if (state.turn === 0) {
    return "対戦の準備";
  }
  return state.turnOwner === "opponent"
    ? `相手の ${state.opponentTurnCount} 回目の番`
    : `自分の ${state.turn} 回目の番(相手の番は ${state.opponentTurnCount} 回終わっている)`;
}

function describePokemon(state: GameState, pokemon: PokemonInPlay): string {
  return `${pokemon.name}(最大 HP ${calculateMaxHp(state, pokemon)}、ダメージ ${pokemon.damage}、エネルギー ${summarizeCardNames(pokemon.energies)}、ポケモンのどうぐ ${pokemon.tool?.name ?? NOTHING})`;
}

function listOwnFieldLines(state: GameState): string[] {
  return [
    `- 自分のバトル場: ${state.active === undefined ? NOTHING : describePokemon(state, state.active)}`,
    ...(state.bench.length === 0
      ? [`- 自分のベンチ: ${NOTHING}`]
      : state.bench.map(
          (pokemon, index) =>
            `- 自分のベンチ ${index + 1}: ${describePokemon(state, pokemon)}`
        )),
  ];
}

/** 山札の上の、何のカードか分かっているカード(山札の上から見たカードか、自分の効果で山札の上に置いたカード)の行。 */
function listKnownDeckTopLines(state: GameState): string[] {
  if (state.knownDeckTopCount === 0) {
    return [];
  }
  const knownCards = state.deck.slice(0, state.knownDeckTopCount);
  return [
    `- 山札の上の、何のカードか分かっているカード ${knownCards.length} 枚(上から順): ${knownCards.map((card) => `${card.name}(${card.cardId})`).join("、")}`,
  ];
}

function describeOwnRemainingPrizes(state: GameState): string {
  // 対戦の準備では、バトル場とベンチを選んだ後にサイドを置く
  return state.turn === 0
    ? `自分 ${PRIZE_COUNT} 枚(対戦の準備の後に、山札の上から置く。今の山札の枚数は、サイドになるカードを含む)`
    : `自分 ${state.prizes.length} 枚`;
}

function describeWhetherDone(isDone: boolean): string {
  return isDone ? "済み" : "まだ";
}

function listDoneInTurnLines(state: GameState): string[] {
  if (state.turn === 0 || state.turnOwner !== "self") {
    return [];
  }
  return [
    `- この番に済ませたこと: 手札からエネルギーをつけた(${describeWhetherDone(state.hasAttachedEnergy)})、サポートを使った(${describeWhetherDone(state.hasUsedSupporter)})、にげた(${describeWhetherDone(state.hasRetreated)})`,
  ];
}

/**
 * 山札のうち何のカードか分かっていない部分と、サイドの行。山札をすべて見る前は、どちらにあるかがプレイヤーに分からない
 * ので、合わせて名前ごとの枚数だけを書く。すべて見た後は、山札とサイドを分けて書く。
 */
function listUnseenCardLines(state: GameState): string[] {
  const unknownDeckCards = state.deck.slice(state.knownDeckTopCount);
  if (!state.knowsPrizeContents) {
    const unseenCards = [...unknownDeckCards, ...state.prizes];
    return [
      `- 見えていないカード(山札とサイドを合わせて ${unseenCards.length} 枚。どちらにあるかは分からない。山札の上の、何のカードか分かっているカードは含まない): ${summarizeCardNamesByCardId(unseenCards)}`,
    ];
  }
  return [
    `- 山札にあるカード ${unknownDeckCards.length} 枚(並びは分からない。山札の上の、何のカードか分かっているカードは含まない): ${summarizeCardNamesByCardId(unknownDeckCards)}`,
    `- サイドにあるカード ${state.prizes.length} 枚: ${summarizeCardNamesByCardId(state.prizes)}`,
  ];
}

/**
 * 対戦の状況のうち、プレイヤーに見えるものを Markdown の行にする。山札の並びは書かない。山札をすべて見る前は、
 * サイドの中身も書かない(Issue 85 の決定事項「返す場面」)。
 */
export function formatVisibleSituationLines(state: GameState): string[] {
  return [
    "## 対戦の状況",
    "",
    `- 先攻・後攻: ${state.wentFirst ? "先攻" : "後攻"}`,
    `- 番: ${describeTurn(state)}`,
    ...listOwnFieldLines(state),
    `- 手札 ${state.hand.length} 枚: ${summarizeCardNames(state.hand)}`,
    `- トラッシュ ${state.discard.length} 枚: ${summarizeCardNames(state.discard)}`,
    `- スタジアム: ${state.stadium?.name ?? NOTHING}`,
    `- 山札 ${state.deck.length} 枚`,
    ...listKnownDeckTopLines(state),
    `- サイドの残り: ${describeOwnRemainingPrizes(state)}、相手 ${state.opponentRemainingPrizeCount} 枚`,
    `- 相手のバトル場のダメージ ${state.opponentFieldDamage.active}、相手のベンチのダメージ ${state.opponentFieldDamage.bench}`,
    `- 次の相手の攻撃のダメージ: ${calculateOpponentAttackDamage(state.opponentTurnCount + 1)}`,
    ...listDoneInTurnLines(state),
    ...listUnseenCardLines(state),
  ];
}
