/**
 * 探索によるプレイングの判断基準。候補の手ごとに、見えていないカードを混ぜ直した複製の上で手を行い、その先を決まった方法で
 * 進めて 1 回の試しの点数を出し、決まった回数の平均がいちばん高い手を選ぶ。先の進め方は試しの点数を出す関数(TrialScorer)
 * が決める(試し回し、学習した場の評価)。
 *
 * - 番の中は、今できる行動の一覧の行動と「番を終える」を、それぞれ同じ回数だけ試して比べる
 * - ワザは、使えるワザの一覧の各候補と「使わない」を試す。先はサイドの判定と相手の番まで進めて点数を出す
 * - 効果の中の選択(何を捨て、何を探すか)は、行動の前の状態を複製してそこまでの選択を再生し、候補を 1 つ入れて
 *   効果を最後まで行ってから点数を出す。効果の実行(runEffect)は途中で止めて再開できないため
 * - 相手の番にバトルポケモンがきぜつした後に出すベンチポケモンも、候補ごとに試して選ぶ
 * - 探索は山札の順とサイドの中身を知らない。複製で先を試すときは、見えていないカードを混ぜ直し、実際の対戦とは
 *   別の乱数に差し替えてから試す
 */

import { takePrizesForOpponentFieldDamage } from "./battle-style-solo-play-rules.ts";
import {
  listUsableAttacksOfActive,
  resolveEndOfTurnTriggers,
  useAttack,
} from "./card-effects.ts";
import type { Effect, FieldPosition } from "./card-record-schema.ts";
import type { Card } from "./cards.ts";
import type { UsableAttack } from "./continuous-effects.ts";
import {
  type CardChoiceRequest,
  type EffectChoices,
  type EffectContext,
  firstCandidateChoices,
  hasDistinctProvidedTypes,
  type OpponentFieldPositionChoiceRequest,
  type PokemonChoiceRequest,
} from "./effect-choices.ts";
import { energiesForNextAttack } from "./energies-for-next-attack.ts";
import {
  type BattleStyleSoloPlayResumePoint,
  type PlayingPolicy,
  placeBenchAtSetup,
} from "./engine.ts";
import {
  listAvailableActions,
  type PlayerAction,
  performAction,
} from "./player-actions.ts";
import { derivePolicySeed, SeededRandom } from "./random.ts";
import {
  BENCH_LIMIT,
  type GameState,
  type PokemonInPlay,
  type RandomSource,
} from "./state.ts";

/** 探索が数えた仕事の量。1 回の対戦あたりの複製と試しの回数を記録するために持つ。 */
export interface SearchStatistics {
  /** 状態を複製した回数。 */
  clones: number;
  /** 試しの点数を出した回数。 */
  trialScores: number;
}

/** 1 回の試しの点数。 */
export interface TrialScore {
  /** 自分が取ったサイドの枚数から、相手が取ったサイドの枚数を引いた値。 */
  readonly prizeDifference: number;
  /**
   * 平均する前の、種ごとの winRate。候補どうしは同じ並びの種で試すので、同じ位置の値どうしを比べられる。平均した点数に
   * だけ付く。
   */
  readonly samples?: readonly number[];
  /** 試し回しで勝てば 1、負ければ 0。学習した場の評価では、勝率の見積もり(0〜1)。 */
  readonly winRate: number;
}

export interface TrialScoringInput {
  /** state をどこから続けるか。 */
  readonly resumePoint: BattleStyleSoloPlayResumePoint;
  /** 点数を出す関数が乱数を使うときの種。同じ場面で比べる候補には同じ並びの種を渡す。 */
  readonly seed: number;
  /** 候補の手を行った後の、見えていないカードを混ぜ直した複製。点数を出す関数は書き換えてよい(使い捨て)。 */
  readonly state: GameState;
}

export type TrialScorer = (input: TrialScoringInput) => TrialScore;

/** 試した平均の勝率が並んだとき(差が EVALUATION_TOLERANCE 以下)に、何で比べるか。 */
export type TrialScoreTieBreak = "none" | "prizeDifference";

/**
 * 探索に渡す手がかり。候補を試した点数がいちばん良い候補と、手がかりが勧める候補の点数(winRate)の差が margin 以下なら、
 * 手がかりが勧める候補を選ぶ。差が margin を超えていても、種ごとの点数の差のばらつきに照らして確かと言えなければ、手がかりが勧める
 * 候補を選ぶ(isClearlyBetter)。試す回数が少ないと点数がぶれ、どれを選んでも変わらない候補の中から、ぶれで選ばれた手が
 * 並ぶため。差が margin を超えれば、探索が見つけた手を選ぶ(手がかりは禁止の決まりではない)。
 */
export interface SearchHint {
  /** 効果の中の選択と、きぜつした後にバトル場に出すベンチポケモン。 */
  readonly choices: EffectChoices;
  /** 対戦の準備でバトル場に出すたねポケモン。勧めるものが無ければ undefined。 */
  readonly chooseActiveAtSetup: (basics: readonly Card[]) => Card | undefined;
  /** 使うワザ。勧めるものが無ければ undefined。 */
  readonly chooseAttack: (context: EffectContext) => UsableAttack | undefined;
  /** 番の中の行動。勧めるものが無ければ undefined。 */
  readonly chooseTurnAction: (
    context: EffectContext
  ) => PlayerAction | undefined;
  /**
   * 対戦の準備でベンチに出さず、手札に持っておくたねポケモンか。真になるたねポケモンをベンチに出す組は、対戦の準備の
   * 候補から除く(バトル場に出す 1 匹には使わない)。省くと、どの組も候補にする。
   */
  readonly keepsInHandAtSetup?: (card: Card) => boolean;
  readonly margin: number;
  /**
   * 手がかりが勧めていないときに、番を終えるより確かに良いと分かるまで選ばない手か。手放すものがある手(番に 1 回の
   * 手札からのエネルギー、枚数の限られたカード、手札を山札に戻すカード)を、点数のぶれで選ばないために使う。省くと、
   * どの手も点数だけで選ぶ。
   */
  readonly needsClearGain?: (
    context: EffectContext,
    action: PlayerAction
  ) => boolean;
}

export interface SearchOptions {
  /** 探索が番の行動を終えると決めたとき、残っている手を選ぶ。 */
  readonly chooseBeforeEndingTurn?: (
    context: EffectContext
  ) => PlayerAction | undefined;
  /** 実際の場で先に行う手。行動するたびに、新しい場と手札で候補を選び直す。 */
  readonly chooseBeforeSearch?: (
    context: EffectContext
  ) => PlayerAction | undefined;
  /** 実際の場で比較する行動を選ぶ。次の行動では候補を再び列挙する。 */
  readonly filterTurnActions?: (
    context: EffectContext,
    actions: readonly PlayerAction[]
  ) => readonly PlayerAction[];
  /** 手がかり。省くと、いつも点数がいちばん良い候補を選ぶ。 */
  readonly hint?: SearchHint;
  /** 費用なしで山札を探せる効果では、手札に加えるカードを比べるところまで進む。 */
  readonly prefersOptionalDeckSearch?: true;
  readonly prepareWinningAttack?: (state: GameState) => number | undefined;
  /** 候補の手 1 つを何回試して平均するか(設定の「試す回数」)。 */
  readonly samplesPerCandidate: number;
  readonly scoreTrial: TrialScorer;
  /** 効果の中の選択を、候補を再生して試して選ぶか。偽なら候補の先頭から選ぶ。 */
  readonly searchesEffectChoices: boolean;
  /** 探索が使う乱数の種。実際の対戦の乱数とは別に持ち、探索が試した回数で実際の対戦の山札の順が変わらないようにする。 */
  readonly seed: number;
  readonly tieBreak: TrialScoreTieBreak;
}

export interface SearchPolicy extends PlayingPolicy {
  /**
   * 番の中の行動を実際の状態で行う。効果の中の選択は、行動の前の状態から再生して試して選ぶ(searchesEffectChoices が
   * 偽なら候補の先頭から)。番の中の手の並びを探す探索(turn-sequence-search-policy.ts)が、選んだ並びの最初の行動を
   * 行うときに使う。
   */
  readonly performTurnAction: (
    context: EffectContext,
    action: PlayerAction
  ) => void;
  readonly statistics: SearchStatistics;
}

/** 番の中で同じことを繰り返していないかの歯止め。1 つの番の行動はカードの枚数と番に 1 回の制限で有限になる。 */
const MAX_ACTIONS_PER_TURN = 100;

/** 点数の差がこれ以下なら同じとみなし、先に並んだ候補(番を終える、使わない、を含む)を選ぶ。 */
const EVALUATION_TOLERANCE = 1e-9;

/**
 * 2 つの試しの点数を比べる。left のほうが良ければ正、right のほうが良ければ負、同じとみなすなら 0。平均の勝率を比べ、
 * 差が EVALUATION_TOLERANCE 以下なら、tieBreak が "prizeDifference" のときだけ取ったサイドの差で比べる。
 */
export function compareTrialScores(
  left: TrialScore,
  right: TrialScore,
  tieBreak: TrialScoreTieBreak
): number {
  const winRateDifference = left.winRate - right.winRate;
  if (Math.abs(winRateDifference) > EVALUATION_TOLERANCE) {
    return winRateDifference;
  }
  if (tieBreak === "none") {
    return 0;
  }
  const prizeDifference = left.prizeDifference - right.prizeDifference;
  return Math.abs(prizeDifference) > EVALUATION_TOLERANCE ? prizeDifference : 0;
}

/** 候補のうち、手がかりが勧める候補の見分け方と、その候補を選ぶ点数の差の幅。 */
export interface HintedCandidate<T> {
  readonly isHinted: (candidate: T) => boolean;
  readonly margin: number;
  /**
   * 候補を、選ぶのに使っていない新しい種で試し直した点数。渡すと、手がかりが勧める候補を覆す前に、いちばん良く見えた候補と
   * 勧める候補をこれで試し直し、もう一度確かに良いときだけ覆す。
   */
  readonly rescore?: (candidate: T) => TrialScore;
}

/** 平均の差が、差の標準誤差の何倍を超えたら、確かな差とみなすか。 */
const CLEAR_DIFFERENCE_IN_STANDARD_ERRORS = 3;

/**
 * better の点数が other より確かに高いか。同じ種どうしの差の平均が、その標準誤差の CLEAR_DIFFERENCE_IN_STANDARD_ERRORS 倍を
 * 超えれば確かとみなす。試す回数が少ないと点数がぶれるので、平均の差だけでは、たまたま高く出た候補と見分けられない。
 * 種ごとの点数が無いか、数がそろわなければ、比べられないので確かとみなす。
 */
export function isClearlyBetter(
  better: TrialScore,
  other: TrialScore
): boolean {
  const { samples } = better;
  const otherSamples = other.samples;
  if (
    samples === undefined ||
    otherSamples === undefined ||
    samples.length !== otherSamples.length ||
    samples.length < 2
  ) {
    return true;
  }
  const differences = samples.map(
    (value, index) => value - (otherSamples[index] ?? 0)
  );
  const count = differences.length;
  const mean = differences.reduce((total, value) => total + value, 0) / count;
  const variance =
    differences.reduce((total, value) => total + (value - mean) ** 2, 0) /
    (count - 1);
  return (
    mean > CLEAR_DIFFERENCE_IN_STANDARD_ERRORS * Math.sqrt(variance / count)
  );
}

/**
 * 候補を並びの順に点数で比べ、いちばん良い候補を返す。点数が同じなら先に並んだ候補を残す。hinted を渡すと、いちばん良い
 * 候補が、手がかりが勧める候補より margin を超えて確かに良い(isBetterBeyondMargin)ときだけ、いちばん良い候補を返す。
 * そうでなければ、手がかりが勧める候補を返す。候補が多いと、同じ種で比べても、たまたま高く出た候補が 1 つは出る。
 * hinted.rescore があれば、いちばん良く見えた候補を新しい種で試し直し、もう一度確かに良いときだけ返す。
 */
export function pickBestCandidate<T>(
  candidates: readonly T[],
  scoreCandidate: (candidate: T) => TrialScore,
  tieBreak: TrialScoreTieBreak,
  hinted?: HintedCandidate<T>
): T {
  let best: { candidate: T; score: TrialScore } | undefined;
  let hintedScore: { candidate: T; score: TrialScore } | undefined;
  for (const candidate of candidates) {
    const score = scoreCandidate(candidate);
    if (
      best === undefined ||
      compareTrialScores(score, best.score, tieBreak) > 0
    ) {
      best = { candidate, score };
    }
    if (hintedScore === undefined && hinted?.isHinted(candidate)) {
      hintedScore = { candidate, score };
    }
  }
  if (best === undefined) {
    throw new Error("比べる候補が無い");
  }
  if (hinted === undefined || hintedScore === undefined) {
    return best.candidate;
  }
  const { margin, rescore } = hinted;
  const overridesHint =
    isBetterBeyondMargin(best.score, hintedScore.score, margin) &&
    (rescore === undefined ||
      isBetterBeyondMargin(
        rescore(best.candidate),
        rescore(hintedScore.candidate),
        margin
      ));
  return overridesHint ? best.candidate : hintedScore.candidate;
}

/** 試しの点数の平均。 */
function averageTrialScores(scores: readonly TrialScore[]): TrialScore {
  const count = Math.max(scores.length, 1);
  return {
    prizeDifference:
      scores.reduce((total, score) => total + score.prizeDifference, 0) / count,
    samples: scores.map((score) => score.winRate),
    winRate: scores.reduce((total, score) => total + score.winRate, 0) / count,
  };
}

/** 状態に対して行う 1 つの行動。複製した状態にも同じ行動を行えるよう、状態ではなく文脈を受け取る。 */
type ReplayableAction = (context: EffectContext) => void;

/** 行動を試した後の複製を、どこから続けるか。続ける前に複製に行うことがあれば、ここで行う。 */
type TrialContinuation = (state: GameState) => BattleStyleSoloPlayResumePoint;

/** 番の中の行動を試した後は、番の中の行動から続ける。 */
const continueTurnActions: TrialContinuation = () => "ownTurnActions";
/** 番を終えるとき、またはワザを使った後は、ワザを選ぶところから続ける(2 回目のワザを使える効果があれば続ける側が選ぶ)。 */
const continueFromAttack: TrialContinuation = () => "ownTurnAttack";
/**
 * ワザを使わないときは、番の終わりの効果とサイドの判定を行って相手の番から続ける(engine.ts の番の進行と同じ順)。
 * 番の終わりの効果の中の選択は候補の先頭から選ぶ。
 */
const continueWithoutAttack: TrialContinuation = (state) => {
  resolveEndOfTurnTriggers({ choices: firstCandidateChoices, state });
  takePrizesForOpponentFieldDamage(state);
  return "opponentTurn";
};

function doNothing(): void {
  // 「番を終える」と「使わない」は、複製に何もしない
}

/** 効果の中の選択の答え。候補は何番目かで持つ(複製では場のポケモンの参照が変わるため)。 */
type ChoiceAnswer =
  | { readonly indices: readonly number[]; readonly kind: "cards" }
  | { readonly indices: readonly number[]; readonly kind: "pokemon" }
  | {
      readonly applies: boolean;
      readonly kind: "optional";
      readonly looksForAttackEnergy?: boolean;
    }
  | {
      readonly kind: "opponentFieldPosition";
      readonly position: FieldPosition;
    };

type ChoiceRequest =
  | { readonly kind: "cards"; readonly request: CardChoiceRequest }
  | { readonly kind: "pokemon"; readonly request: PokemonChoiceRequest }
  | { readonly kind: "optional" }
  | {
      readonly kind: "opponentFieldPosition";
      readonly request: OpponentFieldPositionChoiceRequest;
    };

const cardKeys = new WeakMap<Card, number>();
let nextCardKey = 0;

/** カードの参照ごとの番号。同じ行動かを見分ける鍵を作るのに使う。 */
function keyOfCard(card: Card): number {
  let key = cardKeys.get(card);
  if (key === undefined) {
    key = nextCardKey;
    nextCardKey += 1;
    cardKeys.set(card, key);
  }
  return key;
}

/**
 * 場のポケモンの見分けの鍵。場所(バトル場かベンチか)、カード、進化前、ついているカード、のっているダメカン、場に出た番、
 * 進化した番、この番に使った特性が同じポケモンは入れ替えても同じ場になるので、同じ鍵にする。
 */
function keyOfPokemon(state: GameState, pokemon: PokemonInPlay): string {
  return [
    pokemon === state.active ? "active" : "bench",
    keyOfCard(pokemon.card),
    pokemon.underneath.map(keyOfCard).join("."),
    pokemon.energies.map(keyOfCard).sort().join("."),
    pokemon.tool === undefined ? "" : keyOfCard(pokemon.tool),
    pokemon.damage,
    pokemon.turnEntered,
    pokemon.turnEvolved,
    [...pokemon.abilitiesUsedThisTurn].sort().join("."),
  ].join("/");
}

/** 行動の欄ごとの鍵の作り方。場のポケモンを指す欄は、指すポケモンの見分けの鍵にする。 */
const actionFieldKeys: Readonly<
  Record<string, (state: GameState, value: unknown) => string>
> = {
  benchIndex: (state, value) => {
    const pokemon = state.bench[value as number];
    return pokemon === undefined ? String(value) : keyOfPokemon(state, pokemon);
  },
  card: (_, value) => String(keyOfCard(value as Card)),
  energiesToDiscard: (_, value) =>
    (value as readonly Card[]).map(keyOfCard).sort().join("."),
  pokemonIndex: (state, value) => keyOfPokemonAt(state, value as number),
  targetIndex: (state, value) => keyOfPokemonAt(state, value as number),
};

function keyOfPokemonAt(state: GameState, index: number): string {
  const pokemon = state.listPokemonInPlay()[index];
  return pokemon === undefined ? String(index) : keyOfPokemon(state, pokemon);
}

/** 行動の見分けの鍵。入れ替えても同じ場になるポケモンへの同じ行動は、同じ鍵にする。 */
function keyOfAction(state: GameState, action: PlayerAction): string {
  return Object.entries(action)
    .sort(([left], [right]) => (left < right ? -1 : 1))
    .map(
      ([field, value]) =>
        `${field}=${actionFieldKeys[field]?.(state, value) ?? String(value)}`
    )
    .join(",");
}

/** 入れ替えても同じ場になる行動を 1 つにまとめる(先に並んだものを残す)。同じ結果になる行動を何度も試さないため。 */
export function listDistinctActions(
  state: GameState,
  actions: readonly PlayerAction[]
): PlayerAction[] {
  const seen = new Set<string>();
  return actions.filter((action) => {
    const key = keyOfAction(state, action);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function copyRandom(random: RandomSource): SeededRandom {
  if (!(random instanceof SeededRandom)) {
    throw new Error(
      "探索は実際の対戦の乱数を写して効果の中の選択を再生するため、createSeededRandom の乱数が要る"
    );
  }
  return random.copy();
}

/**
 * 同じ参照のカードをまとめ、各参照から何枚選ぶかの組を並べる。大きい組から先に並べる(評価が同じなら多く選ぶ)。
 * 返すのは候補の何番目かの並び。
 */
function listCardOptions(request: CardChoiceRequest): number[][] {
  const groups: { card: Card; indices: number[] }[] = [];
  request.candidates.forEach((card, index) => {
    const group = groups.find((entry) => entry.card === card);
    if (group === undefined) {
      groups.push({ card, indices: [index] });
    } else {
      group.indices.push(index);
    }
  });
  const options: number[][] = [];
  const extend = (groupIndex: number, chosen: number[]): void => {
    const group = groups[groupIndex];
    if (group === undefined) {
      if (chosen.length >= request.minCount) {
        options.push(chosen);
      }
      return;
    }
    const most = Math.min(
      group.indices.length,
      request.maxCount - chosen.length
    );
    for (let count = most; count >= 0; count -= 1) {
      extend(groupIndex + 1, [...chosen, ...group.indices.slice(0, count)]);
    }
  };
  extend(0, []);
  const valid = request.mustHaveDistinctTypes
    ? options.filter((option) =>
        hasDistinctProvidedTypes(
          option.map((index) => request.candidates[index] as Card)
        )
      )
    : options;
  return valid.sort((left, right) => right.length - left.length);
}

/** 場のポケモンを min〜max 匹選ぶ組。場のポケモンはそれぞれ別のものとして扱う。大きい組から先に並べる。 */
function listPokemonOptions(request: PokemonChoiceRequest): number[][] {
  const options: number[][] = [];
  const extend = (next: number, chosen: number[]): void => {
    if (chosen.length >= request.minCount) {
      options.push(chosen);
    }
    if (chosen.length === request.maxCount) {
      return;
    }
    for (let index = next; index < request.candidates.length; index += 1) {
      extend(index + 1, [...chosen, index]);
    }
  };
  extend(0, []);
  return options.sort((left, right) => right.length - left.length);
}

function listChoiceOptions(
  state: GameState,
  choice: ChoiceRequest
): ChoiceAnswer[] {
  switch (choice.kind) {
    case "cards":
      return listCardOptions(choice.request).map((indices) => ({
        indices,
        kind: "cards",
      }));
    case "pokemon": {
      // 入れ替えても同じ場になるポケモンの組は 1 つにまとめる
      const { candidates } = choice.request;
      const seen = new Set<string>();
      return listPokemonOptions(choice.request).flatMap(
        (indices): ChoiceAnswer[] => {
          const key = indices
            .map((index) => {
              const pokemon = candidates[index];
              return pokemon === undefined ? "" : keyOfPokemon(state, pokemon);
            })
            .sort()
            .join("|");
          if (seen.has(key)) {
            return [];
          }
          seen.add(key);
          return [{ indices, kind: "pokemon" }];
        }
      );
    }
    case "opponentFieldPosition":
      return choice.request.candidates.map((position) => ({
        kind: "opponentFieldPosition",
        position,
      }));
    default:
      return [
        { applies: true, kind: "optional" },
        { applies: false, kind: "optional" },
      ];
  }
}

function pickByIndices<T>(
  candidates: readonly T[],
  answer: ChoiceAnswer,
  kind: "cards" | "pokemon"
): T[] {
  if (answer.kind !== kind) {
    throw new Error("再生した選択の種類が、実際の選択と食い違う");
  }
  return answer.indices.map((index) => {
    const candidate = candidates[index];
    if (candidate === undefined) {
      throw new Error("再生した選択の候補が、実際の選択と食い違う");
    }
    return candidate;
  });
}

function answerOptional(answer: ChoiceAnswer): boolean {
  if (answer.kind !== "optional") {
    throw new Error("再生した選択の種類が、実際の選択と食い違う");
  }
  return answer.applies;
}

function answerOpponentFieldPosition(answer: ChoiceAnswer): FieldPosition {
  if (answer.kind !== "opponentFieldPosition") {
    throw new Error("再生した選択の種類が、実際の選択と違う");
  }
  return answer.position;
}

/** 選んだカードの見分けの鍵。同じ参照のカードは区別しないので、選んだ順によらない。 */
function keyOfChosenCards(cards: readonly Card[]): string {
  return cards.map(keyOfCard).sort().join(".");
}

/** 選んだ場のポケモンの見分けの鍵。入れ替えても同じ場になるポケモンは区別しない。 */
function keyOfChosenPokemon(
  state: GameState,
  chosen: readonly PokemonInPlay[]
): string {
  return chosen
    .map((pokemon) => keyOfPokemon(state, pokemon))
    .sort()
    .join("|");
}

/** 効果の中の選択の答えの見分けの鍵。手がかりが勧める答え(keyOfChosenCards など)と比べるのに使う。 */
function keyOfChoiceAnswer(
  state: GameState,
  choice: ChoiceRequest,
  answer: ChoiceAnswer
): string {
  if (choice.kind === "cards") {
    return keyOfChosenCards(
      pickByIndices(choice.request.candidates, answer, "cards")
    );
  }
  if (choice.kind === "pokemon") {
    return keyOfChosenPokemon(
      state,
      pickByIndices(choice.request.candidates, answer, "pokemon")
    );
  }
  return choice.kind === "optional"
    ? String(answerOptional(answer))
    : answerOpponentFieldPosition(answer);
}

/** きぜつした後にバトル場に出すベンチポケモンの問い合わせを、効果の中の選択と同じ形の求めにする。 */
function buildPromoteRequest(
  candidates: readonly PokemonInPlay[]
): PokemonChoiceRequest {
  return {
    candidates,
    maxCount: 1,
    minCount: 1,
    purpose: "きぜつした後にバトル場に出すベンチポケモン",
  };
}

/**
 * 決めた答えを順に返す選択。prefix を返し終えたら次の 1 つに forced を返し、その直前に onForced を呼ぶ。
 * それより後の選択は fallback が選ぶ(手がかりがあれば手がかりの選び方、無ければ候補の先頭から)。効果の中の選択の候補を 1 つ試すときに使う。
 * onForced には、ここまでに山札全体を探す選択があったかを渡す。
 */
class ScriptedChoices implements EffectChoices {
  private answered = 0;
  private hasSeenDeck = false;
  private readonly prefix: readonly ChoiceAnswer[];
  private readonly forced: ChoiceAnswer;
  private readonly onForced: (state: GameState, hasSeenDeck: boolean) => void;
  private readonly fallback: EffectChoices;

  constructor(
    prefix: readonly ChoiceAnswer[],
    forced: ChoiceAnswer,
    onForced: (state: GameState, hasSeenDeck: boolean) => void,
    fallback: EffectChoices
  ) {
    this.prefix = prefix;
    this.forced = forced;
    this.onForced = onForced;
    this.fallback = fallback;
  }

  private takeAnswer(
    state: GameState,
    choice: ChoiceRequest
  ): ChoiceAnswer | undefined {
    if (choice.kind === "cards" && choice.request.fromDeck === true) {
      this.hasSeenDeck = true;
    }
    const position = this.answered;
    this.answered += 1;
    if (position < this.prefix.length) {
      return this.prefix[position];
    }
    if (position === this.prefix.length) {
      this.onForced(state, this.hasSeenDeck);
      return this.forced;
    }
  }

  chooseCards(state: GameState, request: CardChoiceRequest): readonly Card[] {
    const answer = this.takeAnswer(state, { kind: "cards", request });
    return answer === undefined
      ? this.fallback.chooseCards(state, request)
      : pickByIndices(request.candidates, answer, "cards");
  }

  chooseOpponentFieldPositionForDamage(
    state: GameState,
    request: OpponentFieldPositionChoiceRequest
  ): FieldPosition {
    const answer = this.takeAnswer(state, {
      kind: "opponentFieldPosition",
      request,
    });
    return answer === undefined
      ? this.fallback.chooseOpponentFieldPositionForDamage(state, request)
      : answerOpponentFieldPosition(answer);
  }

  choosePokemon(state: GameState, request: PokemonChoiceRequest) {
    const answer = this.takeAnswer(state, { kind: "pokemon", request });
    return answer === undefined
      ? this.fallback.choosePokemon(state, request)
      : pickByIndices(request.candidates, answer, "pokemon");
  }

  choosePokemonToPromoteAfterKnockOut(
    state: GameState,
    candidates: readonly PokemonInPlay[]
  ): PokemonInPlay {
    const request = buildPromoteRequest(candidates);
    const answer = this.takeAnswer(state, { kind: "pokemon", request });
    const [chosen] =
      answer === undefined
        ? this.fallback.choosePokemon(state, request)
        : pickByIndices(candidates, answer, "pokemon");
    if (chosen === undefined) {
      throw new Error("きぜつした後にバトル場に出すベンチポケモンの候補が無い");
    }
    return chosen;
  }

  choosesToApplyOptionalEffect(state: GameState, purpose: string): boolean {
    const answer = this.takeAnswer(state, { kind: "optional" });
    return answer === undefined
      ? this.fallback.choosesToApplyOptionalEffect(state, purpose)
      : answerOptional(answer);
  }
}

/**
 * score が other より、点数の差の幅 margin を超えて、確かに高いか。手がかりが勧めていない、手放すものがある手
 * (SearchHint の needsClearGain)は、手放すものが無い手のどれよりもこの意味で高いときだけ選ぶ(点数のぶれで選ばないため)。
 */
function isBetterBeyondMargin(
  score: TrialScore,
  other: TrialScore,
  margin: number
): boolean {
  return (
    score.winRate - other.winRate > margin && isClearlyBetter(score, other)
  );
}

/** 探索の各部分が共有する道具(複製と試しを数え、試しの点数を出す)。 */
class SearchTools {
  readonly statistics: SearchStatistics = { clones: 0, trialScores: 0 };
  readonly hint: SearchHint | undefined;
  readonly prefersOptionalDeckSearch: boolean;
  readonly searchesEffectChoices: boolean;
  readonly tieBreak: TrialScoreTieBreak;
  private readonly scorer: TrialScorer;

  constructor(options: SearchOptions) {
    this.hint = options.hint;
    this.prefersOptionalDeckSearch = options.prefersOptionalDeckSearch === true;
    this.scorer = options.scoreTrial;
    this.searchesEffectChoices = options.searchesEffectChoices;
    this.tieBreak = options.tieBreak;
  }

  cloneState(state: GameState, random: RandomSource): GameState {
    this.statistics.clones += 1;
    return state.clone(random);
  }

  scoreTrial(
    state: GameState,
    resumePoint: BattleStyleSoloPlayResumePoint,
    seed: number
  ): TrialScore {
    this.statistics.trialScores += 1;
    return this.scorer({ resumePoint, seed, state });
  }

  /**
   * 見えていないカードを混ぜ直した複製。混ぜ直しと、その後の山札を切る・コインを投げるには、seed から作った
   * 実際の対戦とは別の乱数を使う。
   */
  cloneWithRemixedUnseenCards(state: GameState, seed: number): GameState {
    const trial = this.cloneState(state, new SeededRandom(seed));
    trial.remixUnseenCards();
    return trial;
  }

  /**
   * 行動を試すときの、効果の中の選択。手がかりがあれば、手がかりの選び方で決める。手がかりが無ければ、同じ複製の中で
   * 候補を試して選ぶ(試す回数は 1 回)。候補を同じ山札の並びで 1 回ずつ試して選ぶと、点数は「その並びでいちばん運の良い
   * 候補」の点数になり、選択のある行動(山札からカードを選ぶ、手札をトラッシュする)が、選択の無い行動(番を終える、
   * エネルギーをつける)より構造的に高く出る。手がかりの選び方なら、並びを見て選ばないので、この偏りが無い。
   */
  private choicesForTrial(
    state: GameState,
    action: ReplayableAction,
    seed: number,
    continuation: TrialContinuation
  ): EffectChoices {
    if (this.hint !== undefined) {
      return this.hint.choices;
    }
    return this.searchesEffectChoices
      ? new ChoiceSearch({
          action,
          continuation,
          createStateBeforeAction: () =>
            this.cloneWithRemixedUnseenCards(state, seed),
          seeds: [seed],
          tools: this,
        })
      : firstCandidateChoices;
  }

  /**
   * 行動を複製で試した点数の平均。seeds の種ごとに見えていないカードを混ぜ直した複製で行動を行い、continuation の
   * 場所から点数を出す。効果の中の選択は choicesForTrial で決める。
   */
  scoreByTrying(
    state: GameState,
    action: ReplayableAction,
    seeds: readonly number[],
    continuation: TrialContinuation
  ): TrialScore {
    return averageTrialScores(
      seeds.map((seed) => {
        const trial = this.cloneWithRemixedUnseenCards(state, seed);
        action({
          choices: this.choicesForTrial(state, action, seed, continuation),
          state: trial,
        });
        return this.scoreTrial(trial, continuation(trial), seed);
      })
    );
  }
}

interface ChoiceSearchParameters {
  readonly action: ReplayableAction;
  readonly continuation: TrialContinuation;
  /** 行動の前の状態の新しい複製を返す。乱数も行動の前と同じ続きにする(再生が同じ経過をたどるように)。 */
  readonly createStateBeforeAction: () => GameState;
  /** 候補を試すときの混ぜ直しの種。候補どうしで同じ種を使う。 */
  readonly seeds: readonly number[];
  readonly tools: SearchTools;
}

function optionsForNextChoice(
  state: GameState,
  choice: ChoiceRequest,
  previous: ChoiceAnswer | undefined,
  seed: number | undefined
): ChoiceAnswer[] {
  const options = listChoiceOptions(state, choice);
  if (
    choice.kind !== "cards" ||
    choice.request.fromDeck !== true ||
    previous?.kind !== "optional" ||
    !previous.looksForAttackEnergy ||
    seed === undefined
  ) {
    return options;
  }
  const { candidates } = choice.request;
  const energies = energiesForNextAttack(state, candidates, seed);
  if (energies.size === 0) {
    return options;
  }
  return options.filter(
    (option) =>
      option.kind === "cards" &&
      option.indices.some((index) => {
        const card = candidates[index];
        return card !== undefined && energies.has(card);
      })
  );
}

function optionalHandSearch(state: GameState, effect: Effect | undefined) {
  const step = effect?.steps[0];
  if (
    effect?.steps.length === 1 &&
    step?.operation === "searchDeckIntoHand" &&
    state.knownDeckTopCount === 0 &&
    state.deck.length >
      step.picks.reduce((total, pick) => total + pick.maxCount, 0)
  ) {
    return step;
  }
}

/**
 * 行動の中の効果の選択を、候補ごとに再生して試して選ぶ。候補を試すときは、行動の前の状態を複製してそこまでの選択を
 * 同じように再生し、試す選択の直前で見えていないカードを混ぜ直して乱数を差し替える(そこまでの経過はプレイヤーが
 * 実際に見たものなので実際の通りに再生する)。山札全体を探すと、山札とサイドの分かれ方を知るため、山札の順だけを
 * 混ぜ直す。山札の上だけを見たときは、見たカードを残し、それ以外の山札とサイドを混ぜ直す。
 */
class ChoiceSearch implements EffectChoices {
  private readonly answers: ChoiceAnswer[] = [];
  private readonly parameters: ChoiceSearchParameters;

  constructor(parameters: ChoiceSearchParameters) {
    this.parameters = parameters;
  }

  private scoreOption(
    option: ChoiceAnswer,
    seeds: readonly number[] = this.parameters.seeds
  ): TrialScore {
    const { action, continuation, createStateBeforeAction, tools } =
      this.parameters;
    return averageTrialScores(
      seeds.map((seed) => {
        const replay = createStateBeforeAction();
        action({
          choices: new ScriptedChoices(
            this.answers,
            option,
            (state, hasSeenDeck) => {
              state.random = new SeededRandom(seed);
              if (hasSeenDeck) {
                state.shuffleUnknownDeckOrder();
              } else {
                state.remixUnseenCards();
              }
            },
            // 試す選択より後の選択(手札に戻した後にバトル場に出すポケモンなど)を候補の先頭で決めると、試す選択そのものが
            // 悪く見える。手がかりがあれば、その選び方で続ける
            tools.hint?.choices ?? firstCandidateChoices
          ),
          state: replay,
        });
        return tools.scoreTrial(replay, continuation(replay), seed);
      })
    );
  }

  /**
   * hintedKey は、手がかりが勧める答えの見分けの鍵(keyOfChosenCards など)。手がかりが無いか、勧める答えが無ければ
   * undefined。
   */
  private choose(
    state: GameState,
    choice: ChoiceRequest,
    hintedKey: string | undefined
  ): ChoiceAnswer {
    const options = optionsForNextChoice(
      state,
      choice,
      this.answers.at(-1),
      this.parameters.seeds[0]
    );
    const { hint } = this.parameters.tools;
    // 手がかりが勧める答えを覆す前に試し直すときの、新しい種
    const confirmSeeds = this.parameters.seeds.map((seed) =>
      derivePolicySeed(seed)
    );
    const best =
      options.length > 1
        ? pickBestCandidate(
            options,
            (option) => this.scoreOption(option),
            this.parameters.tools.tieBreak,
            hint === undefined || hintedKey === undefined
              ? undefined
              : {
                  isHinted: (option) =>
                    keyOfChoiceAnswer(state, choice, option) === hintedKey,
                  margin: hint.margin,
                  rescore: (option) => this.scoreOption(option, confirmSeeds),
                }
          )
        : options[0];
    if (best === undefined) {
      throw new Error("効果の中の選択に、選べる組が無い");
    }
    this.answers.push(best);
    return best;
  }

  chooseCards(state: GameState, request: CardChoiceRequest): readonly Card[] {
    const hinted = this.parameters.tools.hint?.choices.chooseCards(
      state,
      request
    );
    return pickByIndices(
      request.candidates,
      this.choose(
        state,
        { kind: "cards", request },
        hinted === undefined ? undefined : keyOfChosenCards(hinted)
      ),
      "cards"
    );
  }

  chooseOpponentFieldPositionForDamage(
    state: GameState,
    request: OpponentFieldPositionChoiceRequest
  ): FieldPosition {
    return answerOpponentFieldPosition(
      this.choose(
        state,
        { kind: "opponentFieldPosition", request },
        this.parameters.tools.hint?.choices.chooseOpponentFieldPositionForDamage(
          state,
          request
        )
      )
    );
  }

  choosePokemon(state: GameState, request: PokemonChoiceRequest) {
    const hinted = this.parameters.tools.hint?.choices.choosePokemon(
      state,
      request
    );
    return pickByIndices(
      request.candidates,
      this.choose(
        state,
        { kind: "pokemon", request },
        hinted === undefined ? undefined : keyOfChosenPokemon(state, hinted)
      ),
      "pokemon"
    );
  }

  choosePokemonToPromoteAfterKnockOut(
    state: GameState,
    candidates: readonly PokemonInPlay[]
  ): PokemonInPlay {
    const hinted =
      this.parameters.tools.hint?.choices.choosePokemonToPromoteAfterKnockOut(
        state,
        candidates
      );
    const [chosen] = pickByIndices(
      candidates,
      this.choose(
        state,
        {
          kind: "pokemon",
          request: buildPromoteRequest(candidates),
        },
        hinted === undefined ? undefined : keyOfChosenPokemon(state, [hinted])
      ),
      "pokemon"
    );
    if (chosen === undefined) {
      throw new Error("きぜつした後にバトル場に出すベンチポケモンの候補が無い");
    }
    return chosen;
  }

  choosesToApplyOptionalEffect(
    state: GameState,
    _purpose: string,
    effect?: Effect
  ): boolean {
    const step = this.parameters.tools.prefersOptionalDeckSearch
      ? optionalHandSearch(state, effect)
      : undefined;
    if (step !== undefined) {
      // 次にカードを選ぶ試しでも、効果を使ったところまで同じ順で再生する。
      const looksForAttackEnergy =
        state.attacks.has(state.turn) &&
        step.picks.length === 1 &&
        Object.keys(step.picks[0]?.filter ?? {}).length === 0;
      this.answers.push({
        applies: true,
        kind: "optional",
        looksForAttackEnergy,
      });
      return true;
    }
    const hinted =
      this.parameters.tools.hint?.choices.choosesToApplyOptionalEffect(
        state,
        _purpose,
        effect
      );
    return answerOptional(
      this.choose(
        state,
        { kind: "optional" },
        hinted === undefined ? undefined : String(hinted)
      )
    );
  }
}

/** 対戦の準備の選び方(バトル場のたねと、ベンチに出すたねの組)。 */
interface SetupOption {
  readonly active: Card;
  readonly bench: readonly Card[];
}

/** 手札のたねポケモンから、バトル場の 1 匹とベンチに出す組を並べる。ベンチは多い組から先に並べる。 */
function listSetupOptions(basics: readonly Card[]): SetupOption[] {
  const kinds = [...new Set(basics)];
  return kinds.flatMap((active) => {
    const rest = [...basics];
    rest.splice(rest.indexOf(active), 1);
    const restKinds = [...new Set(rest)];
    const benches: Card[][] = [];
    const extend = (kindIndex: number, chosen: Card[]): void => {
      const kind = restKinds[kindIndex];
      if (kind === undefined) {
        benches.push(chosen);
        return;
      }
      const most = Math.min(
        rest.filter((card) => card === kind).length,
        BENCH_LIMIT - chosen.length
      );
      for (let count = most; count >= 0; count -= 1) {
        extend(kindIndex + 1, [
          ...chosen,
          ...Array.from({ length: count }, () => kind),
        ]);
      }
    };
    extend(0, []);
    return benches
      .sort((left, right) => right.length - left.length)
      .map((bench) => ({ active, bench }));
  });
}

function useAttackAt(index: number): ReplayableAction {
  return (context) => {
    const candidate = listUsableAttacksOfActive(context)[index];
    if (candidate === undefined) {
      throw new Error(`使えるワザの ${index} 番目が無い`);
    }
    useAttack(context, candidate);
  };
}

/**
 * 試しの点数を出す関数から、探索でプレイングの判断基準を作る。判断基準は試行の中で記憶を持つ(対戦の準備で選んだベンチ、
 * ワザの効果の中の選択)ため、試行ごとに作る。
 */
export function createSearchPolicy(options: SearchOptions): SearchPolicy {
  const tools = new SearchTools(options);
  const searchRandom = new SeededRandom(options.seed);
  const drawSeeds = (): number[] =>
    Array.from({ length: options.samplesPerCandidate }, () =>
      searchRandom.nextSeed()
    );
  /** 新しい種を 1 回だけ引き、その種で候補を試し直す関数を作る(引くのは、最初に試し直すとき)。 */
  const createRescore = <T>(
    scoreWith: (candidate: T, seeds: readonly number[]) => TrialScore
  ): ((candidate: T) => TrialScore) => {
    let seeds: number[] | undefined;
    return (candidate) => {
      seeds ??= drawSeeds();
      return scoreWith(candidate, seeds);
    };
  };
  /**
   * 手がかりがあれば、手がかりが勧める候補の見分け方に、点数の差の幅と、新しい種で試し直す関数を添える。
   */
  const hintedCandidate = <T>(
    isHinted: (candidate: T) => boolean,
    rescore: (candidate: T) => TrialScore
  ): HintedCandidate<T> | undefined =>
    options.hint === undefined
      ? undefined
      : { isHinted, margin: options.hint.margin, rescore };
  const benchChosenAtSetup = new WeakMap<GameState, readonly Card[]>();
  /** runBattleStyleSoloPlayGame がワザを使うときの効果の中の選択。chooseAttack で用意する。 */
  let choicesForAttack: EffectChoices | undefined;
  let preparedAttack: number | undefined;

  /** 実際の状態で行動を行うときの効果の中の選択。行動の前の状態から再生して試して選ぶ。 */
  const createChoicesFor = (
    state: GameState,
    action: ReplayableAction,
    continuation: TrialContinuation
  ): EffectChoices => {
    if (!options.searchesEffectChoices) {
      return firstCandidateChoices;
    }
    const before = tools.cloneState(state, copyRandom(state.random));
    return new ChoiceSearch({
      action,
      continuation,
      createStateBeforeAction: () =>
        tools.cloneState(before, copyRandom(before.random)),
      seeds: drawSeeds(),
      tools,
    });
  };

  /**
   * 相手の番にバトルポケモンがきぜつした後に出すベンチポケモンを、候補ごとに試して選ぶ。相手の番のきぜつは、ベンチ
   * ポケモンを先に、バトルポケモンを最後にきぜつさせる(docs/solo-play-simulator-design.md「ダメージときぜつ」。
   * battle-style-solo-play-rules.ts の knockOutOwnPokemonAtOrAboveMaxHp)ので、出した後に相手の番で起きることは無く、自分の番の最初から続ける。
   * 複製では場のポケモンの参照が変わるため、候補はベンチの何番目かで指す。
   */
  const choosePromotionInOpponentTurn = (
    state: GameState,
    candidates: readonly PokemonInPlay[]
  ): PokemonInPlay => {
    const seeds = drawSeeds();
    // 入れ替えても同じ場になるポケモンは 1 つにまとめる
    const distinctCandidates = listChoiceOptions(state, {
      kind: "pokemon",
      request: buildPromoteRequest(candidates),
    }).flatMap((option) => pickByIndices(candidates, option, "pokemon"));
    const hintedPromotion =
      options.hint?.choices.choosePokemonToPromoteAfterKnockOut(
        state,
        candidates
      );
    const hintedKey =
      hintedPromotion === undefined
        ? undefined
        : keyOfPokemon(state, hintedPromotion);
    const scorePromotion = (
      candidate: PokemonInPlay,
      trialSeeds: readonly number[]
    ): TrialScore => {
      const benchIndex = state.bench.indexOf(candidate);
      return tools.scoreByTrying(
        state,
        ({ state: trial }) => {
          const promoted = trial.bench[benchIndex];
          if (promoted === undefined) {
            throw new Error("複製のベンチに、出すポケモンがいない");
          }
          trial.promoteToActive(promoted);
        },
        trialSeeds,
        () => "ownTurnStart"
      );
    };
    return pickBestCandidate(
      distinctCandidates,
      (candidate) => scorePromotion(candidate, seeds),
      options.tieBreak,
      hintedCandidate(
        (candidate) => keyOfPokemon(state, candidate) === hintedKey,
        createRescore(scorePromotion)
      )
    );
  };

  /**
   * 番の中の行動の外で問われた選択に答えるもの。自分の番のワザの効果の選択は、ワザのために用意した選択に渡す。
   * 相手の番にベンチの上限が下がってベンチを減らす選択(bench-limit.ts の trimBenchToLimit)は、候補の先頭から選ぶ。
   * ベンチの上限を下げるスタジアム(ゼロの大空洞。記録 card-records/stadiums/048706.json)が、Issue 70 で計測した 2 デッキ
   * (recorded-decks.ts の RS3MMy-FuGPRu-MypM2X と 9gngnQ-zAMw9G-96H9nn)に入っておらず、試して選ぶ仕組みを作っても
   * 計測で働かなかったため。Issue 77 が対象にする 8 デッキには、このスタジアムが入ったデッキ(xcGKc8-NGuFdn-D8c88x)が
   * ある。この選択を試して選ぶかは、手の選び方の改善として Issue 77 の改善の繰り返しで扱う。
   */
  const choicesOutsideTurnActions = (state: GameState): EffectChoices => {
    if (state.turnOwner === "opponent") {
      return firstCandidateChoices;
    }
    if (choicesForAttack === undefined) {
      throw new Error("探索が用意していない行動で、効果の中の選択を問われた");
    }
    return choicesForAttack;
  };

  const chooseTurnAction = (
    context: EffectContext
  ): PlayerAction | undefined => {
    const { state } = context;
    const legal = listAvailableActions(context);
    const actions = options.filterTurnActions?.(context, legal) ?? legal;
    if (actions.length === 1) {
      return;
    }
    const seeds = drawSeeds();
    const hintedAction = options.hint?.chooseTurnAction(context);
    const hintedKey =
      hintedAction === undefined ? undefined : keyOfAction(state, hintedAction);
    const endTurn: PlayerAction = { kind: "endTurn" };
    const candidates = [
      endTurn,
      ...listDistinctActions(state, actions).filter(
        (action) => action.kind !== "endTurn"
      ),
    ];
    const scoreActionWith = (
      action: PlayerAction,
      trialSeeds: readonly number[]
    ): TrialScore =>
      action.kind === "endTurn"
        ? tools.scoreByTrying(state, doNothing, trialSeeds, continueFromAttack)
        : tools.scoreByTrying(
            state,
            (trialContext) => performAction(trialContext, action),
            trialSeeds,
            continueTurnActions
          );
    // 同じ候補を選び直すときに試し直さないよう、点数を覚えておく
    const remember = (
      scoreOf: (action: PlayerAction) => TrialScore
    ): ((action: PlayerAction) => TrialScore) => {
      const scores = new Map<PlayerAction, TrialScore>();
      return (action) => {
        const score = scores.get(action) ?? scoreOf(action);
        scores.set(action, score);
        return score;
      };
    };
    const scoreAction = remember((action) => scoreActionWith(action, seeds));
    /** 選ぶのに使っていない新しい種で試し直した点数。 */
    const rescoreAction = remember(createRescore(scoreActionWith));
    const isHintedAction = (action: PlayerAction): boolean =>
      keyOfAction(state, action) === hintedKey;
    const pickAmong = (pool: readonly PlayerAction[]): PlayerAction =>
      pickBestCandidate(
        pool,
        scoreAction,
        options.tieBreak,
        hintedCandidate(isHintedAction, rescoreAction)
      );
    const { hint } = options;
    /** 手がかりが勧めておらず、番を終えるより確かに良いと分かるまで選ばない手か。 */
    const awaitsClearGain = (action: PlayerAction): boolean =>
      hint?.needsClearGain !== undefined &&
      action.kind !== "endTurn" &&
      !isHintedAction(action) &&
      hint.needsClearGain(context, action);
    const first = pickAmong(candidates);
    // 手放すものがある手は、番を終える手とだけ比べると、この番にまだ良い手が残っているだけで良く見える(番を終える手は
    // 残りの手を打たずに終え、ほかの手は試し回しが残りの手を打つため)。手放すものが無い手のうち、いちばん良い手と比べる
    const chooseWithoutLoss = (): PlayerAction =>
      pickAmong(candidates.filter((action) => !awaitsClearGain(action)));
    const keepsFirst = (margin: number): boolean => {
      if (!awaitsClearGain(first)) {
        return true;
      }
      // いちばん良く見えた手を、新しい種で試し直しても確かに良いときだけ残す(pickBestCandidate の hinted.rescore と同じ理由)
      const withoutLoss = chooseWithoutLoss();
      return (
        isBetterBeyondMargin(
          scoreAction(first),
          scoreAction(withoutLoss),
          margin
        ) &&
        isBetterBeyondMargin(
          rescoreAction(first),
          rescoreAction(withoutLoss),
          margin
        )
      );
    };
    const best =
      hint === undefined || keepsFirst(hint.margin)
        ? first
        : chooseWithoutLoss();
    return best.kind === "endTurn"
      ? options.chooseBeforeEndingTurn?.(context)
      : best;
  };

  const chooseSetup = (state: GameState, basics: readonly Card[]) => {
    const seeds = drawSeeds();
    const resumePoint = state.wentFirst ? "ownTurnStart" : "opponentTurn";
    const keepsInHand = options.hint?.keepsInHandAtSetup;
    const setupOptions = listSetupOptions(basics).filter(
      ({ bench }) => keepsInHand === undefined || !bench.some(keepsInHand)
    );
    const hintedActive = options.hint?.chooseActiveAtSetup(basics);
    // ベンチは多い組から先に並んでいるので、勧めるたねポケモンをバトル場に出す最初の組が、ベンチにいちばん多く出す組
    const hintedOption = setupOptions.find(
      (option) => option.active === hintedActive
    );
    const scoreSetup = (
      option: SetupOption,
      trialSeeds: readonly number[]
    ): TrialScore =>
      tools.scoreByTrying(
        state,
        ({ state: trial }) => {
          trial.placeActiveFromHand(option.active);
          placeBenchAtSetup(trial, option.bench);
          trial.placePrizesFromDeck();
        },
        trialSeeds,
        () => resumePoint
      );
    return pickBestCandidate(
      setupOptions,
      (option) => scoreSetup(option, seeds),
      options.tieBreak,
      hintedCandidate(
        (option) => option === hintedOption,
        createRescore(scoreSetup)
      )
    );
  };

  const performTurnAction = (context: EffectContext, action: PlayerAction) => {
    const { state } = context;
    performAction(
      {
        choices: createChoicesFor(
          state,
          (actionContext) => performAction(actionContext, action),
          continueTurnActions
        ),
        state,
      },
      action
    );
  };

  return {
    chooseActiveAtSetup: (state, basics) => {
      const { active, bench } = chooseSetup(state, basics);
      benchChosenAtSetup.set(state, bench);
      return active;
    },
    chooseAttack: (context): UsableAttack | undefined => {
      const { state } = context;
      const candidates = listUsableAttacksOfActive(context);
      // 候補は使えるワザの一覧の順に試し、点数が同じなら先に並んだ候補(最後に「使わない」)を選ぶ
      const seeds = drawSeeds();
      const hintedAttack = options.hint?.chooseAttack(context);
      const hintedIndex =
        hintedAttack === undefined
          ? -1
          : candidates.findIndex(
              (candidate) =>
                candidate.attack.name === hintedAttack.attack.name &&
                candidate.owner === hintedAttack.owner &&
                candidate.usedAs?.name === hintedAttack.usedAs?.name
            );
      const scoreAttack = (
        index: number | undefined,
        trialSeeds: readonly number[]
      ): TrialScore =>
        index === undefined
          ? tools.scoreByTrying(
              state,
              doNothing,
              trialSeeds,
              continueWithoutAttack
            )
          : tools.scoreByTrying(
              state,
              useAttackAt(index),
              trialSeeds,
              continueFromAttack
            );
      const best =
        preparedAttack ??
        pickBestCandidate(
          [...candidates.keys(), undefined],
          (index) => scoreAttack(index, seeds),
          options.tieBreak,
          hintedCandidate(
            (index) => index === hintedIndex,
            createRescore(scoreAttack)
          )
        );
      preparedAttack = undefined;
      // ワザを使わないときも、番の終わりの効果の中の選択が問われうるので、候補の先頭から選ぶ選択を用意する
      choicesForAttack =
        best === undefined
          ? firstCandidateChoices
          : createChoicesFor(state, useAttackAt(best), continueFromAttack);
      return best === undefined ? undefined : candidates[best];
    },
    chooseBenchAtSetup: (state) => benchChosenAtSetup.get(state) ?? [],
    chooseCards: (state, request) =>
      choicesOutsideTurnActions(state).chooseCards(state, request),
    chooseOpponentFieldPositionForDamage: (state, request) =>
      choicesOutsideTurnActions(state).chooseOpponentFieldPositionForDamage(
        state,
        request
      ),
    choosePokemon: (state, request) =>
      choicesOutsideTurnActions(state).choosePokemon(state, request),
    choosePokemonToPromoteAfterKnockOut: (state, candidates) =>
      state.turnOwner === "opponent"
        ? choosePromotionInOpponentTurn(state, candidates)
        : choicesOutsideTurnActions(state).choosePokemonToPromoteAfterKnockOut(
            state,
            candidates
          ),
    choosesToApplyOptionalEffect: (state, purpose, effect) =>
      choicesOutsideTurnActions(state).choosesToApplyOptionalEffect(
        state,
        purpose,
        effect
      ),
    performTurnAction,
    playTurn: (context) => {
      choicesForAttack = undefined;
      preparedAttack = options.prepareWinningAttack?.(context.state);
      if (preparedAttack !== undefined) {
        return;
      }
      for (let count = 0; count < MAX_ACTIONS_PER_TURN; count += 1) {
        const action =
          options.chooseBeforeSearch?.(context) ?? chooseTurnAction(context);
        if (action === undefined) {
          return;
        }
        performTurnAction(context, action);
      }
      throw new Error("1 つの番の行動が多すぎる(同じ行動を繰り返している)");
    },
    statistics: tools.statistics,
  };
}
