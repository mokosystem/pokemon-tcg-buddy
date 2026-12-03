/**
 * 探索の仕組み(状態を複製して手を試す、効果の中の選択を記録して再生する、見えていないカードを混ぜ直す)と、試しの点数での
 * 比べ方を確かめる。試しの点数を出す関数はテストの中に書いた小さな関数を使う。山札の順だけが違う 2 つの状態で、探索が
 * 試しの点数を出す関数に渡す状態から作った値が、実際の状態に手を加えるまで(または実際に引くまで)すべて同じになるかで、
 * 混ぜ直しが抜けていないことを見る。混ぜ直しが抜けていれば、先を試すときに実際の山札から引くので、値が一致しない。
 */

import { describe, expect, test } from "bun:test";
import { createFirstActionPolicy } from "./action-list-playing-policies.ts";
import { playOpponentTurn } from "./battle-style-solo-play-rules.ts";
import {
  activeOf,
  buildRecordedCard,
  buildState,
  namesOf,
} from "./card-test-support.ts";
import type { Card } from "./cards.ts";
import {
  advanceBattleStyleSoloPlay,
  type BattleStyleSoloPlayResumePoint,
} from "./engine.ts";
import { createSeededRandom } from "./random.ts";
import {
  createSearchPolicy,
  isClearlyBetter,
  pickBestCandidate,
  type SearchHint,
  type SearchOptions,
  type SearchPolicy,
  type TrialScore,
  type TrialScorer,
} from "./search-policy.ts";
import { type GameState, PRIZE_COUNT } from "./state.ts";

const MUKU_DREW = /ムク: \d+ 枚引く/;

/** 勝率だけを持つ点数。 */
function scoreOf(winRate: number): TrialScore {
  return { prizeDifference: 0, winRate };
}

/** 手札のカード ID の数値の合計を勝率の欄に入れる。手札に何が来たかで値が変わるため、引いたカードを知っているかが値に出る。 */
const sumHandCardIds: TrialScorer = ({ state }) =>
  scoreOf(state.hand.reduce((total, card) => total + Number(card.cardId), 0));

function createPolicy(
  scoreTrial: TrialScorer,
  overrides: Partial<SearchOptions> = {}
): SearchPolicy {
  return createSearchPolicy({
    samplesPerCandidate: 4,
    scoreTrial,
    searchesEffectChoices: true,
    seed: 20_260_927,
    tieBreak: "none",
    ...overrides,
  });
}

/** 試しの点数を出すたびに値を記録する探索。stopWhen が真を返した後の点数は記録しない。 */
function createRecordingPolicy(
  scoreTrial: TrialScorer,
  stopWhen: () => boolean
): {
  policy: SearchPolicy;
  values: number[];
} {
  const values: number[] = [];
  let stopped = false;
  const recording: TrialScorer = (input) => {
    const score = scoreTrial(input);
    stopped ||= stopWhen();
    if (!stopped) {
      values.push(score.winRate);
    }
    return score;
  };
  return { policy: createPolicy(recording), values };
}

/** 番の中の最初の行動を選ぶまでの点数(実際の状態に履歴が増えたら止める)。 */
function recordFirstTurnDecision(state: GameState): number[] {
  const eventCount = state.events.length;
  const { policy, values } = createRecordingPolicy(
    sumHandCardIds,
    () => state.events.length > eventCount
  );
  policy.playTurn({ choices: policy, state });
  return values;
}

describe("探索は山札の順とサイドの中身を知らない", () => {
  test("山札の順が違っても、リーリエの決心で引くカードを知らずに最初の行動を選ぶ", () => {
    // リーリエの決心(049445)は手札を山札に戻して切り、引く。ラルトス(049714)、基本超エネルギー(049463)
    const ralts = buildRecordedCard("049714");
    const lillie = buildRecordedCard("049445");
    const psychicEnergy = buildRecordedCard("049463");
    const unseen = [
      "050462",
      "048464",
      "049715",
      "050461",
      "045934",
      "049712",
      "046040",
      "050467",
    ].map(buildRecordedCard);
    const build = (deck: readonly Card[]) =>
      buildState({
        active: ralts,
        deck,
        hand: [lillie, psychicEnergy, ralts],
        random: createSeededRandom(1),
        turn: 2,
      });
    const left = build(unseen);
    const right = build([...unseen].reverse());
    expect(namesOf(right.deck)).not.toEqual(namesOf(left.deck));
    const values = recordFirstTurnDecision(left);
    expect(values.length).toBeGreaterThan(1);
    expect(recordFirstTurnDecision(right)).toEqual(values);
  });

  test("効果の中の選択を試すとき、選んだ後に引くカードは混ぜ直した山札から引く(ムクで捨てる枚数を選ぶ)", () => {
    const muku = buildRecordedCard("050297");
    const frillish = buildRecordedCard("047663");
    const ralts = buildRecordedCard("049714");
    const unseen = [
      "050462",
      "048464",
      "048464",
      "049445",
      "046040",
      "049463",
      "049463",
      "049463",
      "050461",
      "045934",
      "049715",
      "049712",
    ].map(buildRecordedCard);
    const build = (order: readonly number[]) => {
      const arranged = order.map((index) => unseen[index] as Card);
      const state = buildState({
        active: ralts,
        bench: [ralts, ralts, ralts, ralts, ralts],
        deck: arranged.slice(3),
        hand: [muku, frillish, frillish],
        random: createSeededRandom(1),
        turn: 2,
      });
      state.prizes.splice(0, state.prizes.length, ...arranged.slice(0, 3));
      return state;
    };
    const left = build([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    const right = build([11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]);
    const record = (state: GameState) => {
      const { policy, values } = createRecordingPolicy(sumHandCardIds, () =>
        state.events.some((event) => MUKU_DREW.test(event))
      );
      policy.playTurn({ choices: policy, state });
      expect(
        state.events.some((event) => event.includes("サポート ムク"))
      ).toBe(true);
      return values;
    };
    const values = record(left);
    expect(record(right)).toEqual(values);
  });

  test("山札の上だけを見て選ぶとき、まだ見ていない山札とサイドの配分が試しに影響しない", () => {
    const gear = buildRecordedCard("049376");
    // ポケギア3.0（049376）の選択肢になる山札の上7枚は、両方の対戦で同じ。
    const top = [
      "049445",
      "050467",
      "049463",
      "049463",
      "049463",
      "049463",
      "049463",
    ].map(buildRecordedCard);
    const hidden = ["049714", "049715", "048464", "049694"].map(
      buildRecordedCard
    );
    const observe = (unknown: readonly Card[]) => {
      const state = buildState({
        active: buildRecordedCard("049714"),
        deck: [...top, ...unknown.slice(2)],
        hand: [gear],
        random: createSeededRandom(1),
        turn: 1,
        wentFirst: true,
      });
      state.prizes.splice(0, state.prizes.length, ...unknown.slice(0, 2));
      const sampled: string[][] = [];
      const policy = createPolicy(({ state: trial }) => {
        if (state.knownDeckTopCount === top.length) {
          sampled.push(namesOf(trial.prizes));
        }
        return scoreOf(Number(trial.discard.includes(gear)));
      });
      policy.playTurn({ choices: policy, state });
      expect(sampled.length).toBeGreaterThan(0);
      return sampled;
    };
    expect(observe(hidden)).toEqual(observe([...hidden].reverse()));
  });

  test("探索は実際の対戦の乱数を進めない(ワザを試して選ぶとき)", () => {
    // ドラパルトex(049264)のファントムダイブは炎と超、ジェットヘッドは無色 1 個。基本炎エネルギー(050746)と
    // 基本超エネルギー(049463)をつけて、両方を使える状態にする
    const state = buildState({
      active: buildRecordedCard("049264"),
      deck: ["050461", "049445", "049463", "050467"].map(buildRecordedCard),
      random: createSeededRandom(1001),
      turn: 2,
    });
    activeOf(state).energies.push(
      buildRecordedCard("050746"),
      buildRecordedCard("049463")
    );
    const usedPhantomDive: TrialScorer = ({ state: tried }) =>
      scoreOf([...tried.attacks.values()].includes("ファントムダイブ") ? 1 : 0);
    const policy = createPolicy(usedPhantomDive);
    const chosen = policy.chooseAttack({ choices: policy, state });
    expect(chosen?.attack.name).toBe("ファントムダイブ");
    expect(state.random.nextFloat()).toBe(createSeededRandom(1001).nextFloat());
  });
});

describe("試しの点数での比べ方", () => {
  // シロナのフカマル(049092)をバトル場に、手札にラルトス(049714)。ベンチに出す行動と番を終えることを比べる
  const buildBenchChoice = () =>
    buildState({
      active: buildRecordedCard("049092"),
      hand: [buildRecordedCard("049714")],
      random: createSeededRandom(1),
    });
  /** 勝率はいつも 0 で、ベンチポケモンの数を取ったサイドの差の欄に入れる。 */
  const benchCountAsPrizeDifference: TrialScorer = ({ state }) => ({
    prizeDifference: state.bench.length,
    winRate: 0,
  });

  test("勝率が並んだとき、取ったサイドの差で比べる設定なら、差の大きい行動を選ぶ", () => {
    const state = buildBenchChoice();
    const policy = createPolicy(benchCountAsPrizeDifference, {
      tieBreak: "prizeDifference",
    });
    policy.playTurn({ choices: policy, state });
    expect(state.bench).toHaveLength(1);
  });

  test("勝率が並んだとき、取ったサイドの差で比べない設定なら、先に並んだ「番を終える」を選ぶ", () => {
    const state = buildBenchChoice();
    const policy = createPolicy(benchCountAsPrizeDifference);
    policy.playTurn({ choices: policy, state });
    expect(state.bench).toHaveLength(0);
  });

  test("勝率が高い行動は、取ったサイドの差より優先する", () => {
    const state = buildBenchChoice();
    const policy = createPolicy(
      ({ state: tried }) => ({
        prizeDifference: -tried.bench.length,
        winRate: tried.bench.length,
      }),
      { tieBreak: "prizeDifference" }
    );
    policy.playTurn({ choices: policy, state });
    expect(state.bench).toHaveLength(1);
  });
});

describe("手がかり", () => {
  // シロナのフカマル(049092)をバトル場に、手札にラルトス(049714)。手がかりは、ラルトスをベンチに出す手を勧める
  const buildBenchChoice = () =>
    buildState({
      active: buildRecordedCard("049092"),
      hand: [buildRecordedCard("049714")],
      random: createSeededRandom(1),
    });
  const playWithHint = (winRateWithBench: number, margin: number) => {
    const state = buildBenchChoice();
    const fixed = createFirstActionPolicy();
    const policy = createPolicy(
      // ベンチに出すと点数が winRateWithBench、出さないと 0.5
      ({ state: tried }) => ({
        prizeDifference: 0,
        winRate: tried.bench.length > 0 ? winRateWithBench : 0.5,
      }),
      {
        hint: {
          choices: fixed,
          chooseActiveAtSetup: () => undefined,
          chooseAttack: () => undefined,
          chooseTurnAction: ({ state: current }) => {
            const [card] = current.hand;
            return card === undefined
              ? undefined
              : { card, kind: "placeOnBench" };
          },
          margin,
        },
      }
    );
    policy.playTurn({ choices: policy, state });
    return state.bench.length;
  };

  test("手がかりが勧める手の点数が、いちばん良い手との差の幅に収まるなら、手がかりの手を選ぶ", () => {
    expect(playWithHint(0.46, 0.05)).toBe(1);
  });

  test("手がかりが勧める手の点数が、差の幅を超えて低いなら、点数がいちばん良い手を選ぶ", () => {
    expect(playWithHint(0.44, 0.05)).toBe(0);
  });

  test("手がかりが、対戦の準備で手札に持っておくと決めたたねポケモンは、ベンチに出す組の候補から除く", () => {
    // シロナのフカマル(049092)とラルトス(049714)が最初の手札。ベンチに出すほうが点数が高くても、手がかりが手札に
    // 持っておくと決めたラルトスは、ベンチに出さない(バトル場には出せる)
    const gible = buildRecordedCard("049092");
    const ralts = buildRecordedCard("049714");
    const benchWith = (keepsInHandAtSetup?: (card: Card) => boolean) => {
      const state = buildState({
        deck: Array.from({ length: 12 }, () => buildRecordedCard("049463")),
        hand: [gible, ralts],
        random: createSeededRandom(1),
      });
      const policy = createPolicy(
        ({ state: tried }) => scoreOf(tried.bench.length > 0 ? 0.9 : 0.5),
        {
          hint: {
            choices: createFirstActionPolicy(),
            chooseActiveAtSetup: () => gible,
            chooseAttack: () => undefined,
            chooseTurnAction: () => undefined,
            margin: 0.05,
            ...(keepsInHandAtSetup === undefined ? {} : { keepsInHandAtSetup }),
          },
        }
      );
      const active = policy.chooseActiveAtSetup(state, [gible, ralts]);
      return {
        active: active.name,
        bench: namesOf(
          policy.chooseBenchAtSetup(
            state,
            [gible, ralts].filter((card) => card !== active)
          )
        ),
      };
    };
    expect(benchWith()).toEqual({
      active: "シロナのフカマル",
      bench: ["ラルトス"],
    });
    expect(benchWith((card) => card === ralts)).toEqual({
      active: "ラルトス",
      bench: ["シロナのフカマル"],
    });
  });

  test("手がかりが勧めていない、手放すものがある手は、手放すものが無い手より差の幅を超えて良いときだけ選ぶ。ほかの手は点数で選ぶ", () => {
    const noRecommendation: SearchHint = {
      choices: createFirstActionPolicy(),
      chooseActiveAtSetup: () => undefined,
      chooseAttack: () => undefined,
      chooseTurnAction: () => undefined,
      margin: 0.05,
      // 手札からのエネルギーを、手放すものがある手とする
      needsClearGain: (_, action) => action.kind === "attachEnergy",
    };
    // シロナのフカマル(049092)をバトル場に、手札に基本超エネルギー(049463)
    const attachWith = (winRateWithEnergy: number) => {
      const state = buildState({
        active: buildRecordedCard("049092"),
        hand: [buildRecordedCard("049463")],
        random: createSeededRandom(1),
      });
      const policy = createPolicy(
        ({ state: tried }) =>
          scoreOf(
            (tried.active?.energies.length ?? 0) > 0 ? winRateWithEnergy : 0.5
          ),
        { hint: noRecommendation }
      );
      policy.playTurn({ choices: policy, state });
      return activeOf(state).energies.length;
    };
    expect(attachWith(0.54)).toBe(0);
    expect(attachWith(0.56)).toBe(1);
    // ベンチに出す手は、勧めが無くても、番を終えるより点数が高ければ選ぶ
    const state = buildBenchChoice();
    const policy = createPolicy(
      ({ state: tried }) => scoreOf(tried.bench.length > 0 ? 0.54 : 0.5),
      { hint: noRecommendation }
    );
    policy.playTurn({ choices: policy, state });
    expect(state.bench).toHaveLength(1);
    // 番を終える手より良くても、手放すものが無い手(ベンチに出す)と差が無ければ、エネルギーをつけない。番を終える手は
    // 残りの手を打たずに終えるので、ほかの手はどれも、番を終える手より良く見える
    const both = buildState({
      active: buildRecordedCard("049092"),
      hand: [buildRecordedCard("049463"), buildRecordedCard("049714")],
      random: createSeededRandom(1),
    });
    const bothPolicy = createPolicy(
      ({ resumePoint }) => scoreOf(resumePoint === "ownTurnAttack" ? 0.3 : 0.6),
      { hint: noRecommendation }
    );
    bothPolicy.playTurn({ choices: bothPolicy, state: both });
    expect(activeOf(both).energies).toHaveLength(0);
  });

  test("効果の中の選択を試すとき、それより後の選択は手がかりの選び方で続ける", () => {
    // ポケモン回収サイクロン(049380)でバトルポケモンを手札に戻すと、次にバトル場に出すベンチポケモンを選ぶ。
    // 点数は、ラルトス(049714)がバトル場なら 1、ヒトカゲ(048351)がバトル場なら 0.4、バトル場が変わらなければ 0.5。
    // 「バトルポケモンを戻す」を試すときに、出すポケモンを候補の先頭(ヒトカゲ)で決めると 0.4 になり、戻す手が選ばれない
    const cyclone = buildRecordedCard("049380");
    const state = buildState({
      active: buildRecordedCard("049092"),
      bench: [buildRecordedCard("048351"), buildRecordedCard("049714")],
      hand: [cyclone],
      random: createSeededRandom(1),
    });
    const fixed = createFirstActionPolicy();
    const policy = createPolicy(
      ({ state: tried }) => {
        const name = tried.active?.name;
        if (name === "ラルトス") {
          return scoreOf(1);
        }
        return scoreOf(name === "ヒトカゲ" ? 0.4 : 0.5);
      },
      {
        hint: {
          choices: {
            ...fixed,
            // バトル場に出すポケモンは、候補の最後(ラルトス)を勧める
            choosePokemon: (_, request) =>
              request.role === "newActive"
                ? request.candidates.slice(-1)
                : request.candidates.slice(0, request.maxCount),
          },
          chooseActiveAtSetup: () => undefined,
          chooseAttack: () => undefined,
          chooseTurnAction: () => undefined,
          margin: 0.05,
        },
      }
    );
    policy.performTurnAction(
      { choices: policy, state },
      { card: cyclone, kind: "playTrainer" }
    );
    expect(namesOf(state.hand)).toEqual(["シロナのフカマル"]);
    expect(activeOf(state).name).toBe("ラルトス");
  });

  test("行動を試すときの効果の中の選択は、手がかりの選び方で決める(候補ごとに試した中のいちばん良い点数を、行動の点数にしない)", () => {
    // ポケパッド(050743)は山札からルールを持たないポケモンを 1 枚加える。点数は、手札にラルトス(049714)があれば 1、
    // 無ければ 0.5。候補を同じ山札の並びで試して選ぶと、ポケパッドを使う手は、いつも「いちばん点数の高い候補」の点数に
    // なる。選択のある手が、選択の無い手より構造的に高く出ないよう、手がかりの選び方で決める
    const pokePad = buildRecordedCard("050743");
    const fixed = createFirstActionPolicy();
    const usesPokePadWhenHintGains = (cardName: string): boolean => {
      const state = buildState({
        active: buildRecordedCard("049092"),
        deck: [
          ...Array.from({ length: 6 }, () => buildRecordedCard("048351")),
          ...Array.from({ length: 6 }, () => buildRecordedCard("049714")),
        ],
        hand: [pokePad],
        random: createSeededRandom(1),
      });
      const policy = createPolicy(
        ({ state: tried }) =>
          scoreOf(
            tried.hand.some((card) => card.name === "ラルトス") ? 1 : 0.5
          ),
        {
          hint: {
            choices: {
              ...fixed,
              chooseCards: (_, request) =>
                request.candidates
                  .filter((card) => card.name === cardName)
                  .slice(0, 1),
            },
            chooseActiveAtSetup: () => undefined,
            chooseAttack: () => undefined,
            chooseTurnAction: () => undefined,
            margin: 0.05,
          },
        }
      );
      policy.playTurn({ choices: policy, state });
      return !state.hand.includes(pokePad);
    };
    // 手がかりがヒトカゲ(048351)を加えるなら、ポケパッドを使う手の点数は、番を終える手と同じ 0.5 で、使わない
    expect(usesPokePadWhenHintGains("ヒトカゲ")).toBe(false);
    expect(usesPokePadWhenHintGains("ラルトス")).toBe(true);
  });
});

describe("点数の差が確かか", () => {
  const scoreWithSamples = (samples: readonly number[]): TrialScore => ({
    prizeDifference: 0,
    samples,
    winRate:
      samples.reduce((total, value) => total + value, 0) / samples.length,
  });

  test("同じ種どうしの差がどの種でも同じ向きに出ていれば、確かな差とみなす", () => {
    expect(
      isClearlyBetter(
        scoreWithSamples([0.9, 0.8, 0.7, 0.9]),
        scoreWithSamples([0.6, 0.5, 0.45, 0.6])
      )
    ).toBe(true);
  });

  test("平均が高くても、種ごとの差が大きくぶれていれば、確かな差とみなさない", () => {
    // 平均は 0.6 と 0.5。種ごとの差は +1、-1、+1、-0.6 と向きがそろわない
    expect(
      isClearlyBetter(
        scoreWithSamples([1, 0, 1, 0.4]),
        scoreWithSamples([0, 1, 0, 1])
      )
    ).toBe(false);
  });

  test("種ごとの点数が無いときは、比べられないので確かな差とみなす", () => {
    expect(isClearlyBetter(scoreOf(0.6), scoreOf(0.5))).toBe(true);
  });

  test("手がかりが勧める候補を覆すのは、新しい種で試し直しても確かに良いときだけ", () => {
    // 候補が多いと、同じ種で比べても、たまたま高く出た候補が 1 つは出る。選ぶのに使っていない種で試し直して確かめる
    const first = new Map([
      ["勧める候補", scoreWithSamples([0.5, 0.5, 0.5, 0.5])],
      ["たまたま高く出た候補", scoreWithSamples([0.9, 0.8, 0.9, 0.8])],
    ]);
    const pickWhenRescored = (rescored: readonly number[]): string =>
      pickBestCandidate(
        [...first.keys()],
        (candidate) => first.get(candidate) ?? scoreOf(0),
        "none",
        {
          isHinted: (candidate) => candidate === "勧める候補",
          margin: 0.05,
          rescore: (candidate) =>
            candidate === "勧める候補"
              ? scoreWithSamples([0.5, 0.5, 0.5, 0.5])
              : scoreWithSamples(rescored),
        }
      );
    expect(pickWhenRescored([0.5, 0.4, 0.6, 0.5])).toBe("勧める候補");
    expect(pickWhenRescored([0.9, 0.8, 0.9, 0.8])).toBe("たまたま高く出た候補");
  });
});

describe("ワザを試すときの先の進め方", () => {
  test("ワザを試した先は、サイドの判定と相手の番まで進めてから点数を出し、使わないときはサイドの判定の後の相手の番から続ける", () => {
    // ドラパルトex(049264)のファントムダイブは 200 ダメージ(相手のバトル場のダメージ 200 で、番の終わりにサイドを 2 枚取る。
    // docs/solo-play-simulator-design.md「相手の場のダメージとサイド」)
    const state = buildState({
      active: buildRecordedCard("049264"),
      deck: ["050461", "049445", "049463", "050467"].map(buildRecordedCard),
      random: createSeededRandom(7),
    });
    activeOf(state).energies.push(
      buildRecordedCard("050746"),
      buildRecordedCard("049463")
    );
    const observed: {
      prizesAfterOpponentTurn: number;
      resumePoint: BattleStyleSoloPlayResumePoint;
      usedAttack: boolean;
    }[] = [];
    const advanceThroughOpponentTurn: TrialScorer = ({
      resumePoint,
      state: tried,
    }) => {
      const usedAttack = tried.attacks.has(tried.turn);
      const policy = createFirstActionPolicy();
      advanceBattleStyleSoloPlay(
        { choices: policy, state: tried },
        { ...policy, chooseAttack: () => undefined },
        resumePoint,
        "ownTurnStart"
      );
      observed.push({
        prizesAfterOpponentTurn: tried.prizes.length,
        resumePoint,
        usedAttack,
      });
      return {
        prizeDifference: PRIZE_COUNT - tried.prizes.length,
        winRate: 0,
      };
    };
    const policy = createPolicy(advanceThroughOpponentTurn, {
      samplesPerCandidate: 1,
      tieBreak: "prizeDifference",
    });
    const chosen = policy.chooseAttack({ choices: policy, state });
    expect(chosen?.attack.name).toBe("ファントムダイブ");
    const phantomDive = observed.find(
      (entry) => entry.usedAttack && entry.prizesAfterOpponentTurn < PRIZE_COUNT
    );
    expect(phantomDive).toEqual({
      prizesAfterOpponentTurn: PRIZE_COUNT - 2,
      resumePoint: "ownTurnAttack",
      usedAttack: true,
    });
    expect(observed.at(-1)).toEqual({
      prizesAfterOpponentTurn: PRIZE_COUNT,
      resumePoint: "opponentTurn",
      usedAttack: false,
    });
  });
});

describe("探索の判断基準の、相手の番の選択", () => {
  test("相手の番にバトルポケモンがきぜつした後に出すベンチポケモンを、候補ごとに試して選ぶ", () => {
    // シロナのフカマル(049092、HP 70)が相手の 2 回目の番(100)できぜつする(docs/solo-play-simulator-design.md「相手の番」
    // 「ダメージときぜつ」)。ベンチはシロナのフカマル、ラルトス(049714)、シロナのロゼリア(048748)
    const budew = buildRecordedCard("048748");
    const gible = buildRecordedCard("049092");
    const state = buildState({
      active: gible,
      bench: [gible, buildRecordedCard("049714"), budew],
      deck: ["050461", "049445", "049463"].map(buildRecordedCard),
      random: createSeededRandom(1),
    });
    state.opponentTurnCount = 1;
    const resumePoints: BattleStyleSoloPlayResumePoint[] = [];
    const policy = createPolicy(({ resumePoint, state: tried }) => {
      resumePoints.push(resumePoint);
      return scoreOf(tried.active?.card === budew ? 1 : 0);
    });
    playOpponentTurn({ choices: policy, state });
    expect(activeOf(state).card).toBe(budew);
    expect(new Set(resumePoints)).toEqual(new Set(["ownTurnStart"]));
  });

  test("相手の番にきぜつしてベンチの上限が下がると、ベンチを減らすポケモンは候補の先頭から選ぶ", () => {
    // ゼロの大空洞(048706)は場に「テラスタル」のポケモンがいればベンチの上限 8。イーブイex(049282、「テラスタル」、
    // HP 200)が相手の 3 回目の番(200。docs/solo-play-simulator-design.md「相手の番」)できぜつすると、上限が 5 に戻る
    const gible = buildRecordedCard("049092");
    const state = buildState({
      active: buildRecordedCard("049282"),
      bench: [gible, gible, gible, gible, gible, gible],
      random: createSeededRandom(1),
    });
    state.stadium = buildRecordedCard("048706");
    activeOf(state).damage = 100;
    state.opponentTurnCount = 2;
    const [first] = state.bench;
    const policy = createPolicy(() => scoreOf(0));
    playOpponentTurn({ choices: policy, state });
    expect(state.bench).toHaveLength(4);
    expect(state.bench).not.toContain(first);
    expect(activeOf(state).card.name).toBe("シロナのフカマル");
  });
});

describe("探索は場のポケモンをダメカンで見分ける", () => {
  test("ダメカンの量だけが違う 2 匹から、アドレナブレインでダメカンを取り除くポケモンを選ぶとき、両方を試して相手の場のダメージが大きくなるほうを選ぶ", () => {
    // マシマシラ(049074)のアドレナブレインは、悪エネルギー(047909)がついていれば自分のポケモン 1 匹のダメカンを 3 個まで
    // 相手の場のダメージに移す。ラルトス(049714)の 2 匹は、のっているダメカン(1 個と 5 個)だけが違う
    const ralts = buildRecordedCard("049714");
    const state = buildState({
      active: buildRecordedCard("049074"),
      bench: [ralts, ralts],
      random: createSeededRandom(1),
    });
    activeOf(state).energies.push(buildRecordedCard("047909"));
    const [fewer, more] = state.bench;
    if (fewer === undefined || more === undefined) {
      throw new Error("ベンチのラルトスがいない");
    }
    fewer.damage = 10;
    more.damage = 50;
    // 足す先(相手のバトル場のダメージか相手のベンチのダメージか)の 2 つは点数が並ぶので、候補の先頭の相手のバトル場の
    // ダメージを選ぶ
    const policy = createPolicy(
      ({ state: tried }) =>
        scoreOf(
          (tried.opponentFieldDamage.active + tried.opponentFieldDamage.bench) /
            1000
        ),
      { samplesPerCandidate: 1 }
    );
    policy.playTurn({ choices: policy, state });
    expect(state.opponentFieldDamage).toEqual({ active: 30, bench: 0 });
    expect(more.damage).toBe(20);
    expect(fewer.damage).toBe(10);
  });
});

describe("足す先の選択", () => {
  test("アドレナブレインの足す先は、両方を試して点数の高いほうを選び、候補の先頭でない相手のベンチのダメージも選ぶ", () => {
    // マシマシラ(049074)のアドレナブレインは、悪エネルギー(047909)がついていれば自分のポケモン 1 匹のダメカンを 3 個まで
    // 相手のポケモン 1 匹にのせ替え、足す先の候補は記録の並びで ["active", "bench"]。ラルトスは 049714
    const state = buildState({
      active: buildRecordedCard("049074"),
      bench: [buildRecordedCard("049714")],
      random: createSeededRandom(1),
    });
    activeOf(state).energies.push(buildRecordedCard("047909"));
    const [ralts] = state.bench;
    if (ralts === undefined) {
      throw new Error("ベンチのラルトスがいない");
    }
    ralts.damage = 30;
    const policy = createPolicy(
      ({ state: tried }) => scoreOf(tried.opponentFieldDamage.bench / 1000),
      { samplesPerCandidate: 1 }
    );
    policy.playTurn({ choices: policy, state });
    expect(state.opponentFieldDamage).toEqual({ active: 0, bench: 30 });
    expect(ralts.damage).toBe(0);
  });
});
