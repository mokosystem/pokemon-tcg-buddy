import { describe, expect, test } from "bun:test";
import {
  calculateOpponentAttackDamage,
  playOpponentTurn,
} from "./battle-style-solo-play-rules.ts";
import { listUsableAttacksOfActive, useAttack } from "./card-effects.ts";
import {
  activeOf,
  benchAt,
  buildRecordedCard,
  buildState,
  type FieldSetup,
  namesOf,
} from "./card-test-support.ts";
import type { ChosenMove } from "./chosen-moves-file.ts";
import {
  appendChosenMove,
  ChoiceNotYetMade,
  type ChosenMovesGame,
  createChosenMovesReplayPolicy,
  findProblemOfChosenMove,
  InvalidChosenMove,
  type PendingChoice,
  replayChosenMoves,
} from "./chosen-moves-replay.ts";
import type { EffectContext } from "./effect-choices.ts";
import { placeBenchAtSetup } from "./engine.ts";
import {
  describeActionWithPlaces,
  listAvailableActions,
} from "./player-actions.ts";
import type { GameState } from "./state.ts";
import { createPolicyRecordingUnusedAttacks } from "./unused-action-recording.ts";

// カードの事実は、カードの記録(src/card-records/)を 2026-12-03 に読んで確かめた。括弧はカード ID
/** ヒトカゲ(048351): たねポケモン、HP 80。ワザ「ひだね」は炎エネルギー 1 個で使える。 */
const charmander = buildRecordedCard("048351");
/** ニャースex(049694): たねポケモン。特性「おくのてキャッチ」は、手札からベンチに出したときに、山札からサポートを 1 枚まで手札に加える。 */
const meowthEx = buildRecordedCard("049694");
const fireEnergy = buildRecordedCard("050746");
const darknessEnergy = buildRecordedCard("047909");
/** ハイパーボール(050742。記録は goods/050461.json): 手札を 2 枚トラッシュし、山札からポケモンを 1 枚まで手札に加える。 */
const ultraBall = buildRecordedCard("050742");
/** ポケモンいれかえ(050744。記録は goods/049602.json): バトルポケモンをベンチポケモンと入れ替える。 */
const switchCard = buildRecordedCard("050744");
/** ふしぎなアメ(050423。記録は goods/050462.json): 手札の 2 進化ポケモンを、場のたねポケモンにのせて進化させる。 */
const rareCandy = buildRecordedCard("050423");
/** メガリザードンXex(048353): 2 進化。ヒトカゲから進化していく系統。 */
const megaCharizardXEx = buildRecordedCard("048353");
/** ボスの指令(050467): サポート。 */
const bossOrders = buildRecordedCard("050467");
/** アカマツ(049412): 山札から、タイプの違う基本エネルギーを 2 枚まで選ぶ。 */
const crispin = buildRecordedCard("049412");
/** メガレックウザex(050396): 特性「はしゃのほうこう」は、手札からベンチに出したときに、山札の上から数枚を見て、基本エネルギーを自分につける。 */
const megaRayquazaEx = buildRecordedCard("050396");
/** マシマシラ(049074): 特性「アドレナブレイン」は、自分に悪エネルギーがついているときに、自分のポケモンのダメカンを相手の場に移す。足す先は相手のバトル場かベンチ。 */
const munkidori = buildRecordedCard("049074");

const END_TURN = "番を終える";

function moveOf(...chosenNumbers: number[]): ChosenMove {
  return { chosenNumbers, reason: `${chosenNumbers.join(",")} を選ぶ理由` };
}

function replayOn(state: GameState, moves: readonly ChosenMove[]) {
  const replay = createChosenMovesReplayPolicy(moves);
  const context: EffectContext = { choices: replay.policy, state };
  return { ...replay, context };
}

/** 並びが尽きた所で尋ねられた選択。尋ねられずに終わったら、テストを落とす。 */
function pendingChoiceOf(run: () => unknown): PendingChoice {
  try {
    run();
  } catch (error) {
    if (error instanceof ChoiceNotYetMade) {
      return error.pendingChoice;
    }
    throw error;
  }
  throw new Error("選択を尋ねられずに終わった");
}

/** 場を組み、並びのとおりに番の中の行動を進めて、並びが尽きた所で尋ねられた選択を返す。 */
function pendingChoiceInTurn(
  setup: FieldSetup,
  moves: readonly ChosenMove[]
): PendingChoice {
  const { context, policy } = replayOn(buildState(setup), moves);
  return pendingChoiceOf(() => policy.playTurn(context));
}

function labelsOf(pendingChoice: PendingChoice): string[] {
  return pendingChoice.options.map(({ label }) => label);
}

function numberOfLabel(pendingChoice: PendingChoice, label: string): number {
  const index = labelsOf(pendingChoice).indexOf(label);
  if (index === -1) {
    throw new Error(`選べる手に ${label} が無い`);
  }
  return index + 1;
}

/** 注記のある履歴の行と、その注記。 */
function notedEventsOf(
  state: GameState,
  replay: ReturnType<typeof createChosenMovesReplayPolicy>
) {
  return [...replay.readHistory(state.events).chosenMoveNotesByEventIndex].map(
    ([eventIndex, note]) => ({ event: state.events[eventIndex], note })
  );
}

describe("準備で選ぶ場面", () => {
  test("バトル場に出すたねポケモンは、同じカードを 1 つの手にまとめて尋ね、番号のカードを返す", () => {
    const basics = [charmander, charmander, meowthEx];
    const state = buildState({});
    const pendingChoice = pendingChoiceOf(() =>
      replayOn(state, []).policy.chooseActiveAtSetup(state, basics)
    );
    expect(pendingChoice).toMatchObject({
      kind: "activeAtSetup",
      maxCount: 1,
      minCount: 1,
      options: [
        { choosableCount: 1, label: "ヒトカゲ(048351)" },
        { choosableCount: 1, label: "ニャースex(049694)" },
      ],
    });
    expect(
      replayOn(state, [moveOf(2)]).policy.chooseActiveAtSetup(state, basics)
    ).toBe(meowthEx);
  });

  test("バトル場に出せるカードが 1 種類なら、尋ねずにそのカードを返し、並びを使わない", () => {
    const state = buildState({});
    const replay = replayOn(state, [moveOf(1)]);
    expect(
      replay.policy.chooseActiveAtSetup(state, [charmander, charmander])
    ).toBe(charmander);
    expect(replay.countUnusedMoves()).toBe(1);
    expect(notedEventsOf(state, replay)).toEqual([]);
  });

  test("ベンチに出すたねポケモンは、0 匹から候補の枚数までを、選んだ順に返す", () => {
    const basics = [charmander, charmander, meowthEx];
    const state = buildState({});
    expect(
      pendingChoiceOf(() =>
        replayOn(state, []).policy.chooseBenchAtSetup(state, basics)
      )
    ).toMatchObject({
      kind: "benchAtSetup",
      maxCount: 3,
      minCount: 0,
      options: [
        { choosableCount: 2, label: "ヒトカゲ(048351)" },
        { choosableCount: 1, label: "ニャースex(049694)" },
      ],
    });
    expect(
      replayOn(state, [moveOf(2, 1, 1)]).policy.chooseBenchAtSetup(
        state,
        basics
      )
    ).toEqual([meowthEx, charmander, charmander]);
  });

  test("ベンチに 1 匹も出さない手は、履歴に出さないことを書く。候補が無ければ尋ねない", () => {
    const state = buildState({});
    const replay = replayOn(state, [moveOf()]);
    expect(replay.policy.chooseBenchAtSetup(state, [charmander])).toEqual([]);
    expect(state.events.at(-1)).toContain("準備でベンチにポケモンを出さない");
    expect(replay.policy.chooseBenchAtSetup(state, [])).toEqual([]);
    expect(replay.countUnusedMoves()).toBe(0);
  });
});

describe("番の中の行動とワザを選ぶ場面", () => {
  const setup = { active: charmander, hand: [fireEnergy] };

  test("番の中の行動の手は、骨組みの行動の一覧と同じ数、同じ順で、場所を添える", () => {
    const state = buildState(setup);
    const { context, policy } = replayOn(state, []);
    const pendingChoice = pendingChoiceOf(() => policy.playTurn(context));
    expect(pendingChoice.kind).toBe("turnAction");
    expect(labelsOf(pendingChoice)).toEqual(
      listAvailableActions(context).map((action) =>
        describeActionWithPlaces(state, action)
      )
    );
    expect(labelsOf(pendingChoice)).toEqual([
      "基本炎エネルギー を バトル場 の ヒトカゲ につける",
      END_TURN,
    ]);
  });

  test("行動を選ぶと骨組みがその行動を行い、残りが「番を終える」だけなら、尋ねずに番の中の行動を終える", () => {
    const state = buildState(setup);
    const replay = replayOn(state, [moveOf(1), moveOf(1)]);
    replay.policy.playTurn(replay.context);
    expect(namesOf(activeOf(state).energies)).toEqual(["基本炎エネルギー"]);
    expect(replay.countUnusedMoves()).toBe(1);
    expect(state.events.some((event) => event.includes(END_TURN))).toBe(false);
  });

  test("「番を終える」を選ぶと、履歴に番を終えることを書き、行動は行わない", () => {
    const state = buildState(setup);
    const replay = replayOn(state, [moveOf(2)]);
    replay.policy.playTurn(replay.context);
    expect(state.hand).toEqual([fireEnergy]);
    expect(notedEventsOf(state, replay)).toEqual([
      { event: `[2] ${END_TURN}`, note: { reason: "2 を選ぶ理由" } },
    ]);
  });

  test("使うワザの手は、骨組みの使えるワザの一覧と同じ順で、最後に「ワザを使わない」がある", () => {
    const state = buildState({ active: charmander });
    activeOf(state).energies.push(fireEnergy);
    const { context, policy } = replayOn(state, []);
    const usableAttacks = listUsableAttacksOfActive(context);
    const pendingChoice = pendingChoiceOf(() => policy.chooseAttack(context));
    expect(pendingChoice.kind).toBe("attack");
    expect(labelsOf(pendingChoice)).toEqual([
      ...usableAttacks.map(({ attack }) => `ワザ ${attack.name} を使う`),
      "ワザを使わない",
    ]);
    expect(labelsOf(pendingChoice)).toEqual([
      "ワザ ひだね を使う",
      "ワザを使わない",
    ]);
    expect(
      replayOn(state, [moveOf(1)]).policy.chooseAttack(context)
    ).toMatchObject({ attack: { name: "ひだね" } });
    expect(
      replayOn(state, [moveOf(2)]).policy.chooseAttack(context)
    ).toBeUndefined();
  });
});

describe("効果の中のカードを選ぶ場面", () => {
  test("手札からトラッシュするカードを尋ね、選んだカードを手札から失うことを添える", () => {
    const pendingChoice = pendingChoiceInTurn(
      {
        active: charmander,
        deck: [charmander],
        hand: [ultraBall, fireEnergy, darknessEnergy, bossOrders],
      },
      [moveOf(1)]
    );
    expect(pendingChoice).toMatchObject({
      kind: "cards",
      maxCount: 2,
      minCount: 2,
      notes: ["選んだカードは手札から失う"],
    });
    expect(labelsOf(pendingChoice)).toEqual([
      "基本炎エネルギー(050746)",
      "基本悪エネルギー(047909)",
      "ボスの指令(050467)",
    ]);
  });

  test("同じカードから決まった枚数を選ぶしかないときは尋ねず、次の選択を尋ねる", () => {
    const pendingChoice = pendingChoiceInTurn(
      {
        active: charmander,
        deck: [meowthEx, fireEnergy, charmander],
        hand: [ultraBall, fireEnergy, fireEnergy, fireEnergy],
      },
      [moveOf(1)]
    );
    expect(pendingChoice.purpose).toContain("山札から手札に加える");
  });

  test.each([
    ["山札の並びのまま", [meowthEx, fireEnergy, charmander, charmander]],
    ["山札の並びを逆にする", [charmander, charmander, fireEnergy, meowthEx]],
  ])(
    "山札を探した候補は、カード ID の昇順に並べ、山札を探すことを添える(%s)",
    (_, deck) => {
      const pendingChoice = pendingChoiceInTurn(
        {
          active: charmander,
          deck,
          hand: [ultraBall, fireEnergy, fireEnergy, fireEnergy],
        },
        [moveOf(1)]
      );
      expect(pendingChoice).toMatchObject({
        maxCount: 1,
        minCount: 0,
        notes: ["山札を探して選ぶ"],
        options: [
          { choosableCount: 1, label: "ヒトカゲ(048351)" },
          { choosableCount: 1, label: "ニャースex(049694)" },
        ],
      });
    }
  );

  test("1 枚も選ばない手は、履歴に選ばないことを書き、その行の下に理由を置く", () => {
    const state = buildState({
      active: charmander,
      deck: [meowthEx, charmander],
      hand: [ultraBall, fireEnergy, fireEnergy, fireEnergy],
    });
    const replay = replayOn(state, [moveOf(1), moveOf(), moveOf(1)]);
    replay.policy.playTurn(replay.context);
    expect(notedEventsOf(state, replay)).toContainEqual({
      event: "[2] 選択: ハイパーボール: 山札から手札に加えるカード → 選ばない",
      note: { reason: " を選ぶ理由" },
    });
  });

  test("同じカードの手の選べる数は、候補の枚数と選ぶ数の上限の小さい方", () => {
    const pendingChoice = pendingChoiceInTurn(
      {
        active: charmander,
        deck: [charmander],
        hand: [ultraBall, fireEnergy, fireEnergy, fireEnergy, darknessEnergy],
      },
      [moveOf(1)]
    );
    expect(pendingChoice.options).toEqual([
      { choosableCount: 2, label: "基本炎エネルギー(050746)" },
      { choosableCount: 1, label: "基本悪エネルギー(047909)" },
    ]);
  });

  test("タイプの違うエネルギーを選ぶ場面では、同じカードが何枚あっても選べる数は 1 で、同じ番号を 2 回選ぶ手を受け付けない", () => {
    const setup = {
      active: charmander,
      deck: [fireEnergy, fireEnergy, darknessEnergy, bossOrders],
      hand: [crispin],
    };
    const state = buildState(setup);
    const { context } = replayOn(state, []);
    expect(
      listAvailableActions(context).map((action) =>
        describeActionWithPlaces(state, action)
      )
    ).toContain("アカマツ を使う");
    const pendingChoice = pendingChoiceInTurn(setup, [moveOf(1)]);
    expect(pendingChoice).toMatchObject({ maxCount: 2, minCount: 0 });
    expect(pendingChoice.notes).toContain(
      "選ぶエネルギーは、タイプがすべて違う必要がある"
    );
    expect(pendingChoice.options).toEqual([
      { choosableCount: 1, label: "基本悪エネルギー(047909)" },
      { choosableCount: 1, label: "基本炎エネルギー(050746)" },
    ]);
    const fireNumber = numberOfLabel(pendingChoice, "基本炎エネルギー(050746)");
    expect(
      findProblemOfChosenMove(pendingChoice, moveOf(fireNumber, fireNumber))
    ).toBe(`番号 ${fireNumber} は 1 回までしか選べない`);
  });

  test("タイプの違うエネルギーを選ぶ場面で、候補が同じタイプだけなら、選ぶ数は 0〜1 になる", () => {
    const pendingChoice = pendingChoiceInTurn(
      {
        active: charmander,
        deck: [fireEnergy, fireEnergy, bossOrders],
        hand: [crispin],
      },
      [moveOf(1)]
    );
    expect(pendingChoice).toMatchObject({
      maxCount: 1,
      minCount: 0,
      options: [{ choosableCount: 1, label: "基本炎エネルギー(050746)" }],
    });
  });

  test("山札の上から見て選べるカードが無いときは尋ねず、見たカードが履歴に残る", () => {
    const deck = [bossOrders, switchCard, rareCandy, ultraBall, fireEnergy];
    const state = buildState({
      active: charmander,
      deck,
      hand: [megaRayquazaEx],
    });
    const replay = replayOn(state, [moveOf(1), moveOf(1)]);
    const pendingChoice = pendingChoiceOf(() =>
      replay.policy.playTurn(replay.context)
    );
    // 次に尋ねられるのは番の中の行動で、カードの選択は尋ねられない
    expect(pendingChoice.kind).toBe("turnAction");
    const lookedEvent = state.events.find((event) =>
      event.includes("枚を見る")
    );
    expect(lookedEvent).toContain(
      "ボスの指令、ポケモンいれかえ、ふしぎなアメ、ハイパーボール"
    );
    expect(lookedEvent).not.toContain("基本炎エネルギー");
  });
});

describe("効果の中のポケモン、効果を起こすか、足す先を選ぶ場面", () => {
  test("ポケモンの手は場所を添え、選んだポケモンに何が起きるかを添える", () => {
    const pendingChoice = pendingChoiceInTurn(
      { active: charmander, bench: [meowthEx, charmander], hand: [switchCard] },
      [moveOf(1)]
    );
    expect(pendingChoice).toMatchObject({
      kind: "pokemon",
      maxCount: 1,
      minCount: 1,
      notes: ["選んだポケモンがバトル場に出る"],
    });
    expect(labelsOf(pendingChoice)).toEqual([
      "ベンチ 1 の ニャースex",
      "ベンチ 2 の ヒトカゲ",
    ]);
  });

  test("選べるポケモンが 1 匹なら尋ねずに進み、選んだポケモンは履歴に場所つきで残る", () => {
    const single = buildState({
      active: charmander,
      bench: [meowthEx],
      hand: [switchCard],
    });
    const singleReplay = replayOn(single, [moveOf(1)]);
    singleReplay.policy.playTurn(singleReplay.context);
    expect(activeOf(single).name).toBe("ニャースex");
    expect(singleReplay.countUnusedMoves()).toBe(0);

    const state = buildState({
      active: charmander,
      bench: [meowthEx, charmander],
      hand: [switchCard],
    });
    const replay = replayOn(state, [moveOf(1), moveOf(2)]);
    // 入れ替えた後は、次の番の中の行動を尋ねられる
    pendingChoiceOf(() => replay.policy.playTurn(replay.context));
    expect(notedEventsOf(state, replay)).toContainEqual({
      event:
        "[2] 選択: ポケモンいれかえ: バトル場と入れ替えるベンチポケモン → ベンチ 2 の ヒトカゲ",
      note: { reason: "2 を選ぶ理由" },
    });
  });

  test("骨組みが同じ個体を候補に 2 回入れても 1 つの手にまとめ、選び方が 1 通りなら尋ねない", () => {
    const setup = {
      active: charmander,
      hand: [rareCandy, megaCharizardXEx, megaCharizardXEx],
    };
    expect(labelsOf(pendingChoiceInTurn(setup, []))).toContain(
      "ふしぎなアメ を使う"
    );
    const state = buildState(setup);
    const replay = replayOn(state, [moveOf(1)]);
    replay.policy.playTurn(replay.context);
    expect(activeOf(state).name).toBe("メガリザードンXex");
    expect(replay.countUnusedMoves()).toBe(0);
  });

  test("同じ名前の別の個体は、場所の違う別の手になる", () => {
    const pendingChoice = pendingChoiceInTurn(
      {
        active: charmander,
        bench: [charmander],
        hand: [rareCandy, megaCharizardXEx, megaCharizardXEx],
      },
      [moveOf(1)]
    );
    expect(labelsOf(pendingChoice)).toEqual([
      "バトル場 の ヒトカゲ",
      "ベンチ 1 の ヒトカゲ",
    ]);
  });

  test("使うかを選べるきっかけの効果は、起こすかを尋ね、起こさない手を履歴に書く", () => {
    const setup = {
      active: charmander,
      deck: [switchCard, bossOrders],
      hand: [meowthEx],
    };
    const pendingChoice = pendingChoiceInTurn(setup, [moveOf(1)]);
    expect(pendingChoice).toMatchObject({
      kind: "optionalEffect",
      purpose: "おくのてキャッチ の効果を起こすか",
    });
    expect(labelsOf(pendingChoice)).toEqual([
      "効果を起こす",
      "効果を起こさない",
    ]);
    expect(pendingChoice.notes[0]).toStartWith("効果の翻訳: ");

    const state = buildState(setup);
    const replay = replayOn(state, [moveOf(1), moveOf(2)]);
    pendingChoiceOf(() => replay.policy.playTurn(replay.context));
    expect(notedEventsOf(state, replay)).toContainEqual({
      event: "[2] 選択: おくのてキャッチ の効果を起こすか → 起こさない",
      note: { reason: "2 を選ぶ理由" },
    });
    expect(state.hand).toEqual([]);
  });

  test("相手の場のダメージの足す先は、バトル場かベンチかを尋ね、選んだ足す先を履歴に書く", () => {
    const buildDamagedField = () => {
      const state = buildState({ active: munkidori, bench: [charmander] });
      activeOf(state).energies.push(darknessEnergy);
      benchAt(state, 0).damage = 30;
      return state;
    };
    const asked = replayOn(buildDamagedField(), [moveOf(1)]);
    const pendingChoice = pendingChoiceOf(() =>
      asked.policy.playTurn(asked.context)
    );
    expect(pendingChoice.kind).toBe("opponentFieldPosition");
    expect(labelsOf(pendingChoice)).toEqual([
      "相手のバトル場のダメージ",
      "相手のベンチのダメージ",
    ]);

    const state = buildDamagedField();
    const replay = replayOn(state, [moveOf(1), moveOf(2)]);
    pendingChoiceOf(() => replay.policy.playTurn(replay.context));
    expect(
      notedEventsOf(state, replay).map(({ event }) => event)
    ).toContainEqual(expect.stringContaining("→ 相手のベンチのダメージ"));
    expect(state.opponentFieldDamage.bench).toBe(30);
  });
});

describe("きぜつした後に出すベンチポケモンを選ぶ場面", () => {
  const buildFieldBeforeOpponentAttack = (bench: FieldSetup["bench"]) => {
    const state = buildState({ active: charmander, bench: bench ?? [] });
    // 相手の 2 回目の番の攻撃で、バトル場のヒトカゲがきぜつする
    state.opponentTurnCount = 1;
    expect(calculateOpponentAttackDamage(2)).toBeGreaterThanOrEqual(
      charmander.hp
    );
    return state;
  };

  test("ベンチが 2 匹以上なら場所つきで尋ね、選んだ手の文を注記に残す", () => {
    const asked = replayOn(
      buildFieldBeforeOpponentAttack([meowthEx, charmander]),
      []
    );
    const pendingChoice = pendingChoiceOf(() =>
      playOpponentTurn(asked.context)
    );
    expect(pendingChoice.kind).toBe("pokemonToPromote");
    expect(labelsOf(pendingChoice)).toEqual([
      "ベンチ 1 の ニャースex",
      "ベンチ 2 の ヒトカゲ",
    ]);

    const state = buildFieldBeforeOpponentAttack([meowthEx, charmander]);
    const replay = replayOn(state, [moveOf(2)]);
    playOpponentTurn(replay.context);
    expect(notedEventsOf(state, replay)).toEqual([
      {
        event: "[相手 2] 空いたバトル場に ヒトカゲ を出す",
        note: {
          chosenOptionLabel: "ベンチ 2 の ヒトカゲ",
          reason: "2 を選ぶ理由",
        },
      },
    ]);
  });

  test("ベンチが 1 匹なら尋ねずに出す", () => {
    const state = buildFieldBeforeOpponentAttack([meowthEx]);
    const replay = replayOn(state, []);
    playOpponentTurn(replay.context);
    expect(activeOf(state).name).toBe("ニャースex");
  });
});

describe("理由を置く行", () => {
  test("準備のバトル場とベンチの理由は、骨組みが書く、出したことの最初の行の下に置く", () => {
    const state = buildState({ hand: [charmander, charmander, meowthEx] });
    const replay = replayOn(state, [moveOf(2), moveOf(1, 1)]);
    state.placeActiveFromHand(
      replay.policy.chooseActiveAtSetup(state, state.hand)
    );
    placeBenchAtSetup(
      state,
      replay.policy.chooseBenchAtSetup(state, state.hand)
    );
    expect(notedEventsOf(state, replay)).toEqual([
      {
        event: "[2] ニャースex をバトル場に出す",
        note: { reason: "2 を選ぶ理由" },
      },
      {
        event: "[2] ヒトカゲ をベンチに出す(手札から)",
        note: { reason: "1,1 を選ぶ理由" },
      },
    ]);
  });

  test("場のポケモンを対象にしない行動の理由は、行動の最初の行の下に置き、選んだ手の文を残さない", () => {
    const state = buildState({
      active: charmander,
      deck: [meowthEx],
      hand: [ultraBall, fireEnergy, fireEnergy],
    });
    const replay = replayOn(state, [moveOf(1)]);
    pendingChoiceOf(() => replay.policy.playTurn(replay.context));
    expect(notedEventsOf(state, replay)).toEqual([
      {
        event: "[2] グッズ ハイパーボール を使う",
        note: { reason: "1 を選ぶ理由" },
      },
    ]);
  });

  test("場のポケモンを対象にする行動では、場所を添えた手の文を注記に残す", () => {
    const noteOfAttachingTo = (benchNumber: number) => {
      const state = buildState({
        active: munkidori,
        bench: [charmander, charmander],
        hand: [fireEnergy],
      });
      const { context } = replayOn(state, []);
      const label = `基本炎エネルギー を ベンチ ${benchNumber} の ヒトカゲ につける`;
      const chosenNumber =
        listAvailableActions(context)
          .map((action) => describeActionWithPlaces(state, action))
          .indexOf(label) + 1;
      const replay = replayOn(state, [moveOf(chosenNumber)]);
      replay.policy.playTurn(replay.context);
      expect(namesOf(benchAt(state, benchNumber - 1).energies)).toEqual([
        "基本炎エネルギー",
      ]);
      return notedEventsOf(state, replay)[0];
    };
    const first = noteOfAttachingTo(1);
    const second = noteOfAttachingTo(2);
    // 骨組みの行はどちらのヒトカゲにつけても同じ文で、注記の手の文だけが違う
    expect(second?.event).toBe(first?.event);
    expect(first?.note.chosenOptionLabel).toBe(
      "基本炎エネルギー を ベンチ 1 の ヒトカゲ につける"
    );
    expect(second?.note.chosenOptionLabel).toBe(
      "基本炎エネルギー を ベンチ 2 の ヒトカゲ につける"
    );
  });

  test("ワザを使う理由は、ワザを使う行の下に置く", () => {
    const state = buildState({ active: charmander });
    activeOf(state).energies.push(fireEnergy);
    const replay = replayOn(state, [moveOf(1)]);
    const attack = replay.policy.chooseAttack(replay.context);
    if (attack === undefined) {
      throw new Error("ワザを選ばなかった");
    }
    useAttack(replay.context, attack);
    expect(notedEventsOf(state, replay)).toEqual([
      {
        event: "[2] ヒトカゲ がワザ ひだね を使う",
        note: { reason: "1 を選ぶ理由" },
      },
    ]);
  });

  test("ワザを使わない理由は、履歴の包みが書く「使わなかったワザ」の行の下に置く", () => {
    const state = buildState({ active: charmander });
    activeOf(state).energies.push(fireEnergy);
    const replay = replayOn(state, [moveOf(2)]);
    createPolicyRecordingUnusedAttacks(replay.policy).chooseAttack(
      replay.context
    );
    expect(notedEventsOf(state, replay)).toEqual([
      {
        event: "[2] 使わなかったワザ: ひだね",
        note: { reason: "2 を選ぶ理由" },
      },
    ]);
  });

  test("最後の手を使った時点の履歴の行の数を覚える", () => {
    const state = buildState({
      active: charmander,
      deck: [meowthEx],
      hand: [ultraBall, fireEnergy, fireEnergy],
    });
    const replay = replayOn(state, [moveOf(1), moveOf(1)]);
    expect(replay.readHistory(state.events).eventCountAtLastMove).toBe(0);
    pendingChoiceOf(() => replay.policy.playTurn(replay.context));
    // 2 つ目の手(山札から加えるカード)を使った時点で、ハイパーボールを使う行とトラッシュの行がある
    expect(replay.readHistory(state.events).eventCountAtLastMove).toBe(2);
  });
});

describe("手を足すときの検査", () => {
  const pendingChoice: PendingChoice = {
    kind: "cards",
    maxCount: 2,
    minCount: 1,
    notes: [],
    options: [
      { choosableCount: 2, label: "基本炎エネルギー(050746)" },
      { choosableCount: 1, label: "基本悪エネルギー(047909)" },
    ],
    purpose: "テストの選択",
  };

  test.each([
    [
      "一覧に無い番号",
      [3],
      "理由",
      "選べる手の一覧に無い番号 3 がある(番号は 1〜2)",
    ],
    [
      "選べる数を超える同じ番号",
      [2, 2],
      "理由",
      "番号 2 は 1 回までしか選べない",
    ],
    ["範囲より少ない数", [], "理由", "1〜2 個を選ぶところ 0 個を選んだ"],
    ["範囲より多い数", [1, 1, 2], "理由", "1〜2 個を選ぶところ 3 個を選んだ"],
    ["空白だけの理由", [1], " 　", "理由が無い"],
    ["改行のある理由", [1], "1 行目\n2 行目", "理由は 1 行で書く"],
  ])("%sは、何が合わないかを返す", (_, chosenNumbers, reason, problem) => {
    expect(
      findProblemOfChosenMove(pendingChoice, { chosenNumbers, reason })
    ).toBe(problem);
  });

  test("選べる手と数の範囲に合う手には、何も返さない", () => {
    expect(
      findProblemOfChosenMove(pendingChoice, moveOf(1, 1))
    ).toBeUndefined();
  });

  /** ヒトカゲとニャースex と基本炎エネルギーだけの 60 枚。準備で、バトル場に出すたねポケモンを尋ねられる種を使う。 */
  const game: ChosenMovesGame = {
    cards: [
      ...Array.from({ length: 15 }, () => charmander),
      ...Array.from({ length: 15 }, () => meowthEx),
      ...Array.from({ length: 30 }, () => fireEnergy),
    ],
    trialSeed: 1,
    wentFirst: true,
  };

  test("合わない手を足しても、並びは変わらず、足せない理由が返る", () => {
    const moves: readonly ChosenMove[] = [];
    const first = replayChosenMoves(game, moves);
    if (first.kind !== "awaitingChoice") {
      throw new Error("最初の場面が無い");
    }
    expect(first.pendingChoice.kind).toBe("activeAtSetup");
    const outOfList = first.pendingChoice.options.length + 1;
    for (const move of [
      { chosenNumbers: [outOfList], reason: "理由" },
      { chosenNumbers: [1, 1], reason: "理由" },
      { chosenNumbers: [], reason: "理由" },
      { chosenNumbers: [1], reason: "  " },
      { chosenNumbers: [1], reason: "1 行目\n2 行目" },
    ]) {
      expect(appendChosenMove(game, moves, move).kind).toBe("rejected");
    }
    expect(moves).toEqual([]);
  });

  test("合う手を足すと、次の場面まで進む。同じ並びからは同じ場面になる", () => {
    const appended = appendChosenMove(game, [], moveOf(1));
    if (
      appended.kind !== "accepted" ||
      appended.outcome.kind !== "awaitingChoice"
    ) {
      throw new Error("手を足せなかった");
    }
    expect(appended.outcome.history.chosenMoveNotesByEventIndex.size).toBe(1);
    const again = replayChosenMoves(game, [moveOf(1)]);
    if (again.kind !== "awaitingChoice") {
      throw new Error("同じ並びから場面にならなかった");
    }
    expect(again.pendingChoice).toEqual(appended.outcome.pendingChoice);
    expect(again.history.events).toEqual(appended.outcome.history.events);
  });

  test("並びの途中の手が場面に合わなければ、何手目かを持つ誤りにする", () => {
    expect(() => replayChosenMoves(game, [moveOf(1), moveOf(99)])).toThrow(
      InvalidChosenMove
    );
    expect(() => replayChosenMoves(game, [moveOf(1), moveOf(99)])).toThrow(
      "2 手目"
    );
  });
});
