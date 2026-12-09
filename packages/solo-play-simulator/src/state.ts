/**
 * 対戦の自分側の状態と基本操作。
 *
 * 相手は置かず、対戦風の一人回しで要る相手の側の値(相手のサイドの残り枚数、相手の場のダメージ、相手の番の回数)だけを
 * 数で持つ。ルールの出典は docs/pokemon-tcg/basic-rules.md と docs/solo-play-simulator-design.md「対戦風の一人回し」。
 * 相手の攻撃、きぜつ、サイド、勝敗の判定は battle-style-solo-play-rules.ts が行う。カードの効果(何を探し、何を捨てるか)は
 * ここでは決めず、card-effects.ts が記録の翻訳に従ってこの基本操作を呼ぶ。
 */

import {
  CardCategory,
  EvolutionStage,
  type FieldPosition,
  type PokemonInPlayFilter,
  type PokemonType,
} from "./card-record-schema.ts";
import {
  type Card,
  isBasicPokemon,
  isEnergy,
  isPokemon,
  isSupporter,
} from "./cards.ts";

import type { ObservePokemonAction } from "./pokemon-action-counts.ts";

export const BENCH_LIMIT = 5;
/**
 * 1 回の番に 1 枚しか使えないトレーナーズの種類。サポートは 1 回の番に 1 枚、スタジアムを出すのは 1 回の番に 1 枚
 * (docs/pokemon-tcg/basic-rules.md 75・76 行)。骨組みの判定(GameState の hasUsedOnceInTurn を通る canUseSupporter・
 * playStadium と、card-effects.ts の canPlayTrainerIfInHand)が、どのカードがこの制限を受けるかを
 * classifyOnceInTurnKind から借りる。
 */
export type OnceInTurnKind = "supporter" | "stadium";

/** card が 1 回の番に 1 枚しか使えない種類のトレーナーズなら、その種類。制限の無いカードは undefined。 */
export function classifyOnceInTurnKind(card: Card): OnceInTurnKind | undefined {
  switch (card.category) {
    case CardCategory.Supporter:
      return "supporter";
    case CardCategory.Stadium:
      return "stadium";
    default:
      return undefined;
  }
}
export const HAND_SIZE_AT_SETUP = 7;
export const PRIZE_COUNT = 6;
/** ダメカン 1 個が表すダメージの量(docs/solo-play-simulator-design.md「対戦風の一人回し」のダメージときぜつ)。 */
export const DAMAGE_PER_COUNTER = 10;
export const COLORLESS: PokemonType = "colorless";

/** エネルギー 1 個ぶんのタイプ。any はすべてのタイプとして働く 1 個(レガシーエネルギーなど)。 */
export type EnergyUnit = PokemonType | "any";

/** 山札を切るための乱数の源。0 以上 1 未満の値を返す。種を指定できる生成器は random.ts にある。 */
export interface RandomSource {
  nextFloat: () => number;
}

/** カード ID の昇順に並べるための比べ方。 */
export function compareCardIds(left: Card, right: Card): number {
  if (left.cardId === right.cardId) {
    return 0;
  }
  return left.cardId < right.cardId ? -1 : 1;
}

/**
 * sortByCardId で最近並べ直した入力と結果。探索は同じ状態の複製を何度も混ぜ直すため、同じ並びの入力が続けて来る。
 * 結果は入力の並びだけで決まるので、並びがまったく同じ入力には覚えた結果の写しを返す(並びの比べは参照の比較だけで済み、
 * 数え直して並べ直すより速い)。入力はその場で作った配列で、呼んだ側が後から書き換えないので、写さずに覚える。
 */
const RECENT_SORT_SLOTS = 16;
const recentSorts: {
  readonly cards: readonly Card[];
  readonly sorted: readonly Card[];
}[] = [];
let nextSortSlot = 0;

function isSameSequence(
  left: readonly Card[],
  right: readonly Card[]
): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) {
      return false;
    }
  }
  return true;
}

/**
 * カード ID の順に並べ直した写し。見えていないカードを混ぜ直すとき、同じ組み合わせのカードからは元の並びによらず
 * 同じ結果にするために使う。同じ参照のカードをまとめてから種類だけを並べるので、枚数が多くても速い。cards は
 * その場で作った配列を渡す(recentSorts に写さずに覚えるため)。
 */
function sortByCardId(cards: readonly Card[]): Card[] {
  const recent = recentSorts.find((entry) =>
    isSameSequence(cards, entry.cards)
  );
  if (recent !== undefined) {
    return [...recent.sorted];
  }
  const counts = new Map<Card, number>();
  for (const card of cards) {
    counts.set(card, (counts.get(card) ?? 0) + 1);
  }
  const sorted: Card[] = [];
  for (const card of [...counts.keys()].sort(compareCardIds)) {
    for (let count = counts.get(card) ?? 0; count > 0; count -= 1) {
      sorted.push(card);
    }
  }
  recentSorts[nextSortSlot] = { cards, sorted };
  nextSortSlot = (nextSortSlot + 1) % RECENT_SORT_SLOTS;
  return [...sorted];
}

export type CardSource = "hand" | "deck" | "discard";

/** 山札の上から見たカードのうち、選ばなかった残りの扱い(card-record-schema.ts の restPlacement)。 */
export type DeckTopRestPlacement =
  | "shuffleIntoDeck"
  | "bottomOfDeck"
  | "shuffleThenBottomOfDeck";

/** この番だけ、条件に合うポケモンが使うワザのダメージを増やす効果(card-record-schema.ts の increaseAttackDamageThisTurn)。 */
export interface AttackDamageIncrease {
  readonly amount: number;
  readonly attackerFilter: PokemonInPlayFilter;
}

/** タイプ指定の分を同じタイプで埋めた結果。埋められなかった指定と、使わなかった 1 個ずつ。 */
function matchTypedCost(
  cost: readonly PokemonType[],
  units: readonly EnergyUnit[]
): {
  readonly colorlessCount: number;
  readonly remaining: readonly EnergyUnit[];
  readonly unmatched: readonly PokemonType[];
} {
  const remaining = [...units];
  const typedCost = cost.filter((required) => required !== COLORLESS);
  const unmatched: PokemonType[] = [];
  for (const required of typedCost) {
    const index = remaining.indexOf(required);
    if (index < 0) {
      unmatched.push(required);
    } else {
      remaining.splice(index, 1);
    }
  }
  return {
    colorlessCount: cost.length - typedCost.length,
    remaining,
    unmatched,
  };
}

/**
 * ワザに必要なエネルギー(タイプの並び。無色は colorless)のうち、ついているエネルギーの個数分(units)で払えない分。
 * タイプ指定の分を同じタイプで先に埋め、足りなければすべてのタイプとして働く 1 個を充て、残りを無色に充てる。
 * すべてのタイプとして働く 1 個を後に回すのは、同じタイプの 1 個で埋められる指定にそれを使うと、別のタイプの指定を
 * 埋められなくなるため。
 */
export function listUnpaidCost(
  cost: readonly PokemonType[],
  units: readonly EnergyUnit[]
): PokemonType[] {
  const { colorlessCount, remaining, unmatched } = matchTypedCost(cost, units);
  const anyCount = remaining.filter((unit) => unit === "any").length;
  const unpaidTyped = unmatched.slice(anyCount);
  const unpaidColorlessCount = Math.max(
    0,
    colorlessCount - (remaining.length - Math.min(anyCount, unmatched.length))
  );
  return [
    ...unpaidTyped,
    ...Array.from({ length: unpaidColorlessCount }, () => COLORLESS),
  ];
}

/** ワザに必要なエネルギーを、ついているエネルギーの個数分(units)で払えるか。埋め方は listUnpaidCost。 */
export function canPayCost(
  cost: readonly PokemonType[],
  units: readonly EnergyUnit[]
): boolean {
  return listUnpaidCost(cost, units).length === 0;
}

/** 誰の番か。対戦風の一人回しでは、相手の番に起きるのは相手の攻撃だけ(docs/solo-play-simulator-design.md「対戦風の一人回し」)。 */
export type TurnOwner = "self" | "opponent";

/** 誰の、何回目の番か。ordinal は 1 から数える。 */
export interface BattleTurn {
  readonly ordinal: number;
  readonly owner: TurnOwner;
}

/**
 * 勝敗が決まった理由。docs/pokemon-tcg/basic-rules.md「きぜつと勝敗」の 1〜3 のどれか。
 * 自分の勝ちは ownPrizesTaken だけで、残りは自分の負け(対戦風の一人回しに引き分けは無い)。
 */
export type BattleStyleSoloPlayDecisionReason =
  | "ownPrizesTaken"
  | "opponentPrizesTaken"
  | "noOwnPokemonInPlay"
  | "cannotDrawAtTurnStart";

export interface BattleStyleSoloPlayDecision {
  readonly decidedTurn: BattleTurn;
  readonly reason: BattleStyleSoloPlayDecisionReason;
}

/** 基本ルールに反する操作が要求されたときに投げる。呼び出し側の書き誤りを示す。 */
export class IllegalMove extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IllegalMove";
  }
}

function removeFirst<T>(items: T[], item: T, zone: string): void {
  const index = items.indexOf(item);
  if (index < 0) {
    throw new IllegalMove(`${zone}に ${String(item)} が無い`);
  }
  items.splice(index, 1);
}

function removeCard(cards: Card[], card: Card, zone: string): void {
  const index = cards.indexOf(card);
  if (index < 0) {
    throw new IllegalMove(`${zone}に ${card.name} が無い`);
  }
  cards.splice(index, 1);
}

export class PokemonInPlay {
  card: Card;
  readonly turnEntered: number;
  turnEvolved = -1;
  readonly energies: Card[] = [];
  readonly underneath: Card[] = [];
  tool: Card | undefined = undefined;
  /** 受けたダメージの合計(ダメカン 1 個 = 10)。進化しても同じ PokemonInPlay のまま残る(docs/pokemon-tcg/basic-rules.md 82 行)。 */
  damage = 0;
  /** この番にこのポケモンが使った特性の名前。「番に 1 回」はポケモンごとに数える。 */
  readonly abilitiesUsedThisTurn = new Set<string>();
  /**
   * このポケモンがワザを使えない自分の番の番号。ワザの効果で、次の自分の番にワザを使えなくなったときに入る。
   * ベンチに下がるか進化すると無くなる(公式 Q&A、検索語「次の自分の番 ワザが使えない ベンチ」、2026-11-21 確認。
   * 進化は docs/pokemon-tcg/basic-rules.md 82 行)。
   */
  turnUnableToAttack: number | undefined = undefined;

  constructor(card: Card, turnEntered: number) {
    this.card = card;
    this.turnEntered = turnEntered;
  }

  /** 同じカードがついた、別の場のポケモン。GameState の clone が使う。 */
  copy(): PokemonInPlay {
    const copied = new PokemonInPlay(this.card, this.turnEntered);
    copied.turnEvolved = this.turnEvolved;
    copied.energies.push(...this.energies);
    copied.underneath.push(...this.underneath);
    copied.tool = this.tool;
    copied.damage = this.damage;
    for (const abilityName of this.abilitiesUsedThisTurn) {
      copied.abilitiesUsedThisTurn.add(abilityName);
    }
    copied.turnUnableToAttack = this.turnUnableToAttack;
    return copied;
  }

  get name(): string {
    return this.card.name;
  }

  /** この番に場に出た、またはこの番に進化したポケモンは進化できない。 */
  isFresh(turn: number): boolean {
    return this.turnEntered === turn || this.turnEvolved === turn;
  }

  /** このポケモンと、ついているカードすべて(進化前、エネルギー、どうぐ)。 */
  listCardsIncludingAttached(): Card[] {
    return [
      this.card,
      ...this.underneath,
      ...this.energies,
      ...(this.tool === undefined ? [] : [this.tool]),
    ];
  }
}

export class GameState {
  /** 探索が状態を複製して先を試すときは、見えていないカードを混ぜ直してから、実際の対戦とは別の乱数に差し替える。 */
  random: RandomSource;
  deck: Card[];
  /**
   * 山札の上から何枚が、自分の効果で置いたために何のカードか分かっているか(夜のアカデミー、暗号マニアの解読)。
   * 山札を切ると 0 に戻り、上から引く・トラッシュする・見るたびに減る。山札の上のカードで決まるワザ
   * (ヤドキングの「ひらめきチャレンジ」)を、上のカードが分かっているときだけ使えるようにするために持つ。
   */
  knownDeckTopCount = 0;
  /**
   * 山札全体を見たことがあるか。見た後は、何がサイドに落ちているかを対戦の終わりまで知っている(デッキの 60 枚のうち、
   * 山札・手札・場・トラッシュのどこにも無いカードがサイドにある)。探索が先を試すときに、サイドの中身を混ぜ直さないために持つ。
   */
  knowsPrizeContents: boolean;
  hand: Card[] = [];
  readonly prizes: Card[] = [];
  readonly discard: Card[] = [];
  active: PokemonInPlay | undefined = undefined;
  readonly bench: PokemonInPlay[] = [];
  stadium: Card | undefined = undefined;
  readonly wentFirst: boolean;
  turn = 0;
  mulligans = 0;
  // 真偽値の欄の初期値を宣言に書かず constructor で代入しているのは、Biome が `= false` を
  // false 型と推論し、この欄を条件に使う箇所を noUnnecessaryConditions で誤検出するため。
  hasUsedSupporter: boolean;
  /** この番に手札から使ったサポート。名前に文字列を含むかの条件(ロケット団のファクトリー)に使う。 */
  supporterUsedThisTurn: Card | undefined = undefined;
  hasAttachedEnergy: boolean;
  hasPlayedStadium: boolean;
  /** 今場にあるスタジアムの効果を、この番に使ったか。スタジアムが入れ替わったら戻す(`playStadium`)。 */
  hasUsedStadiumEffect: boolean;
  hasRetreated: boolean;
  /** この番に使った特性の名前(場全体)。同じ名前の特性の回数の制限と、名前に文字列を含む条件に使う。 */
  abilityNamesUsedThisTurn: string[] = [];
  /** この番に使った、ワザのダメージを増やす効果(パワープロテイン)。番の終わりのワザのダメージの判定に使う。 */
  attackDamageIncreasesThisTurn: AttackDamageIncrease[] = [];
  readonly attacks = new Map<number, string>();
  /** この番に 2 回目のワザ(「おまつりおんど」)を使ったか。1 回目は attacks に番があるかで分かる。 */
  hasUsedSecondAttack: boolean;
  /**
   * この番に 1 回目のワザを使ったポケモン。2 回目のワザ(「おまつりおんど」)は、1 回目を使ったポケモンが
   * 続けて使うときだけ使える。1 回目のワザで入れ替わったバトルポケモンには使わせない。
   */
  firstAttackerThisTurn: PokemonInPlay | undefined = undefined;
  readonly events: string[] = [];
  /** 実際の対戦だけで数える。探索の複製には引き継がない。 */
  observePokemonAction: ObservePokemonAction | undefined;
  /** 相手のサイドの残り枚数。中身は持たない(docs/solo-play-simulator-design.md「対戦風の一人回し」)。 */
  opponentRemainingPrizeCount = PRIZE_COUNT;
  /**
   * 相手の場のダメージ。active は相手のバトル場のダメージ、bench は相手のベンチのダメージ。自分の番の終わりにサイドを
   * 取るかの判定に使う(docs/solo-play-simulator-design.md「相手の場のダメージとサイド」)。
   */
  readonly opponentFieldDamage: Record<FieldPosition, number> = {
    active: 0,
    bench: 0,
  };
  /** 相手の番を何回行ったか。 */
  opponentTurnCount = 0;
  /** 自分のポケモンがきぜつした最後の相手の番の回数。自分の番のきぜつ(自分のカードの効果)は数えない。 */
  latestOpponentTurnWithOwnKnockOut: number | undefined = undefined;
  /** 対戦中 1 回しか働かない効果が、すでに働いたカードの名前(レガシーエネルギー。カードの記録 049457)。 */
  readonly usedOncePerGameEffectCardNames: string[] = [];
  /** いま誰の番か。勝敗が決まった番を記録するのに使う。 */
  turnOwner: TurnOwner = "self";
  /** 勝敗。決まったら以後は変えない。 */
  decision: BattleStyleSoloPlayDecision | undefined = undefined;
  /**
   * 見えていないカード(山札とサイド)の中身や並び、コインの結果で決まることが起きた回数。山札から引く・探す・上から見る、
   * コインを投げるたびに増える。探索が、行動の結果が混ぜ直しの仕方で変わりうるか(数回試して平均をとるか)を見分けるのに使う。
   */
  uncertainOutcomeCount = 0;

  constructor(
    random: RandomSource,
    cards: readonly Card[],
    wentFirst: boolean
  ) {
    this.random = random;
    this.deck = [...cards];
    this.wentFirst = wentFirst;
    this.hasUsedSupporter = false;
    this.hasAttachedEnergy = false;
    this.hasPlayedStadium = false;
    this.hasUsedStadiumEffect = false;
    this.hasRetreated = false;
    this.hasUsedSecondAttack = false;
    this.knowsPrizeContents = false;
  }

  // ---- 記録 ----

  /** 履歴に 1 行足す。自分の番は「[番]」、相手の番は「[相手 回数]」を前に付ける。 */
  record(event: string): void {
    const label =
      this.turnOwner === "opponent"
        ? `相手 ${this.opponentTurnCount}`
        : String(this.turn);
    this.events.push(`[${label}] ${event}`);
  }

  noteUncertainOutcome(): void {
    this.uncertainOutcomeCount += 1;
  }

  /** 山札全体を見たときに呼ぶ(山札からカードを探す効果)。 */
  noteWholeDeckSeen(): void {
    this.knowsPrizeContents = true;
  }

  // ---- 複製と混ぜ直し(探索が先を試すため) ----

  /**
   * 同じ場の、別の状態。カードは読み取り専用の同じ参照を並べて表しているので、並びと場のポケモンを写せば済む。
   * random は複製が使う乱数。履歴(events)は写さない。
   */
  clone(random: RandomSource): GameState {
    const copied = new GameState(random, this.deck, this.wentFirst);
    copied.knownDeckTopCount = this.knownDeckTopCount;
    copied.knowsPrizeContents = this.knowsPrizeContents;
    copied.hand = [...this.hand];
    copied.prizes.push(...this.prizes);
    copied.discard.push(...this.discard);
    const copies = new Map<PokemonInPlay, PokemonInPlay>();
    const copyPokemon = (pokemon: PokemonInPlay): PokemonInPlay => {
      const copiedPokemon = pokemon.copy();
      copies.set(pokemon, copiedPokemon);
      return copiedPokemon;
    };
    copied.active =
      this.active === undefined ? undefined : copyPokemon(this.active);
    copied.bench.push(...this.bench.map(copyPokemon));
    copied.stadium = this.stadium;
    copied.turn = this.turn;
    copied.mulligans = this.mulligans;
    copied.hasUsedSupporter = this.hasUsedSupporter;
    copied.supporterUsedThisTurn = this.supporterUsedThisTurn;
    copied.hasAttachedEnergy = this.hasAttachedEnergy;
    copied.hasPlayedStadium = this.hasPlayedStadium;
    copied.hasUsedStadiumEffect = this.hasUsedStadiumEffect;
    copied.hasRetreated = this.hasRetreated;
    copied.abilityNamesUsedThisTurn = [...this.abilityNamesUsedThisTurn];
    copied.attackDamageIncreasesThisTurn = [
      ...this.attackDamageIncreasesThisTurn,
    ];
    for (const [turn, attackName] of this.attacks) {
      copied.attacks.set(turn, attackName);
    }
    copied.hasUsedSecondAttack = this.hasUsedSecondAttack;
    copied.firstAttackerThisTurn =
      this.firstAttackerThisTurn === undefined
        ? undefined
        : copies.get(this.firstAttackerThisTurn);
    copied.uncertainOutcomeCount = this.uncertainOutcomeCount;
    copied.opponentRemainingPrizeCount = this.opponentRemainingPrizeCount;
    Object.assign(copied.opponentFieldDamage, this.opponentFieldDamage);
    copied.opponentTurnCount = this.opponentTurnCount;
    copied.latestOpponentTurnWithOwnKnockOut =
      this.latestOpponentTurnWithOwnKnockOut;
    copied.usedOncePerGameEffectCardNames.push(
      ...this.usedOncePerGameEffectCardNames
    );
    copied.turnOwner = this.turnOwner;
    copied.decision = this.decision;
    return copied;
  }

  /**
   * 見えていないカード(山札のうち何か分かっていない部分とサイド)を合わせて混ぜ直し、同じ枚数ずつ山札とサイドに戻す。
   * プレイヤーは山札の順とサイドの中身を知らないため、探索が先を試す前にこれを行う。混ぜる前に並びをカード ID の順に
   * そろえるので、結果は見えていないカードの組み合わせと乱数だけで決まり、元の山札の順とサイドの中身によらない。
   * 山札全体を見た後(knowsPrizeContents)は、サイドの中身を知っているので、山札の順だけを混ぜ直す。
   */
  remixUnseenCards(): void {
    if (this.knowsPrizeContents) {
      this.shuffleUnknownDeckOrder();
      return;
    }
    const knownTop = this.deck.slice(0, this.knownDeckTopCount);
    const pool = sortByCardId([
      ...this.deck.slice(this.knownDeckTopCount),
      ...this.prizes,
    ]);
    this.shuffleCards(pool);
    const prizeCount = this.prizes.length;
    this.prizes.splice(0, prizeCount, ...pool.slice(0, prizeCount));
    this.deck = [...knownTop, ...pool.slice(prizeCount)];
  }

  /**
   * 山札全体を探した後は、山札とサイドの分かれ方を保ち、山札の未知の部分を混ぜ直す。
   * サイドからは takePrizeIntoHand が乱数で選ぶ。裏向きの位置だけで同じ乱数で取るカードが変わらないよう、先に並びをそろえる。
   */
  shuffleUnknownDeckOrder(): void {
    const unknown = sortByCardId(this.deck.slice(this.knownDeckTopCount));
    this.shuffleCards(unknown);
    this.deck = [...this.deck.slice(0, this.knownDeckTopCount), ...unknown];
    this.prizes.sort(compareCardIds);
  }

  // ---- 問い合わせ ----

  listPokemonInPlay(): PokemonInPlay[] {
    return this.active ? [this.active, ...this.bench] : [...this.bench];
  }

  countInPlay(name: string): number {
    return this.findAllInPlay(name).length;
  }

  findAllInPlay(name: string): PokemonInPlay[] {
    return this.listPokemonInPlay().filter((pokemon) => pokemon.name === name);
  }

  countInHand(name: string): number {
    return countByName(this.hand, name);
  }

  findFirstInHand(name: string): Card | undefined {
    return this.hand.find((card) => card.name === name);
  }

  /**
   * 山札とサイドにある枚数。プレイヤーが知りうるのはこの合計までで、山札にあるか
   * サイドにあるかは区別できない。行動を選ぶ判断にはこちらを使う。
   */
  countUnseen(name: string): number {
    return countByName(this.deck, name) + countByName(this.prizes, name);
  }

  /**
   * プレイヤーから見て、山札にあるかもしれないカード。サイドの中身を知らない間はサイドのカードも含み、
   * 山札全体を見た後は山札のカードだけになる。
   */
  listCardsPossiblyInDeck(): readonly Card[] {
    return this.knowsPrizeContents ? this.deck : [...this.deck, ...this.prizes];
  }

  /**
   * サイドに落ちていると分かっていて、山札・手札・トラッシュのどこにも無いカードか。サイドを取るまで手に入らない。
   */
  isKnownToBeOnlyInPrizes(name: string): boolean {
    return (
      this.knowsPrizeContents &&
      this.countInPrizes(name) > 0 &&
      this.countInDeck(name) +
        this.countInHand(name) +
        this.countInDiscard(name) ===
        0
    );
  }

  /** 山札にある枚数。山札を見てよい効果(検索)の実行にだけ使う。 */
  countInDeck(name: string): number {
    return countByName(this.deck, name);
  }

  countInPrizes(name: string): number {
    return countByName(this.prizes, name);
  }

  countInDiscard(name: string): number {
    return countByName(this.discard, name);
  }

  isFirstTurnGoingFirst(): boolean {
    return this.wentFirst && this.turn === 1;
  }

  /** この番に、1 回の番に 1 枚の制限の種類 kind のトレーナーズを使ったか(サポートを使った、スタジアムを出した)。 */
  hasUsedOnceInTurn(kind: OnceInTurnKind): boolean {
    return kind === "supporter" ? this.hasUsedSupporter : this.hasPlayedStadium;
  }

  /** usableOnFirstTurnGoingFirst は、先攻の最初の番でも使える印を持つサポート(ゼイユ)のときに真にする。 */
  canUseSupporter(
    options: { usableOnFirstTurnGoingFirst?: boolean } = {}
  ): boolean {
    return !(
      this.hasUsedOnceInTurn("supporter") ||
      (this.isFirstTurnGoingFirst() && !options.usableOnFirstTurnGoingFirst)
    );
  }

  /** ワザを使える番か。ワザごとのエネルギーの判定は card-effects.ts が場の効果を集めて行う。 */
  canAttack(): boolean {
    return this.active !== undefined && !this.isFirstTurnGoingFirst();
  }

  /** このポケモンを、この番に手札の進化ポケモンへ進化させられるか(最初の番、出したばかりの制限を含む)。 */
  canEvolve(target: PokemonInPlay, card: Card): boolean {
    return (
      this.canEvolveThisTurn(target) &&
      isPokemon(card) &&
      card.evolvesFrom === target.name
    );
  }

  canEvolveThisTurn(target: PokemonInPlay): boolean {
    return this.turn >= 2 && !target.isFresh(this.turn);
  }

  // ---- 山札 ----

  shuffleDeck(): void {
    this.shuffleCards(this.deck);
    this.knownDeckTopCount = 0;
  }

  /**
   * 山札の上から count 枚を見る。見たカードは何か分かっているので、分かっている上のカードの数に含める
   * (探索が混ぜ直すときに動かさない)。
   */
  markDeckTopKnown(count: number): void {
    this.knownDeckTopCount = Math.max(
      this.knownDeckTopCount,
      Math.min(count, this.deck.length)
    );
  }

  /** 山札の上から count 枚を取り出す。分かっている上のカードの数もその分だけ減る。 */
  private spliceDeckTop(count: number): Card[] {
    if (count > this.knownDeckTopCount) {
      this.noteUncertainOutcome();
    }
    const removed = this.deck.splice(0, count);
    this.knownDeckTopCount = Math.max(
      0,
      this.knownDeckTopCount - removed.length
    );
    return removed;
  }

  /** 山札から card を 1 枚取り出す(山札から探す)。分かっている上のカードの 1 枚なら、その数を減らす。 */
  private removeFromDeck(card: Card): void {
    this.noteUncertainOutcome();
    const index = this.deck.indexOf(card);
    removeCard(this.deck, card, "山札");
    if (index < this.knownDeckTopCount) {
      this.knownDeckTopCount -= 1;
    }
  }

  private shuffleCards(cards: Card[]): void {
    // Fisher-Yates。後ろから順に、まだ決めていない範囲から 1 枚を選んで入れ替える。
    for (let index = cards.length - 1; index > 0; index -= 1) {
      const other = Math.floor(this.random.nextFloat() * (index + 1));
      const card = cards[index];
      const swapped = cards[other];
      if (card !== undefined && swapped !== undefined) {
        cards[index] = swapped;
        cards[other] = card;
      }
    }
  }

  draw(count: number): Card[] {
    const drawn = this.spliceDeckTop(count);
    this.hand.push(...drawn);
    return drawn;
  }

  takeFromDeckToHand(card: Card): void {
    this.removeFromDeck(card);
    this.hand.push(card);
    this.record(`山札から手札に加える: ${card.name}`);
  }

  /** 山札の上から count 枚をトラッシュする。山札が足りなければある分だけ。 */
  discardFromDeckTop(count: number): Card[] {
    const discarded = this.spliceDeckTop(count);
    this.discard.push(...discarded);
    this.record(
      `山札の上から ${discarded.map((card) => card.name).join("、")} をトラッシュ`
    );
    return discarded;
  }

  /** 手札の chosen を、並びの順に山札の上に置く(先頭がいちばん上)。山札は切らない。 */
  placeHandCardsOnDeckTop(chosen: readonly Card[]): void {
    for (const card of chosen) {
      removeCard(this.hand, card, "手札");
    }
    this.deck.unshift(...chosen);
    this.knownDeckTopCount += chosen.length;
    this.record(
      `手札の ${chosen.map((card) => card.name).join("、")} を山札の上に置く`
    );
  }

  /**
   * 山札から chosen を取り出し、残りを切ってから、chosen を並びの順に山札の上に置く(先頭がいちばん上)。
   * 切ってから置くので、次に引くカードは chosen の順で決まる。
   */
  placeOnDeckTopAfterShuffle(chosen: readonly Card[]): void {
    for (const card of chosen) {
      this.removeFromDeck(card);
    }
    this.shuffleDeck();
    this.deck.unshift(...chosen);
    this.knownDeckTopCount = chosen.length;
    this.record(
      `山札の上に ${chosen.map((card) => card.name).join("、")} を置く`
    );
  }

  /** 山札の上から lookCount 枚のうち chosen を手札に加え、残りを restPlacement の通りに山札に戻す。 */
  takeFromDeckTop(
    lookCount: number,
    chosen: readonly Card[],
    restPlacement: DeckTopRestPlacement
  ): void {
    const looked = this.deck.slice(0, lookCount);
    this.hand.push(...this.removeFromDeckTop(lookCount, chosen, restPlacement));
    this.record(
      `山札の上から ${looked.length} 枚を見る(${joinCardNames(looked)})。手札に加える: ${joinCardNames(chosen)}`
    );
  }

  /** 山札の上から lookCount 枚のうち chosen(エネルギー)を target につけ、残りを restPlacement の通りに山札に戻す。 */
  attachFromDeckTop(
    lookCount: number,
    chosen: readonly Card[],
    target: PokemonInPlay,
    restPlacement: DeckTopRestPlacement
  ): void {
    if (!chosen.every(isEnergy)) {
      throw new IllegalMove("エネルギーではないカードをつけようとした");
    }
    this.recordCardsLookedAtDeckTop(lookCount);
    for (const energy of this.removeFromDeckTop(
      lookCount,
      chosen,
      restPlacement
    )) {
      target.energies.push(energy);
      this.observePokemonAction?.("energyReceived", target.card);
      this.record(
        `エネルギー ${energy.name} を ${target.name} につける(山札の上から)`
      );
    }
  }

  /** 山札の上から lookCount 枚のうち、エネルギーをそれぞれの target につけ、残りを restPlacement の通りに山札に戻す。 */
  attachFromDeckTopToEach(
    lookCount: number,
    assignments: readonly { energy: Card; target: PokemonInPlay }[],
    restPlacement: DeckTopRestPlacement
  ): void {
    if (!assignments.every(({ energy }) => isEnergy(energy))) {
      throw new IllegalMove("エネルギーではないカードをつけようとした");
    }
    this.recordCardsLookedAtDeckTop(lookCount);
    this.removeFromDeckTop(
      lookCount,
      assignments.map(({ energy }) => energy),
      restPlacement
    );
    for (const { energy, target } of assignments) {
      target.energies.push(energy);
      this.observePokemonAction?.("energyReceived", target.card);
      this.record(
        `エネルギー ${energy.name} を ${target.name} につける(山札の上から)`
      );
    }
  }

  /**
   * 山札の上から見てエネルギーをつける操作で、見たカードを履歴に書く。つけるカードが 0 枚でも書く。見た中に条件に合う
   * カードが無いと選択の問い合わせが起きず、履歴に書かないと、手を選ぶ側が見たカードを受け取る場所が無いため
   * (Issue 85 の決定事項「返す場面」)。山札が足りなければ、ある分だけを書く。
   */
  private recordCardsLookedAtDeckTop(lookCount: number): void {
    const looked = this.deck.slice(0, lookCount);
    this.record(
      `山札の上から ${looked.length} 枚を見る(${joinCardNames(looked)})`
    );
  }

  /**
   * 山札の上から lookCount 枚を見て chosen を取り出し、残りを山札に戻す(切る、下に置く、切ってから下に置く)。
   * 同じカードは同じ参照を枚数分並べているため、参照ではなく位置で 1 枚ずつ除く。
   */
  private removeFromDeckTop(
    lookCount: number,
    chosen: readonly Card[],
    restPlacement: DeckTopRestPlacement
  ): Card[] {
    const looked = this.spliceDeckTop(lookCount);
    for (const card of chosen) {
      removeCard(looked, card, "山札の上から見たカード");
    }
    if (restPlacement === "shuffleThenBottomOfDeck") {
      this.shuffleCards(looked);
    }
    this.deck.push(...looked);
    if (restPlacement === "shuffleIntoDeck") {
      this.shuffleDeck();
    }
    return [...chosen];
  }

  /**
   * 場のポケモンを、ついているカードごと山札に戻して切る。バトル場のポケモンを戻したときは、
   * 呼び出し側がベンチから次のバトルポケモンを出す(promoteToActive)。
   */
  returnPokemonToDeck(target: PokemonInPlay): void {
    this.removeFromPlay(target);
    this.deck.push(...target.listCardsIncludingAttached());
    this.shuffleDeck();
    this.record(`${target.name} を山札に戻す`);
  }

  /** 場のポケモンを、ついているカードごと手札に戻す。バトル場のときの扱いは returnPokemonToDeck と同じ。 */
  returnPokemonToHand(target: PokemonInPlay): void {
    this.removeFromPlay(target);
    this.hand.push(...target.listCardsIncludingAttached());
    this.record(`${target.name} を手札に戻す`);
  }

  private removeFromPlay(target: PokemonInPlay): void {
    if (target === this.active) {
      this.active = undefined;
    } else {
      removeFirst(this.bench, target, "ベンチ");
    }
  }

  discardHand(): void {
    this.record(
      `手札 ${this.hand.length} 枚をすべてトラッシュ: ${joinCardNames(this.hand)}`
    );
    this.discard.push(...this.hand);
    this.hand = [];
  }

  returnHandToDeck(): void {
    this.record(
      `手札 ${this.hand.length} 枚をすべて山札に戻して切る: ${joinCardNames(this.hand)}`
    );
    this.deck.push(...this.hand);
    this.hand = [];
    this.shuffleDeck();
  }

  // ---- 対戦の準備 ----

  /** 手札のたねポケモンをバトル場に出す。対戦の準備(番 0)でだけ使う。 */
  placeActiveFromHand(card: Card): PokemonInPlay {
    if (!isBasicPokemon(card)) {
      throw new IllegalMove(`${card.name} はたねポケモンではない`);
    }
    if (this.active !== undefined) {
      throw new IllegalMove("バトル場にはもうポケモンがいる");
    }
    removeCard(this.hand, card, "手札");
    const pokemon = new PokemonInPlay(card, this.turn);
    this.active = pokemon;
    this.record(`${card.name} をバトル場に出す`);
    return pokemon;
  }

  /** 山札の上から 6 枚をサイドに置く。 */
  placePrizesFromDeck(): void {
    this.prizes.push(...this.spliceDeckTop(PRIZE_COUNT));
  }

  // ---- 手札からの操作 ----

  /** 効果やコストで、手札の cards をトラッシュする。 */
  discardFromHand(cards: readonly Card[]): void {
    for (const card of cards) {
      this.moveFromHandToDiscard(card);
    }
    this.record(`手札からトラッシュ: ${joinCardNames(cards)}`);
  }

  private moveFromHandToDiscard(card: Card): void {
    removeCard(this.hand, card, "手札");
    this.discard.push(card);
  }

  /** トラッシュの cards を山札に戻して切る。 */
  /**
   * トラッシュの cards を山札に戻して切る。戻すカードが 0 枚なら山札を切らない(上級プレイヤー用ルールガイド Ver. 3.4
   * E-36、71 ページ、2026-09-25 確認: 選んで山札にもどすカードが 1 枚もないときは山札を切らない)。
   */
  returnFromDiscardToDeck(cards: readonly Card[]): void {
    if (cards.length === 0) {
      return;
    }
    for (const card of cards) {
      removeCard(this.discard, card, "トラッシュ");
      this.deck.push(card);
    }
    this.shuffleDeck();
    this.record(
      `トラッシュの ${cards.map((card) => card.name).join("、")} を山札に戻す`
    );
  }

  takeFromDiscardToHand(card: Card): void {
    removeCard(this.discard, card, "トラッシュ");
    this.hand.push(card);
    this.record(`トラッシュから手札に加える: ${card.name}`);
  }

  /**
   * グッズを使う基本処理(手札からトラッシュへ)。効果の翻訳は card-effects.ts がこの後に実行する。
   * 使っている間のカードを脇に置かずに先にトラッシュするのは、今の翻訳にトラッシュの中身を見る
   * グッズ・サポートが無く、脇に置いても結果が同じになるため。
   */
  useGoods(card: Card): void {
    if (card.category !== CardCategory.Goods) {
      throw new IllegalMove(`${card.name} はグッズではない`);
    }
    this.moveFromHandToDiscard(card);
    this.record(`グッズ ${card.name} を使う`);
  }

  /** サポートを使う基本処理。効果の扱いは useGoods と同じ。 */
  useSupporter(
    card: Card,
    options: { usableOnFirstTurnGoingFirst?: boolean } = {}
  ): void {
    if (!isSupporter(card)) {
      throw new IllegalMove(`${card.name} はサポートではない`);
    }
    if (!this.canUseSupporter(options)) {
      throw new IllegalMove("この番はサポートを使えない");
    }
    this.hasUsedSupporter = true;
    this.supporterUsedThisTurn = card;
    this.moveFromHandToDiscard(card);
    this.record(`サポート ${card.name} を使う`);
  }

  /** 場のスタジアムをトラッシュする(イーユイの「グラウンドメルト」)。 */
  discardStadium(): void {
    if (this.stadium === undefined) {
      return;
    }
    this.discard.push(this.stadium);
    this.record(`スタジアム ${this.stadium.name} をトラッシュ`);
    this.stadium = undefined;
  }

  playStadium(card: Card): void {
    if (card.category !== CardCategory.Stadium) {
      throw new IllegalMove(`${card.name} はスタジアムではない`);
    }
    if (this.hasUsedOnceInTurn("stadium")) {
      throw new IllegalMove("この番はもうスタジアムを出した");
    }
    if (this.stadium?.name === card.name) {
      throw new IllegalMove("同じ名前のスタジアムは出せない");
    }
    const replaced = this.stadium;
    if (replaced !== undefined) {
      this.discard.push(replaced);
    }
    removeCard(this.hand, card, "手札");
    this.stadium = card;
    this.hasPlayedStadium = true;
    // 前のスタジアムの効果を使った番でも、新しく出したスタジアムの効果は使える(公式 Q&A: ポケモンパルシティの
    // 効果を使ったあと、トラッシュして手札から出し直したら、もう一度使えると回答。
    // https://www.pokemon-card.com/rules/faq/search.php?freeword=%E3%83%9D%E3%82%B1%E3%83%A2%E3%83%B3%E3%83%91%E3%83%AB%E3%82%B7%E3%83%86%E3%82%A3&regulation_faq_main_item1=all 、2026-09-23 に確認)
    this.hasUsedStadiumEffect = false;
    this.record(
      replaced === undefined
        ? `スタジアム ${card.name} を出す`
        : `スタジアム ${card.name} を出す(場の ${replaced.name} はトラッシュ)`
    );
  }

  /** ポケモンのどうぐをつける。1 匹につき 1 枚まで。 */
  attachToolFromHand(card: Card, target: PokemonInPlay): void {
    if (card.category !== CardCategory.Tool) {
      throw new IllegalMove(`${card.name} はポケモンのどうぐではない`);
    }
    if (target.tool !== undefined) {
      throw new IllegalMove(
        `${target.name} にはもうポケモンのどうぐがついている`
      );
    }
    removeCard(this.hand, card, "手札");
    target.tool = card;
    this.record(`ポケモンのどうぐ ${card.name} を ${target.name} につける`);
  }

  /**
   * byEffect はカードの効果で進化ポケモンを直接ベンチに出すとき
   * (例: ファイアローex の特性)に真にする。benchLimit はベンチに出せるポケモンの数で、
   * 場にある間ずっと働く効果で変わる(continuous-effects.ts の calculateBenchLimit)。
   */
  placeOnBench(
    card: Card,
    options: { benchLimit: number; byEffect?: boolean; from: CardSource }
  ): PokemonInPlay {
    if (!(isPokemon(card) && (isBasicPokemon(card) || options.byEffect))) {
      throw new IllegalMove(`${card.name} はたねポケモンではない`);
    }
    if (this.bench.length >= options.benchLimit) {
      throw new IllegalMove("ベンチに空きがない");
    }
    this.removeFrom(options.from, card);
    const pokemon = new PokemonInPlay(card, this.turn);
    this.bench.push(pokemon);
    this.record(`${card.name} をベンチに出す${sourceLabel(options.from)}`);
    return pokemon;
  }

  /** 手札からエネルギーをつける(1 番に 1 回)。 */
  attachEnergyFromHand(card: Card, target: PokemonInPlay): void {
    if (this.hasAttachedEnergy) {
      throw new IllegalMove("この番はもう手札からエネルギーをつけた");
    }
    this.attachEnergyByEffect(card, target, "hand");
    this.hasAttachedEnergy = true;
  }

  /** ワザや特性の効果でつける。手札からつける 1 回の制限には数えない。 */
  attachEnergyByEffect(
    card: Card,
    target: PokemonInPlay,
    from: CardSource
  ): void {
    if (!isEnergy(card)) {
      throw new IllegalMove(`${card.name} はエネルギーではない`);
    }
    this.removeFrom(from, card);
    target.energies.push(card);
    this.observePokemonAction?.("energyReceived", target.card);
    this.record(
      `エネルギー ${card.name} を ${target.name} につける${sourceLabel(from)}`
    );
  }

  discardAttachedEnergy(target: PokemonInPlay, energy: Card): void {
    removeCard(target.energies, energy, `${target.name} のエネルギー`);
    this.discard.push(energy);
  }

  /** ポケモンについているエネルギーを手札に戻す。 */
  returnAttachedEnergyToHand(target: PokemonInPlay, energy: Card): void {
    removeCard(target.energies, energy, `${target.name} のエネルギー`);
    this.hand.push(energy);
    this.record(`${target.name} のエネルギー ${energy.name} を手札に戻す`);
  }

  /** ポケモンについているエネルギーを、別のポケモンにつけ替える。手札からつける番に 1 回には数えない。 */
  moveAttachedEnergy(
    from: PokemonInPlay,
    to: PokemonInPlay,
    energy: Card
  ): void {
    if (from === to) {
      throw new IllegalMove("同じポケモンにはつけ替えられない");
    }
    removeCard(from.energies, energy, `${from.name} のエネルギー`);
    to.energies.push(energy);
    this.observePokemonAction?.("energyReceived", to.card);
    this.record(
      `エネルギー ${energy.name} を ${from.name} から ${to.name} につけ替える`
    );
  }

  /**
   * 場のポケモン target のカードを、山札の card と入れ替える(メタモンの「どっきりへんしん」)。ついているカードと
   * 場に出た番はそのまま引き継ぎ、元のカードは山札に戻す。山札は呼び出し側が切る。
   */
  replacePokemonWithDeckCard(target: PokemonInPlay, card: Card): void {
    if (!isPokemon(card)) {
      throw new IllegalMove(`${card.name} はポケモンではない`);
    }
    this.removeFromDeck(card);
    this.deck.push(target.card);
    this.record(`${target.name} を山札の ${card.name} と入れ替える`);
    target.card = card;
  }

  /** きぜつした場のポケモンを、ついているカード(進化前、エネルギー、どうぐ)ごとトラッシュする(docs/pokemon-tcg/basic-rules.md 90 行)。 */
  discardKnockedOutPokemon(target: PokemonInPlay): void {
    this.removeFromPlay(target);
    this.discard.push(...target.listCardsIncludingAttached());
    this.record(`${target.name} がきぜつ`);
  }

  /**
   * サイドから 1 枚を乱数で選んで手札に加える。サイドはウラ向きで中身が分からないため、どれを取るかを選ばせない
   * (docs/solo-play-simulator-design.md「対戦風の一人回し」の相手の場のダメージとサイド)。
   */
  takePrizeIntoHand(): void {
    this.noteUncertainOutcome();
    const index = Math.floor(this.random.nextFloat() * this.prizes.length);
    const [prize] = this.prizes.splice(index, 1);
    if (prize !== undefined) {
      this.hand.push(prize);
      this.record(`サイドを手札に加える: ${prize.name}`);
    }
  }

  /** ベンチのポケモンを、ついているカードごとトラッシュする(ベンチの上限を超えたとき。きぜつではない)。 */
  discardBenchedPokemon(target: PokemonInPlay): void {
    removeFirst(this.bench, target, "ベンチ");
    this.discard.push(...target.listCardsIncludingAttached());
    this.record(`ベンチの ${target.name} をトラッシュ`);
  }

  /**
   * asIfNamed は、進化前の名前をこの名前として照らし合わせるとき(イーブイex の「にじいろDNA」)に渡す。
   * 渡してよいかは呼び出し側が場にある間ずっと働く効果で確かめる(card-effects.ts の canEvolvePokemonFromHand)。
   */
  evolve(
    target: PokemonInPlay,
    card: Card,
    options: { asIfNamed?: string; from: CardSource; ignoreFreshness?: boolean }
  ): void {
    if (this.turn < 2) {
      throw new IllegalMove("自分の最初の番は進化できない");
    }
    if (card.evolvesFrom !== (options.asIfNamed ?? target.name)) {
      throw new IllegalMove(`${card.name} は ${target.name} から進化しない`);
    }
    if (target.isFresh(this.turn) && !options.ignoreFreshness) {
      throw new IllegalMove(
        `${target.name} はこの番に場に出た/進化したため進化できない`
      );
    }
    this.replacePokemon(target, card, options.from);
  }

  /** ふしぎなアメの進化。たねから 1進化を飛ばして、手札の 2進化にする。 */
  evolveSkippingStage1(target: PokemonInPlay, stage2: Card): void {
    if (!this.canEvolveThisTurn(target)) {
      throw new IllegalMove(
        `${target.name} は最初の番か、この番に場に出たため進化できない`
      );
    }
    if (
      target.card.stage !== EvolutionStage.Basic ||
      stage2.stage !== EvolutionStage.Stage2
    ) {
      throw new IllegalMove("たねから 2進化への進化ではない");
    }
    if (stage2.basicPokemonOfEvolutionLine !== target.name) {
      throw new IllegalMove(
        `${stage2.name} は ${target.name} の進化の系統ではない`
      );
    }
    this.replacePokemon(target, stage2, "hand");
  }

  private replacePokemon(
    target: PokemonInPlay,
    card: Card,
    from: CardSource
  ): void {
    this.removeFrom(from, card);
    target.underneath.push(target.card);
    this.record(
      `${target.name} を ${card.name} に進化させる${sourceLabel(from)}`
    );
    target.card = card;
    target.turnEvolved = this.turn;
    target.turnUnableToAttack = undefined;
  }

  private removeFrom(source: CardSource, card: Card): void {
    if (source === "deck") {
      this.removeFromDeck(card);
      return;
    }
    const zones = { discard: this.discard, hand: this.hand };
    removeCard(zones[source], card, sourceZoneName[source]);
  }

  // ---- バトル場の入れ替え ----

  switchActive(benchPokemon: PokemonInPlay): void {
    if (this.active === undefined || !this.bench.includes(benchPokemon)) {
      throw new IllegalMove("入れ替える相手がいない");
    }
    removeFirst(this.bench, benchPokemon, "ベンチ");
    const previous = this.active;
    previous.turnUnableToAttack = undefined;
    this.bench.push(previous);
    this.active = benchPokemon;
    this.record(
      `入れ替え: ${previous.name} をベンチに下げ、${benchPokemon.name} をバトル場に出す`
    );
  }

  /** バトル場が空になったときに、ベンチのポケモンをバトル場に出す。 */
  promoteToActive(benchPokemon: PokemonInPlay): void {
    if (this.active !== undefined) {
      throw new IllegalMove("バトル場にはもうポケモンがいる");
    }
    removeFirst(this.bench, benchPokemon, "ベンチ");
    this.active = benchPokemon;
    this.record(`空いたバトル場に ${benchPokemon.name} を出す`);
  }

  /** にげる。トラッシュするエネルギーが足りるか(にげるエネルギーの判定)は card-effects.ts が場の効果を集めて行う。 */
  retreat(
    benchPokemon: PokemonInPlay,
    energiesToDiscard: readonly Card[]
  ): void {
    if (this.hasRetreated) {
      throw new IllegalMove("この番はもうにげた");
    }
    const { active } = this;
    if (active === undefined) {
      throw new IllegalMove("バトル場にポケモンがいない");
    }
    for (const energy of energiesToDiscard) {
      this.discardAttachedEnergy(active, energy);
    }
    this.hasRetreated = true;
    this.record(
      energiesToDiscard.length === 0
        ? `${active.name} がにげる(エネルギーのトラッシュなし)`
        : `${active.name} がにげる(エネルギー ${energiesToDiscard.length} 枚をトラッシュ: ${joinCardNames(energiesToDiscard)})`
    );
    this.switchActive(benchPokemon);
  }

  // ---- この番だけ働く効果 ----

  increaseAttackDamageThisTurn(increase: AttackDamageIncrease): void {
    this.attackDamageIncreasesThisTurn.push(increase);
  }

  // ---- 番の進行 ----

  beginTurn(): void {
    this.advanceToNextTurn();
    if (this.deck.length === 0) {
      throw new IllegalMove("山札が無く引けない");
    }
    const [drawn] = this.draw(1);
    this.record(`番の最初に引く: ${drawn?.name ?? ""}`);
  }

  /**
   * 次の番に進め、番ごとの制限を戻す。番の最初に引く 1 枚は引かない。探索が、ワザを使った後の場を次の番の側から
   * 評価するときにも使う(使ったワザの記録が残ったままだと、次の番にワザを打てるかを正しく判定できないため)。
   */
  advanceToNextTurn(): void {
    this.turn += 1;
    this.hasUsedSupporter = false;
    this.supporterUsedThisTurn = undefined;
    this.hasAttachedEnergy = false;
    this.hasPlayedStadium = false;
    this.hasUsedStadiumEffect = false;
    this.hasRetreated = false;
    this.hasUsedSecondAttack = false;
    this.firstAttackerThisTurn = undefined;
    this.abilityNamesUsedThisTurn = [];
    this.attackDamageIncreasesThisTurn = [];
    for (const pokemon of this.listPokemonInPlay()) {
      pokemon.abilitiesUsedThisTurn.clear();
    }
  }
}

const sourceZoneName: Readonly<Record<CardSource, string>> = {
  deck: "山札",
  discard: "トラッシュ",
  hand: "手札",
};

function sourceLabel(source: CardSource): string {
  return `(${sourceZoneName[source]}から)`;
}

/** 履歴に書くために、カードの名前を並べる。1 枚も無ければ「なし」。 */
export function joinCardNames(cards: readonly Card[]): string {
  return cards.length === 0
    ? "なし"
    : cards.map((card) => card.name).join("、");
}

function countByName(cards: readonly Card[], name: string): number {
  return cards.filter((card) => card.name === name).length;
}
