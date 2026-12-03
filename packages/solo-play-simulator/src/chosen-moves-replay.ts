/**
 * 選んだ手の並び(GLOSSARY.md)を、対戦の最初からなぞる。並びが尽きた所で次の選択を問い合わせられたら、その選択の内容と
 * 対戦の状態を持った例外で止め、呼んだ側が「次に選ぶ場面」にする(Issue 85)。
 *
 * 対戦の途中の状態を保存しないのは、同じ入力(デッキ、先攻・後攻、試行の番号、並び)から必ず同じ場面になり、骨組みの
 * 番の進行を書き換えずに済むため。骨組みの途中で例外を握る所は無く、対戦の乱数は対戦の種の生成器だけなので成り立つ。
 */

import { listUsableAttacksOfActive } from "./card-effects.ts";
import type { Card } from "./cards.ts";
import type { ChosenMove } from "./chosen-moves-file.ts";
import {
  countEmptyBenchSlots,
  type UsableAttack,
} from "./continuous-effects.ts";
import {
  type CardChoiceRequest,
  countByReference,
  type EffectContext,
  hasDistinctProvidedTypes,
  type PokemonChoiceRequest,
} from "./effect-choices.ts";
import type { BattleStyleSoloPlayResult, PlayingPolicy } from "./engine.ts";
import type { ChosenMoveNote } from "./game-history-lines.ts";
import {
  describeAction,
  describeActionWithPlaces,
  describePlaceInPlayAt,
  listAvailableActions,
  type PlayerAction,
  performAction,
} from "./player-actions.ts";
import { runBattleStyleSoloPlayTrial } from "./simulate.ts";
import {
  compareCardIds,
  type GameState,
  IllegalMove,
  joinCardNames,
  type PokemonInPlay,
} from "./state.ts";
import { createPolicyRecordingTurnStart } from "./turn-start-recording.ts";
import { createPolicyRecordingUnusedAttacks } from "./unused-action-recording.ts";

/** エージェントに尋ねる選択の種類(Issue 85 の決定事項「エージェントが選ぶ場面」)。 */
export type PendingChoiceKind =
  | "activeAtSetup"
  | "benchAtSetup"
  | "turnAction"
  | "attack"
  | "cards"
  | "pokemon"
  | "opponentFieldPosition"
  | "optionalEffect"
  | "pokemonToPromote";

export interface PendingChoiceOption {
  /** この場面で、同じ番号を何回まで選べるか。 */
  readonly choosableCount: number;
  readonly label: string;
}

/** 次に選ぶ場面のうち、何を選ぶか。番号は options の並びの順に 1 から振る。 */
export interface PendingChoice {
  readonly kind: PendingChoiceKind;
  readonly maxCount: number;
  readonly minCount: number;
  /** 骨組みが選ぶ側に渡す、そのほかの情報を文にしたもの。 */
  readonly notes: readonly string[];
  readonly options: readonly PendingChoiceOption[];
  readonly purpose: string;
}

/** 並びが尽きた所で、次の選択を問い合わせられたことを知らせる。なぞる処理が受けて、場面にする。 */
export class ChoiceNotYetMade extends Error {
  readonly pendingChoice: PendingChoice;
  readonly state: GameState;

  constructor(pendingChoice: PendingChoice, state: GameState) {
    super(`次の選択がまだ選ばれていない: ${pendingChoice.purpose}`);
    this.name = "ChoiceNotYetMade";
    this.pendingChoice = pendingChoice;
    this.state = state;
  }
}

/** 並びの手が、その場面の選べる手に合わない(番号が一覧に無い、数が範囲の外など)。何手目かを文に持つ。 */
export class InvalidChosenMove extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidChosenMove";
  }
}

/** なぞる対戦。cards はデッキの 60 枚(buildDeck の結果)、trialSeed はその試行の種(deriveTrialSeed の結果)。 */
export interface ChosenMovesGame {
  readonly cards: readonly Card[];
  readonly trialSeed: number;
  readonly wentFirst: boolean;
}

export interface ReplayedHistory {
  /** 履歴の何行目(events の添字)の下に、どの注記(理由と、手によっては場所を添えた手の文)を書くか。 */
  readonly chosenMoveNotesByEventIndex: ReadonlyMap<number, ChosenMoveNote>;
  /** 並びの最後の手を使った時点で、履歴が何行あったか(手が 1 つも無ければ 0)。 */
  readonly eventCountAtLastMove: number;
  readonly events: readonly string[];
}

export type ChosenMovesReplayOutcome =
  | {
      readonly history: ReplayedHistory;
      readonly kind: "awaitingChoice";
      readonly pendingChoice: PendingChoice;
      /** 選択を問い合わせられた時点の対戦の状態。場面の文章を作るのに使う。 */
      readonly state: GameState;
    }
  | {
      readonly history: ReplayedHistory;
      readonly kind: "decided";
      readonly result: BattleStyleSoloPlayResult;
    };

interface QuestionEntry<Value> {
  readonly choosableCount: number;
  readonly label: string;
  /** 骨組みに返す値。 */
  readonly value: Value;
}

/** 骨組みからの 1 回の問い合わせ。 */
interface Question<Value> {
  readonly entries: readonly QuestionEntry<Value>[];
  /** 数と候補のほかに骨組みが課す条件(タイプの違うエネルギーを選ぶ、など)。合わなければ、何が合わないかの文を返す。 */
  readonly findProblemOfValues?: (
    values: readonly Value[]
  ) => string | undefined;
  readonly kind: PendingChoiceKind;
  readonly maxCount: number;
  readonly minCount: number;
  readonly notes: readonly string[];
  readonly purpose: string;
}

function toPendingChoice<Value>(question: Question<Value>): PendingChoice {
  return {
    kind: question.kind,
    maxCount: question.maxCount,
    minCount: question.minCount,
    notes: question.notes,
    options: question.entries.map(({ choosableCount, label }) => ({
      choosableCount,
      label,
    })),
    purpose: question.purpose,
  };
}

/**
 * 選び方が 1 通りなら、その選び方を返す。1 つも選べないときと、下限と上限が同じで、手ごとの選べる数の合計がその数と同じ
 * (全部を選ぶしかない)とき。手が 1 つだけで決まった数を選ぶときも、選べる数は上限までなので、後者に含まれる。
 * 骨組みがほかの条件を課す問い合わせは、選べる数だけでは選び方を決められないので、1 通りとみなさない。
 */
function findOnlyWayToChoose<Value>(
  question: Question<Value>
): readonly Value[] | undefined {
  if (question.maxCount === 0) {
    return [];
  }
  if (
    question.findProblemOfValues !== undefined ||
    question.minCount !== question.maxCount
  ) {
    return undefined;
  }
  const values = question.entries.flatMap(({ choosableCount, value }) =>
    Array.from({ length: choosableCount }, () => value)
  );
  return values.length === question.maxCount ? values : undefined;
}

/** 手が、その場面の選べる手と数の範囲に合うか。合わなければ、何が合わないかの文を返す。 */
export function findProblemOfChosenMove(
  pendingChoice: PendingChoice,
  move: ChosenMove
): string | undefined {
  const optionCount = pendingChoice.options.length;
  const timesByNumber = new Map<number, number>();
  for (const chosenNumber of move.chosenNumbers) {
    const option = pendingChoice.options[chosenNumber - 1];
    if (option === undefined) {
      return `選べる手の一覧に無い番号 ${chosenNumber} がある(番号は 1〜${optionCount})`;
    }
    const times = (timesByNumber.get(chosenNumber) ?? 0) + 1;
    if (times > option.choosableCount) {
      return `番号 ${chosenNumber} は ${option.choosableCount} 回までしか選べない`;
    }
    timesByNumber.set(chosenNumber, times);
  }
  const chosenCount = move.chosenNumbers.length;
  if (
    chosenCount < pendingChoice.minCount ||
    chosenCount > pendingChoice.maxCount
  ) {
    return `${pendingChoice.minCount}〜${pendingChoice.maxCount} 個を選ぶところ ${chosenCount} 個を選んだ`;
  }
  if (move.reason.trim() === "") {
    return "理由が無い";
  }
  if (move.reason.includes("\n")) {
    return "理由は 1 行で書く";
  }
  return undefined;
}

function describeCardWithId(card: Card): string {
  return `${card.name}(${card.cardId})`;
}

interface CardEntriesOptions {
  /** その場面の選ぶ数の上限。同じカードを、これより多くは選べない。 */
  readonly maxCount: number;
  /** タイプの違うエネルギーを選ぶ依頼か。同じカードの 2 枚は必ず同じタイプなので、1 枚までしか選べない。 */
  readonly mustHaveDistinctTypes?: boolean;
  /** カード ID の昇順に並べるか。山札の並びを場面に出さないために使う。省くと、候補に最初に出てくる順。 */
  readonly sortsByCardId?: boolean;
}

/** 同じカード(同じ参照)を 1 つの手にまとめる。 */
function groupCardEntries(
  cards: readonly Card[],
  options: CardEntriesOptions
): QuestionEntry<Card>[] {
  const counted = [...countByReference(cards)];
  if (options.sortsByCardId) {
    counted.sort(([left], [right]) => compareCardIds(left, right));
  }
  return counted.map(([card, count]) => ({
    choosableCount: options.mustHaveDistinctTypes
      ? 1
      : Math.min(count, options.maxCount),
    label: describeCardWithId(card),
    value: card,
  }));
}

/**
 * タイプの違うエネルギーを選ぶ依頼で、選べるタイプの数。タイプの判定を書き直さないように、骨組みの判定
 * (hasDistinctProvidedTypes)が真のままでいられる枚数を数える。
 */
function countChoosableDistinctTypes(cards: readonly Card[]): number {
  const kept: Card[] = [];
  for (const card of new Set(cards)) {
    if (hasDistinctProvidedTypes([...kept, card])) {
      kept.push(card);
    }
  }
  return kept.length;
}

function describePokemonWithPlace(
  state: GameState,
  pokemon: PokemonInPlay
): string {
  const index = state.listPokemonInPlay().indexOf(pokemon);
  if (index === -1) {
    throw new Error(`場にいないポケモン ${pokemon.name} が候補にある`);
  }
  return `${describePlaceInPlayAt(state, index)} の ${pokemon.name}`;
}

function describeDiscardsForDamage(
  state: GameState,
  discards: NonNullable<CardChoiceRequest["discardsForDamage"]>
): string {
  const laterHolders =
    discards.laterHolders.length === 0
      ? "なし"
      : discards.laterHolders
          .map(
            ({ choosableCount, pokemon }) =>
              `${describePokemonWithPlace(state, pokemon)}(選べる枚数 ${choosableCount})`
          )
          .join("、");
  return [
    `このワザでここまでに選んだ枚数 ${discards.chosenSoFar}、この後のポケモンから選べる枚数 ${discards.choosableLater}、1 枚あたりのダメージ ${discards.damagePerCard}。`,
    `候補のエネルギーがついているポケモン: ${describePokemonWithPlace(state, discards.holder)}。`,
    `この後に問い合わせるポケモン: ${laterHolders}`,
  ].join("");
}

const LOST_FROM_NOTES = {
  attachedEnergies: "選んだエネルギーはポケモンから失う",
  hand: "選んだカードは手札から失う",
} as const;

/** 骨組みがカードの選択で選ぶ側に渡す、候補と数のほかの情報を文にする。 */
function listCardChoiceNotes(
  state: GameState,
  request: CardChoiceRequest
): string[] {
  const notes: string[] = [];
  if (request.fromDeck === true) {
    notes.push("山札を探して選ぶ");
  }
  if (request.fromDeck === "top") {
    notes.push(
      "山札の上から見たカードのうち、条件に合うカードの中から選ぶ(見たカードのすべては、「対戦の状況」の「山札の上の、何のカードか分かっているカード」にある)"
    );
  }
  if (request.losesChosenFrom !== undefined) {
    notes.push(LOST_FROM_NOTES[request.losesChosenFrom]);
  }
  if (request.mustHaveDistinctTypes) {
    notes.push("選ぶエネルギーは、タイプがすべて違う必要がある");
  }
  if (request.candidatesOfLaterChoices !== undefined) {
    const laterCandidates = [
      ...countByReference(request.candidatesOfLaterChoices),
    ]
      .sort(([left], [right]) => compareCardIds(left, right))
      .map(([card, count]) => `${describeCardWithId(card)}×${count}`)
      .join("、");
    notes.push(
      `同じ効果の、この後の選択で候補になるカード: ${laterCandidates}`
    );
  }
  if (request.discardsForDamage !== undefined) {
    notes.push(describeDiscardsForDamage(state, request.discardsForDamage));
  }
  return notes;
}

const POKEMON_ROLE_NOTES = {
  energyRecipient: "選んだポケモンにエネルギーがつく",
  newActive: "選んだポケモンがバトル場に出る",
  returnedToHand: "選んだポケモンは、ついているカードごと手札に戻る",
} as const;

const OPPONENT_FIELD_POSITION_LABELS = {
  active: "相手のバトル場のダメージ",
  bench: "相手のベンチのダメージ",
} as const;

function buildCardsQuestion(
  state: GameState,
  request: CardChoiceRequest
): Question<Card> {
  const mustHaveDistinctTypes = request.mustHaveDistinctTypes === true;
  // 骨組みが渡す上限は候補の枚数までで、候補が同じタイプだけだと、渡された上限まで選べない
  const maxCount = mustHaveDistinctTypes
    ? Math.min(
        request.maxCount,
        countChoosableDistinctTypes(request.candidates)
      )
    : request.maxCount;
  return {
    entries: groupCardEntries(request.candidates, {
      maxCount,
      mustHaveDistinctTypes,
      sortsByCardId: request.fromDeck === true,
    }),
    ...(mustHaveDistinctTypes
      ? {
          findProblemOfValues: (values: readonly Card[]) =>
            hasDistinctProvidedTypes(values)
              ? undefined
              : "同じタイプのエネルギーを 2 枚選んだ",
        }
      : {}),
    kind: "cards",
    maxCount,
    minCount: Math.min(request.minCount, maxCount),
    notes: listCardChoiceNotes(state, request),
    purpose: request.purpose,
  };
}

function buildPokemonQuestion(
  state: GameState,
  request: PokemonChoiceRequest
): Question<PokemonInPlay> {
  // 骨組みは同じ個体を候補に 2 回以上入れることがある(ふしぎなアメ)。同じ個体は 1 つの手にまとめる
  const candidates = [...new Set(request.candidates)];
  return {
    entries: candidates.map((pokemon) => ({
      choosableCount: 1,
      label: describePokemonWithPlace(state, pokemon),
      value: pokemon,
    })),
    kind: "pokemon",
    maxCount: Math.min(request.maxCount, candidates.length),
    minCount: Math.min(request.minCount, candidates.length),
    notes: request.role === undefined ? [] : [POKEMON_ROLE_NOTES[request.role]],
    purpose: request.purpose,
  };
}

function describeUsableAttack({ attack, usedAs }: UsableAttack): string {
  return usedAs === undefined
    ? `ワザ ${attack.name} を使う`
    : `ワザ ${usedAs.name}(${attack.name}) を使う`;
}

/** 手の番号を、問い合わせの手に直す。番号が一覧にあることは、先に findProblemOfChosenMove で確かめる。 */
function findEntryOfNumber<Value>(
  question: Question<Value>,
  chosenNumber: number
): QuestionEntry<Value> {
  const entry = question.entries[chosenNumber - 1];
  if (entry === undefined) {
    throw new Error(`選べる手の一覧に無い番号 ${chosenNumber}`);
  }
  return entry;
}

/** 並びを先頭から答える判断基準と、なぞった記録の読み口を作る。テストが、組んだ場に直接使えるように公開する。 */
export function createChosenMovesReplayPolicy(moves: readonly ChosenMove[]): {
  readonly countUnusedMoves: () => number;
  readonly policy: PlayingPolicy;
  /** events(GameState の events か、対戦の結果の events)に、ここまでの注記の対応と、最後の手を使った時点の行の数を添える。 */
  readonly readHistory: (events: readonly string[]) => ReplayedHistory;
} {
  const chosenMoveNotesByEventIndex = new Map<number, ChosenMoveNote>();
  let usedMoveCount = 0;
  let eventCountAtLastMove = 0;

  /**
   * 問い合わせに答える。選び方が 1 通りなら、並びを使わずにそれを返す(move は undefined)。そうでなければ並びの次の手を使い、
   * 並びが尽きていれば ChoiceNotYetMade を投げる。
   */
  const answer = <Value>(
    state: GameState,
    question: Question<Value>
  ): {
    readonly labels: readonly string[];
    readonly move: ChosenMove | undefined;
    readonly values: readonly Value[];
  } => {
    const onlyWay = findOnlyWayToChoose(question);
    if (onlyWay !== undefined) {
      return { labels: [], move: undefined, values: onlyWay };
    }
    const pendingChoice = toPendingChoice(question);
    const move = moves[usedMoveCount];
    if (move === undefined) {
      throw new ChoiceNotYetMade(pendingChoice, state);
    }
    const problemOfNumbers = findProblemOfChosenMove(pendingChoice, move);
    if (problemOfNumbers !== undefined) {
      throw new InvalidChosenMove(
        `${usedMoveCount + 1} 手目: ${problemOfNumbers}`
      );
    }
    const entries = move.chosenNumbers.map((chosenNumber) =>
      findEntryOfNumber(question, chosenNumber)
    );
    const values = entries.map(({ value }) => value);
    const problemOfValues = question.findProblemOfValues?.(values);
    if (problemOfValues !== undefined) {
      throw new InvalidChosenMove(
        `${usedMoveCount + 1} 手目: ${problemOfValues}`
      );
    }
    usedMoveCount += 1;
    eventCountAtLastMove = state.events.length;
    return { labels: entries.map(({ label }) => label), move, values };
  };

  /** 骨組みが次に書く行の下に、理由を置く。尋ねずに進めた選択(move が undefined)には置かない。 */
  const noteReasonUnderNextEvent = (
    state: GameState,
    move: ChosenMove | undefined,
    chosenOptionLabel?: string
  ): void => {
    if (move === undefined) {
      return;
    }
    chosenMoveNotesByEventIndex.set(state.events.length, {
      ...(chosenOptionLabel === undefined ? {} : { chosenOptionLabel }),
      reason: move.reason,
    });
  };

  /** 骨組みが履歴に書かない選択の行を足し、その下に理由を置く。尋ねずに進めた選択(move が undefined)では何もしない。 */
  const recordChoiceWithReason = (
    state: GameState,
    line: string,
    move: ChosenMove | undefined
  ): void => {
    if (move === undefined) {
      return;
    }
    noteReasonUnderNextEvent(state, move);
    state.record(line);
  };

  /** 番の中の行動を 1 つ選んで行う。「番を終える」を選んだら false を返す。 */
  const performNextTurnAction = (context: EffectContext): boolean => {
    const { state } = context;
    const { move, values } = answer<PlayerAction>(state, {
      entries: listAvailableActions(context).map((available) => ({
        choosableCount: 1,
        label: describeActionWithPlaces(state, available),
        value: available,
      })),
      kind: "turnAction",
      maxCount: 1,
      minCount: 1,
      notes: [],
      purpose:
        "この番に次に行う行動(「番を終える」を選ぶと、ワザを選ぶところへ進む)",
    });
    const [action] = values;
    if (action === undefined || action.kind === "endTurn") {
      recordChoiceWithReason(state, "番を終える", move);
      return false;
    }
    const labelWithPlaces = describeActionWithPlaces(state, action);
    // 骨組みの行には場のポケモンの場所が出ないので、場所を書く行動だけ、エージェントに見せた文を残す
    noteReasonUnderNextEvent(
      state,
      move,
      labelWithPlaces === describeAction(state, action)
        ? undefined
        : labelWithPlaces
    );
    const eventCountBeforeAction = state.events.length;
    performAction(context, action);
    if (state.events.length === eventCountBeforeAction) {
      // 理由は行動の最初の行の下に置く。行が増えていなければ、置く行が無い
      throw new Error("行動が履歴に 1 行も書かなかった");
    }
    return true;
  };

  const policy: PlayingPolicy = {
    chooseActiveAtSetup: (state, basics) => {
      const { move, values } = answer(state, {
        entries: groupCardEntries(basics, { maxCount: 1 }),
        kind: "activeAtSetup",
        maxCount: 1,
        minCount: 1,
        notes: [],
        purpose: "対戦の準備でバトル場に出すたねポケモン",
      });
      const [chosen] = values;
      if (chosen === undefined) {
        throw new Error("バトル場に出すたねポケモンの候補が無い");
      }
      noteReasonUnderNextEvent(state, move);
      return chosen;
    },
    chooseAttack: (context) => {
      const { state } = context;
      const { move, values } = answer<UsableAttack | undefined>(state, {
        entries: [
          ...listUsableAttacksOfActive(context).map((usableAttack) => ({
            choosableCount: 1,
            label: describeUsableAttack(usableAttack),
            value: usableAttack,
          })),
          { choosableCount: 1, label: "ワザを使わない", value: undefined },
        ],
        kind: "attack",
        maxCount: 1,
        minCount: 1,
        notes: [],
        purpose: "この番に使うワザ(使わなくてもよい)",
      });
      noteReasonUnderNextEvent(state, move);
      return values[0];
    },
    chooseBenchAtSetup: (state, basics) => {
      const maxCount = Math.min(basics.length, countEmptyBenchSlots(state));
      const { move, values } = answer(state, {
        entries: groupCardEntries(basics, { maxCount }),
        kind: "benchAtSetup",
        maxCount,
        minCount: 0,
        notes: [],
        purpose:
          "対戦の準備でベンチに出すたねポケモン(出す順に選ぶ。出さなくてもよい)",
      });
      if (values.length === 0) {
        recordChoiceWithReason(state, "準備でベンチにポケモンを出さない", move);
      } else {
        noteReasonUnderNextEvent(state, move);
      }
      return values;
    },
    chooseCards: (state, request) => {
      const { move, values } = answer(
        state,
        buildCardsQuestion(state, request)
      );
      recordChoiceWithReason(
        state,
        `選択: ${request.purpose} → ${values.length === 0 ? "選ばない" : joinCardNames(values)}`,
        move
      );
      return values;
    },
    chooseOpponentFieldPositionForDamage: (state, request) => {
      const { labels, move, values } = answer(state, {
        entries: request.candidates.map((position) => ({
          choosableCount: 1,
          label: OPPONENT_FIELD_POSITION_LABELS[position],
          value: position,
        })),
        kind: "opponentFieldPosition",
        maxCount: 1,
        minCount: 1,
        notes: [],
        purpose: request.purpose,
      });
      const [chosen] = values;
      if (chosen === undefined) {
        throw new Error("足す先の候補が無い");
      }
      recordChoiceWithReason(
        state,
        `選択: ${request.purpose} → ${labels.join("、")}`,
        move
      );
      return chosen;
    },
    choosePokemon: (state, request) => {
      const { labels, move, values } = answer(
        state,
        buildPokemonQuestion(state, request)
      );
      recordChoiceWithReason(
        state,
        `選択: ${request.purpose} → ${labels.length === 0 ? "選ばない" : labels.join("、")}`,
        move
      );
      return values;
    },
    choosePokemonToPromoteAfterKnockOut: (state, candidates) => {
      const { labels, move, values } = answer(state, {
        entries: candidates.map((pokemon) => ({
          choosableCount: 1,
          label: describePokemonWithPlace(state, pokemon),
          value: pokemon,
        })),
        kind: "pokemonToPromote",
        maxCount: 1,
        minCount: 1,
        notes: [],
        purpose: "きぜつした後にバトル場に出すベンチポケモン",
      });
      const [chosen] = values;
      if (chosen === undefined) {
        throw new Error(
          "きぜつした後にバトル場に出すベンチポケモンの候補が無い"
        );
      }
      // 骨組みの行(「空いたバトル場に ○○ を出す」)には場所が出ないので、エージェントに見せた文を残す
      noteReasonUnderNextEvent(state, move, labels[0]);
      return chosen;
    },
    choosesToApplyOptionalEffect: (state, purpose, effect) => {
      const { move, values } = answer(state, {
        entries: [
          { choosableCount: 1, label: "効果を起こす", value: true },
          { choosableCount: 1, label: "効果を起こさない", value: false },
        ],
        kind: "optionalEffect",
        maxCount: 1,
        minCount: 1,
        notes:
          effect === undefined ? [] : [`効果の翻訳: ${JSON.stringify(effect)}`],
        purpose: `${purpose} の効果を起こすか`,
      });
      const applies = values[0] === true;
      recordChoiceWithReason(
        state,
        `選択: ${purpose} の効果を起こすか → ${applies ? "起こす" : "起こさない"}`,
        move
      );
      return applies;
    },
    playTurn: (context) => {
      // 並びの手は有限で、尽きれば answer が ChoiceNotYetMade を投げるので、回数の上限は置かない
      let continuesTurn = true;
      while (continuesTurn) {
        continuesTurn = performNextTurnAction(context);
      }
    },
  };

  return {
    countUnusedMoves: () => moves.length - usedMoveCount,
    policy,
    readHistory: (events) => ({
      chosenMoveNotesByEventIndex,
      eventCountAtLastMove,
      events,
    }),
  };
}

/** 対戦を最初から、並びのとおりになぞる。並びが尽きた所の場面か、勝敗を返す。 */
export function replayChosenMoves(
  game: ChosenMovesGame,
  moves: readonly ChosenMove[]
): ChosenMovesReplayOutcome {
  const replay = createChosenMovesReplayPolicy(moves);
  // 計測の履歴と同じ形にするため、計測と同じ 2 つの包みで包む(scripts/playing-policy-measurement-worker.ts)
  const policy = createPolicyRecordingTurnStart(
    createPolicyRecordingUnusedAttacks(replay.policy)
  );
  try {
    const result = runBattleStyleSoloPlayTrial({
      cards: game.cards,
      // 並びをなぞる判断基準は乱数を使わないので、判断基準の種は使わない
      createPolicy: () => policy,
      trialSeed: game.trialSeed,
      wentFirst: game.wentFirst,
    });
    const unusedMoveCount = replay.countUnusedMoves();
    if (unusedMoveCount > 0) {
      // 勝敗が決まった後に手が残る並びは、この対戦の並びではない
      throw new InvalidChosenMove(
        `勝敗が決まった後に手が ${unusedMoveCount} 個残っている`
      );
    }
    return {
      history: replay.readHistory(result.events),
      kind: "decided",
      result,
    };
  } catch (error) {
    if (error instanceof ChoiceNotYetMade) {
      return {
        history: replay.readHistory(error.state.events),
        kind: "awaitingChoice",
        pendingChoice: error.pendingChoice,
        state: error.state,
      };
    }
    throw error;
  }
}

/** 並びの末尾に手を 1 つ足して進める。足せないときは、並びを変えずに、足せない理由を返す。 */
export function appendChosenMove(
  game: ChosenMovesGame,
  moves: readonly ChosenMove[],
  move: ChosenMove
):
  | { readonly kind: "accepted"; readonly outcome: ChosenMovesReplayOutcome }
  | { readonly kind: "rejected"; readonly problem: string } {
  const current = replayChosenMoves(game, moves);
  if (current.kind === "decided") {
    return {
      kind: "rejected",
      problem: "勝敗が決まっているので、手を足せない",
    };
  }
  const problem = findProblemOfChosenMove(current.pendingChoice, move);
  if (problem !== undefined) {
    return { kind: "rejected", problem };
  }
  try {
    return {
      kind: "accepted",
      outcome: replayChosenMoves(game, [...moves, move]),
    };
  } catch (error) {
    // 骨組みが課す条件に合わない手(タイプの違うエネルギーを選ぶ依頼で同じタイプを選ぶ、など)
    if (error instanceof InvalidChosenMove || error instanceof IllegalMove) {
      return { kind: "rejected", problem: error.message };
    }
    throw error;
  }
}
