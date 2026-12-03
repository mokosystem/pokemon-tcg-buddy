import { describe, expect, test } from "bun:test";
import { calculateOpponentAttackDamage } from "./battle-style-solo-play-rules.ts";
import { cardRecordTable } from "./card-record-table.ts";
import {
  activeOf,
  buildRecordedCard,
  buildState,
  type FieldSetup,
} from "./card-test-support.ts";
import type { Card } from "./cards.ts";
import type { ChosenMove } from "./chosen-moves-file.ts";
import {
  ChoiceNotYetMade,
  createChosenMovesReplayPolicy,
  type PendingChoice,
} from "./chosen-moves-replay.ts";
import {
  formatPendingChoiceLines,
  formatVisibleSituationLines,
} from "./pending-choice-scene.ts";
import { type GameState, PRIZE_COUNT } from "./state.ts";

// カードの事実は、カードの記録(src/card-records/)を 2026-12-03 に読んで確かめた。括弧はカード ID
/** ヒトカゲ(048351): たねポケモン、HP 80。 */
const charmander = buildRecordedCard("048351");
const meowthEx = buildRecordedCard("049694");
const fireEnergy = buildRecordedCard("050746");
const darknessEnergy = buildRecordedCard("047909");
/** ハイパーボール(050742): 手札を 2 枚トラッシュし、山札からポケモンを 1 枚まで手札に加える。 */
const ultraBall = buildRecordedCard("050742");
const switchCard = buildRecordedCard("050744");
/** ボスの指令(050467): サポート。 */
const bossOrders = buildRecordedCard("050467");
/** アカマツ(049412): 山札から、タイプの違う基本エネルギーを 2 枚まで選ぶ。 */
const crispin = buildRecordedCard("049412");
/** ポケギア3.0(049376): 山札の上から数枚を見て、サポートを 1 枚まで手札に加える。 */
const pokegear = buildRecordedCard("049376");
/** ヒーローマント(045281): ポケモンのどうぐ。つけているポケモンの最大 HP を 100 大きくする。 */
const heroCape = buildRecordedCard("045281");
/** 夜のアカデミー(045939): スタジアム。 */
const academyAtNight = buildRecordedCard("045939");

function moveOf(...chosenNumbers: number[]): ChosenMove {
  return { chosenNumbers, reason: "理由" };
}

/** 場を組み、並びのとおりに番の中の行動を進めて、並びが尽きた所の選択と対戦の状態を返す。 */
function sceneInTurn(
  setup: FieldSetup,
  moves: readonly ChosenMove[]
): { readonly pendingChoice: PendingChoice; readonly state: GameState } {
  const state = buildState(setup);
  const { policy } = createChosenMovesReplayPolicy(moves);
  try {
    policy.playTurn({ choices: policy, state });
  } catch (error) {
    if (error instanceof ChoiceNotYetMade) {
      return { pendingChoice: error.pendingChoice, state };
    }
    throw error;
  }
  throw new Error("選択を尋ねられずに終わった");
}

function benchChoiceAtSetup(basics: readonly Card[]): PendingChoice {
  const state = buildState({});
  try {
    createChosenMovesReplayPolicy([]).policy.chooseBenchAtSetup(state, basics);
  } catch (error) {
    if (error instanceof ChoiceNotYetMade) {
      return error.pendingChoice;
    }
    throw error;
  }
  throw new Error("選択を尋ねられずに終わった");
}

/** ポケギア3.0 が山札の上から見る枚数。数をテストに書き直さないように、カードの記録から読む。 */
function lookCountOfPokegear(): number {
  const { record } = pokegear;
  const cardEffect =
    "cardEffects" in record ? record.cardEffects[0] : undefined;
  const [step] =
    cardEffect !== undefined && "effect" in cardEffect
      ? cardEffect.effect.steps
      : [];
  if (step?.operation !== "lookAtDeckTopAndTakeIntoHand") {
    throw new Error("ポケギア3.0 の記録が、山札の上から見る操作でない");
  }
  return step.lookCount;
}

describe("選ぶことと選べる手の文章", () => {
  test("種類、目的、選ぶ数、そのほかの情報を書き、選べる手に 1 から番号を振る", () => {
    const { pendingChoice } = sceneInTurn(
      {
        active: charmander,
        deck: [charmander],
        hand: [ultraBall, fireEnergy, darknessEnergy, bossOrders],
      },
      [moveOf(1)]
    );
    expect(formatPendingChoiceLines(pendingChoice)).toEqual([
      "## 選ぶこと",
      "",
      "- 種類: 効果の中のカードの選択",
      "- 目的: ハイパーボール: トラッシュする手札",
      "- 選ぶ数: 2",
      "- そのほかの情報: 選んだカードは手札から失う",
      "",
      "## 選べる手",
      "",
      "1. 基本炎エネルギー(050746)",
      "2. 基本悪エネルギー(047909)",
      "3. ボスの指令(050467)",
    ]);
  });

  test("選ぶ数の下限と上限が違えば範囲で書き、同じ番号を 2 回以上選べる手には回数を添える", () => {
    const lines = formatPendingChoiceLines(
      benchChoiceAtSetup([charmander, charmander, charmander, charmander])
    );
    expect(lines).toContain("- 種類: 対戦の準備でベンチに出すたねポケモン");
    expect(lines).toContain("- 選ぶ数: 0〜4");
    expect(lines).toContain("1. ヒトカゲ(048351)(同じ番号を 4 回まで選べる)");
    expect(
      formatPendingChoiceLines(
        benchChoiceAtSetup([charmander, charmander, meowthEx])
      )
    ).toContain("- 選ぶ数: 0〜3");
  });

  test("タイプの違うエネルギーを選ぶ場面では、どの手にも同じ番号を選べる回数を添えない", () => {
    const lines = formatPendingChoiceLines(
      sceneInTurn(
        {
          active: charmander,
          deck: [fireEnergy, fireEnergy, darknessEnergy],
          hand: [crispin],
        },
        [moveOf(1)]
      ).pendingChoice
    );
    expect(lines).toContain("- 選ぶ数: 0〜2");
    expect(lines.some((line) => line.includes("同じ番号を"))).toBe(false);
    expect(
      formatPendingChoiceLines(
        sceneInTurn(
          {
            active: charmander,
            deck: [fireEnergy, fireEnergy],
            hand: [crispin],
          },
          [moveOf(1)]
        ).pendingChoice
      )
    ).toContain("- 選ぶ数: 0〜1");
  });
});

describe("対戦の状況の文章", () => {
  test("プレイヤーに見える項目を書く", () => {
    const state = buildState({
      active: charmander,
      bench: [meowthEx],
      deck: [switchCard, bossOrders, charmander],
      discard: [ultraBall, fireEnergy, fireEnergy],
      hand: [fireEnergy, fireEnergy, bossOrders],
      turn: 3,
      wentFirst: true,
    });
    state.prizes.splice(0, state.prizes.length, meowthEx, meowthEx, charmander);
    activeOf(state).damage = 30;
    activeOf(state).energies.push(fireEnergy, fireEnergy);
    activeOf(state).tool = heroCape;
    state.stadium = academyAtNight;
    state.opponentTurnCount = 2;
    state.opponentFieldDamage.active = 120;
    state.opponentFieldDamage.bench = 40;
    state.opponentRemainingPrizeCount = 4;
    state.hasAttachedEnergy = true;
    expect(formatVisibleSituationLines(state)).toEqual([
      "## 対戦の状況",
      "",
      "- 先攻・後攻: 先攻",
      "- 番: 自分の 3 回目の番(相手の番は 2 回終わっている)",
      `- 自分のバトル場: ヒトカゲ(最大 HP ${charmander.hp + 100}、ダメージ 30、エネルギー 基本炎エネルギー×2、ポケモンのどうぐ ヒーローマント)`,
      `- 自分のベンチ 1: ニャースex(最大 HP ${meowthEx.hp}、ダメージ 0、エネルギー なし、ポケモンのどうぐ なし)`,
      "- 手札 3 枚: 基本炎エネルギー×2、ボスの指令",
      "- トラッシュ 3 枚: ハイパーボール、基本炎エネルギー×2",
      "- スタジアム: 夜のアカデミー",
      "- 山札 3 枚",
      "- サイドの残り: 自分 3 枚、相手 4 枚",
      "- 相手のバトル場のダメージ 120、相手のベンチのダメージ 40",
      `- 次の相手の攻撃のダメージ: ${calculateOpponentAttackDamage(3)}`,
      "- この番に済ませたこと: 手札からエネルギーをつけた(済み)、サポートを使った(まだ)、にげた(まだ)",
      "- 見えていないカード(山札とサイドを合わせて 6 枚。どちらにあるかは分からない。山札の上の、何のカードか分かっているカードは含まない): ヒトカゲ×2、ニャースex×2、ボスの指令、ポケモンいれかえ",
    ]);
  });

  test("場と手札とトラッシュが空なら「なし」と書き、相手の番ではこの番に済ませたことを書かない", () => {
    const state = buildState({ wentFirst: false });
    state.turnOwner = "opponent";
    state.opponentTurnCount = 2;
    const lines = formatVisibleSituationLines(state);
    expect(lines).toContain("- 先攻・後攻: 後攻");
    expect(lines).toContain("- 番: 相手の 2 回目の番");
    expect(lines).toContain("- 自分のバトル場: なし");
    expect(lines).toContain("- 自分のベンチ: なし");
    expect(lines).toContain("- 手札 0 枚: なし");
    expect(lines).toContain("- トラッシュ 0 枚: なし");
    expect(lines).toContain("- スタジアム: なし");
    expect(lines.some((line) => line.includes("この番に済ませたこと"))).toBe(
      false
    );
  });

  /** 山札とサイドに、名前の違うカードを置いた場。 */
  const buildFieldWithDeckAndPrizes = (
    deck: FieldSetup["deck"],
    prizes: readonly Card[]
  ) => {
    const state = buildState({ active: charmander, deck: deck ?? [] });
    state.prizes.splice(0, state.prizes.length, ...prizes);
    return state;
  };

  test("山札の並びだけが違う場から、同じ文章になる", () => {
    const prizes = [meowthEx];
    expect(
      formatVisibleSituationLines(
        buildFieldWithDeckAndPrizes(
          [switchCard, bossOrders, fireEnergy, bossOrders],
          prizes
        )
      )
    ).toEqual(
      formatVisibleSituationLines(
        buildFieldWithDeckAndPrizes(
          [bossOrders, fireEnergy, bossOrders, switchCard],
          prizes
        )
      )
    );
  });

  test("山札をすべて見る前は、山札の 1 枚とサイドの 1 枚を入れ替えた場から、同じ文章になる", () => {
    const first = buildFieldWithDeckAndPrizes(
      [switchCard, bossOrders],
      [meowthEx, fireEnergy]
    );
    const swapped = buildFieldWithDeckAndPrizes(
      [meowthEx, bossOrders],
      [switchCard, fireEnergy]
    );
    expect(formatVisibleSituationLines(first)).toEqual(
      formatVisibleSituationLines(swapped)
    );

    // 山札をすべて見た後は、山札にあるカードとサイドにあるカードを分けて書くので、2 つの場の文章が違う
    first.noteWholeDeckSeen();
    swapped.noteWholeDeckSeen();
    const linesOfFirst = formatVisibleSituationLines(first);
    expect(linesOfFirst).toContain(
      "- 山札にあるカード 2 枚(並びは分からない。山札の上の、何のカードか分かっているカードは含まない): ボスの指令、ポケモンいれかえ"
    );
    expect(linesOfFirst).toContain(
      "- サイドにあるカード 2 枚: ニャースex、基本炎エネルギー"
    );
    expect(linesOfFirst).not.toEqual(formatVisibleSituationLines(swapped));
  });

  test("山札の上から見たカードは上から順にすべて書き、見えていないカードには数えない", () => {
    const lookCount = lookCountOfPokegear();
    const lookedCards = [
      bossOrders,
      ...Array.from({ length: lookCount - 1 }, (_, index) =>
        index % 2 === 0 ? fireEnergy : switchCard
      ),
    ];
    const { pendingChoice, state } = sceneInTurn(
      {
        active: charmander,
        deck: [...lookedCards, meowthEx],
        hand: [pokegear],
      },
      [moveOf(1)]
    );
    state.prizes.splice(0, state.prizes.length);
    expect(pendingChoice.options).toEqual([
      { choosableCount: 1, label: "ボスの指令(050467)" },
    ]);
    const lines = formatVisibleSituationLines(state);
    expect(lines).toContain(
      `- 山札の上の、何のカードか分かっているカード ${lookCount} 枚(上から順): ${lookedCards.map((card) => `${card.name}(${card.cardId})`).join("、")}`
    );
    expect(lines.at(-1)).toBe(
      "- 見えていないカード(山札とサイドを合わせて 1 枚。どちらにあるかは分からない。山札の上の、何のカードか分かっているカードは含まない): ニャースex"
    );
  });

  test("対戦の準備の間は、サイドをまだ置いていないことを書く", () => {
    const state = buildState({
      deck: [charmander, fireEnergy],
      hand: [charmander],
      turn: 0,
    });
    state.prizes.splice(0, state.prizes.length);
    const lines = formatVisibleSituationLines(state);
    expect(lines).toContain("- 番: 対戦の準備");
    expect(lines).toContain(
      `- サイドの残り: 自分 ${PRIZE_COUNT} 枚(対戦の準備の後に、山札の上から置く。今の山札の枚数は、サイドになるカードを含む)、相手 ${PRIZE_COUNT} 枚`
    );
    expect(lines.some((line) => line.includes("この番に済ませたこと"))).toBe(
      false
    );
  });

  test("テストで使うカードの記録が、前提のとおりである", () => {
    expect(cardRecordTable.get("045281")?.category).toBe("ポケモンのどうぐ");
    expect(cardRecordTable.get("045939")?.category).toBe("スタジアム");
    expect(cardRecordTable.get("050467")?.category).toBe("サポート");
  });
});
