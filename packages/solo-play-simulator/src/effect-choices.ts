/**
 * 効果の中の選択(どれを、いくつ、誰に、使うかどうか)の問い合わせ口。GLOSSARY.md「プレイングの判断基準」の一部で、
 * 記法では決めない。選ばれた結果は候補と枚数の範囲に収まっているかを検査し、外れていれば IllegalMove を投げる。
 */

import type { Effect, FieldPosition } from "./card-record-schema.ts";
import type { Card } from "./cards.ts";
import { type GameState, IllegalMove, type PokemonInPlay } from "./state.ts";

export interface CardChoiceRequest {
  readonly candidates: readonly Card[];
  /**
   * 同じ効果の、この後の選択で候補になるカード(山札から、たねポケモン・1 進化・2 進化を順に選ぶ効果など)。選ぶ側が、後の
   * 選択で加えられるカードと組になるカードを選べるようにする。後の選択に候補が無い依頼には付けない。
   */
  readonly candidatesOfLaterChoices?: readonly Card[];
  /**
   * トラッシュした枚数でワザのダメージが決まる選択(メガリザードンXex の「インフェルノX」。カードの記録 048353)。ポケモンごとに
   * 分けて問い合わせるので、このワザでここまでに選んだ枚数(chosenSoFar)と、この後のポケモンから選べる枚数
   * (choosableLater)、1 枚あたりのダメージ(damagePerCard)を渡す。選ぶ側が、取れるサイドが増えない分を残せるようにする。
   * 候補のエネルギーがついているポケモン(holder)と、この後に問い合わせるポケモンごとの選べる枚数(laterHolders)も渡す。
   * 選ぶ側が、どのポケモンのエネルギーを残すかを決められるようにする。
   */
  readonly discardsForDamage?: {
    readonly choosableLater: number;
    readonly chosenSoFar: number;
    readonly damagePerCard: number;
    readonly holder: PokemonInPlay;
    readonly laterHolders: readonly {
      readonly choosableCount: number;
      readonly pokemon: PokemonInPlay;
    }[];
  };
  /**
   * 山札を探した選択は true、上から見たカードの中での選択は "top"。探索で残りの山札とサイドを混ぜ直せるかを区別する
   * (選ぶ候補が山札から消えないようにする)。
   */
  readonly fromDeck?: true | "top";
  /**
   * 選んだカードを失う選択で、候補がどこにあるか(手札からトラッシュする、ポケモンについているエネルギーをトラッシュする)。
   * 選ぶ側が、失ってよいカードから選べるようにする。失わない選択には付けない。
   */
  readonly losesChosenFrom?: "hand" | "attachedEnergies";
  readonly maxCount: number;
  readonly minCount: number;
  /** 選んだエネルギーのタイプがすべて違う必要がある(アカマツ)。 */
  readonly mustHaveDistinctTypes?: boolean;
  /** 何のための選択か。人が履歴を読むためのもので、判定には使わない。 */
  readonly purpose: string;
}

/**
 * 選んだポケモンに何が起きるか。energyRecipient はエネルギーをつける先、newActive はバトル場に出るポケモン、
 * returnedToHand は、ついているカードごと手札に戻るポケモン。選ぶ側が、起きることに合うポケモンから選べるようにする。
 * ほかの選択(つけ替える元など)には付けない。
 */
export type PokemonChoiceRole =
  | "energyRecipient"
  | "newActive"
  | "returnedToHand";

export interface PokemonChoiceRequest {
  readonly candidates: readonly PokemonInPlay[];
  readonly maxCount: number;
  readonly minCount: number;
  readonly purpose: string;
  readonly role?: PokemonChoiceRole;
}

export interface OpponentFieldPositionChoiceRequest {
  /** 足す先の候補。記録の opponentPositions の並び。2 つのときだけ問い合わせる。 */
  readonly candidates: readonly FieldPosition[];
  readonly purpose: string;
}

/** 効果の中の選択。探索(search-policy.ts)と、手を選ばない手順(action-list-playing-policies.ts)が実装する。 */
export interface EffectChoices {
  chooseCards: (
    state: GameState,
    request: CardChoiceRequest
  ) => readonly Card[];
  /**
   * 相手のポケモン 1 匹を選んでダメカンをのせる効果で、相手のバトル場のダメージと相手のベンチのダメージのどちらに全量を
   * 足すか(docs/solo-play-simulator-design.md「相手の場のダメージとサイド」)。
   */
  chooseOpponentFieldPositionForDamage: (
    state: GameState,
    request: OpponentFieldPositionChoiceRequest
  ) => FieldPosition;
  choosePokemon: (
    state: GameState,
    request: PokemonChoiceRequest
  ) => readonly PokemonInPlay[];
  /**
   * バトルポケモンがきぜつした後に、バトル場に出すベンチポケモン(candidates は今のベンチ。1 匹以上)。
   * 効果の中の選択ではないがここに置くのは、自分の番の効果できぜつしたときも効果の実行の中から問い合わせるため。
   */
  choosePokemonToPromoteAfterKnockOut: (
    state: GameState,
    candidates: readonly PokemonInPlay[]
  ) => PokemonInPlay;
  /** 「のぞむなら」の効果や、使うかを選べるきっかけの効果を起こすか。 */
  choosesToApplyOptionalEffect: (
    state: GameState,
    purpose: string,
    effect?: Effect
  ) => boolean;
}

export interface EffectContext {
  readonly choices: EffectChoices;
  readonly state: GameState;
}

/** 同じ参照のものを数える。Map の並びは、最初に出てきた順。 */
export function countByReference<T>(items: readonly T[]): Map<T, number> {
  const counts = new Map<T, number>();
  for (const item of items) {
    counts.set(item, (counts.get(item) ?? 0) + 1);
  }
  return counts;
}

/** 選ばれたものが候補の中にあり(同じ参照は候補にある数まで)、枚数が範囲に収まっているか。 */
function validateChosen<T>(
  request: {
    readonly candidates: readonly T[];
    readonly maxCount: number;
    readonly minCount: number;
    readonly purpose: string;
  },
  chosen: readonly T[]
): void {
  if (chosen.length < request.minCount || chosen.length > request.maxCount) {
    throw new IllegalMove(
      `${request.purpose}: ${request.minCount}〜${request.maxCount} 個を選ぶところ ${chosen.length} 個を選んだ`
    );
  }
  const available = countByReference(request.candidates);
  for (const [item, count] of countByReference(chosen)) {
    if ((available.get(item) ?? 0) < count) {
      throw new IllegalMove(`${request.purpose}: 候補に無いものを選んだ`);
    }
  }
}

function listProvidedTypeOrName(card: Card): string {
  return card.provision?.kind === "type" ? card.provision.type : card.name;
}

/** 選んだエネルギーのタイプがすべて違うか(アカマツ)。 */
export function hasDistinctProvidedTypes(cards: readonly Card[]): boolean {
  const types = cards.map(listProvidedTypeOrName);
  return new Set(types).size === types.length;
}

export function chooseCards(
  context: EffectContext,
  request: CardChoiceRequest
): readonly Card[] {
  if (request.fromDeck) {
    context.state.noteUncertainOutcome();
  }
  if (request.fromDeck === true) {
    context.state.noteWholeDeckSeen();
  }
  if (request.maxCount === 0) {
    return [];
  }
  const chosen = context.choices.chooseCards(context.state, request);
  validateChosen(request, chosen);
  if (request.mustHaveDistinctTypes && !hasDistinctProvidedTypes(chosen)) {
    throw new IllegalMove(`${request.purpose}: 同じタイプを 2 枚選んだ`);
  }
  return chosen;
}

/**
 * 候補から min〜max 枚を選ぶ。候補が足りないときは、ある分までに範囲を縮める。candidatesFrom は候補の置き場所で、
 * 山札全体を探したときは "deck"、上から見たときは "deckTop" を渡す。
 */
export function chooseCardsWithin(
  context: EffectContext,
  candidates: readonly Card[],
  counts: { readonly maxCount: number; readonly minCount: number },
  purpose: string,
  candidatesFrom?: "deck" | "deckTop"
): readonly Card[] {
  return chooseCards(context, {
    candidates,
    ...(candidatesFrom === undefined
      ? {}
      : { fromDeck: candidatesFrom === "deck" ? true : "top" }),
    maxCount: Math.min(counts.maxCount, candidates.length),
    minCount: Math.min(counts.minCount, candidates.length),
    purpose,
  });
}

/** 手札からトラッシュするカードを、候補から min〜max 枚選ぶ。候補が足りないときは、ある分までに範囲を縮める。 */
export function chooseHandCardsToDiscard(
  context: EffectContext,
  candidates: readonly Card[],
  counts: { readonly maxCount: number; readonly minCount: number },
  purpose: string
): readonly Card[] {
  return chooseCards(context, {
    candidates,
    losesChosenFrom: "hand",
    maxCount: Math.min(counts.maxCount, candidates.length),
    minCount: Math.min(counts.minCount, candidates.length),
    purpose,
  });
}

/** 候補から 0〜maxCount 匹を選ぶ。候補が足りないときは、ある分までに範囲を縮める。 */
export function choosePokemonUpTo(
  context: EffectContext,
  candidates: readonly PokemonInPlay[],
  maxCount: number,
  purpose: string,
  role?: PokemonChoiceRole
): readonly PokemonInPlay[] {
  if (candidates.length === 0) {
    return [];
  }
  const request = {
    candidates,
    maxCount: Math.min(maxCount, candidates.length),
    minCount: 0,
    purpose,
    ...(role === undefined ? {} : { role }),
  };
  const chosen = context.choices.choosePokemon(context.state, request);
  validateChosen(request, chosen);
  return chosen;
}

/** 候補が 1 つでもあれば必ず 1 匹を選ぶ。候補が無ければ undefined。 */
export function chooseOnePokemon(
  context: EffectContext,
  candidates: readonly PokemonInPlay[],
  purpose: string,
  role?: PokemonChoiceRole
): PokemonInPlay | undefined {
  if (candidates.length === 0) {
    return undefined;
  }
  const request = {
    candidates,
    maxCount: 1,
    minCount: 1,
    purpose,
    ...(role === undefined ? {} : { role }),
  };
  const chosen = context.choices.choosePokemon(context.state, request);
  validateChosen(request, chosen);
  return chosen[0];
}

/** きぜつした後にバトル場に出すベンチポケモンを問い合わせる。返ったポケモンが候補に無ければ IllegalMove を投げる。 */
export function chooseOnePokemonToPromote(
  context: EffectContext,
  candidates: readonly PokemonInPlay[]
): PokemonInPlay {
  const chosen = context.choices.choosePokemonToPromoteAfterKnockOut(
    context.state,
    candidates
  );
  if (!candidates.includes(chosen)) {
    throw new IllegalMove(
      "きぜつした後にバトル場に出すベンチポケモン: 候補に無いものを選んだ"
    );
  }
  return chosen;
}

/**
 * 足す先を決める。候補が 1 つならそれに決め、問い合わせない(ファントムダイブの ["bench"])。返った足す先が候補に無ければ
 * IllegalMove を投げる。
 */
export function resolveOpponentFieldPositionForDamage(
  context: EffectContext,
  candidates: readonly FieldPosition[],
  purpose: string
): FieldPosition {
  const [first] = candidates;
  if (candidates.length === 1 && first !== undefined) {
    return first;
  }
  const chosen = context.choices.chooseOpponentFieldPositionForDamage(
    context.state,
    { candidates, purpose }
  );
  if (!candidates.includes(chosen)) {
    throw new IllegalMove(`${purpose}: 候補に無い足す先を選んだ`);
  }
  return chosen;
}

/** タイプの違うエネルギーを選ぶ求め(アカマツ)では、同じタイプの 2 枚目以降を候補から外す。 */
function listCandidatesToChoose(request: CardChoiceRequest): readonly Card[] {
  if (!request.mustHaveDistinctTypes) {
    return request.candidates;
  }
  const seenTypes = new Set<string>();
  return request.candidates.filter((card) => {
    const type = listProvidedTypeOrName(card);
    if (seenTypes.has(type)) {
      return false;
    }
    seenTypes.add(type);
    return true;
  });
}

/**
 * 候補の先頭から選べるだけ選び、「のぞむなら」の効果は必ず起こす。きぜつした後はベンチの先頭を出し、相手の場のダメージ
 * の足す先も候補の先頭にする。テストの固定の手順と、探索が 1 つの選択を試した後の残りの選択に使う。
 */
export const firstCandidateChoices: EffectChoices = {
  chooseCards: (_state, request) =>
    listCandidatesToChoose(request).slice(0, request.maxCount),
  chooseOpponentFieldPositionForDamage: (_state, { candidates: [first] }) => {
    if (first === undefined) {
      throw new Error("足す先の候補が無い");
    }
    return first;
  },
  choosePokemon: (_state, request) =>
    request.candidates.slice(0, request.maxCount),
  choosePokemonToPromoteAfterKnockOut: (_state, [first]) => {
    if (first === undefined) {
      throw new Error("きぜつした後にバトル場に出すベンチポケモンの候補が無い");
    }
    return first;
  },
  choosesToApplyOptionalEffect: () => true,
};
