import { describe, expect, test } from "bun:test";
import {
  createFirstActionPolicy,
  createRandomActionPolicy,
} from "./action-list-playing-policies.ts";
import { cardRecordTable } from "./card-record-table.ts";
import { buildRecordedCard, buildState } from "./card-test-support.ts";
import { buildDeck, runBattleStyleSoloPlayGame } from "./engine.ts";
import { createSeededRandom } from "./random.ts";
import { RECORDED_DECKS } from "./recorded-decks.ts";
import { createPolicyRecordingTurnStart } from "./turn-start-recording.ts";

const ADDED_LINE = /\] (手札 \d+ 枚:|自分の場:|サイドの残り:)/;

describe("自分の番の最初の手札と場を履歴に書く包み", () => {
  test("包んだ判断基準で回した対戦は、包まないときと勝敗と行動の並びが同じで、履歴の行だけが増える", () => {
    const [deck] = RECORDED_DECKS;
    if (deck === undefined) {
      throw new Error("記録済みのデッキが無い");
    }
    const cards = buildDeck(cardRecordTable, deck.decklist);
    const play = (wrapped: boolean) => {
      const policy = createRandomActionPolicy(3);
      return runBattleStyleSoloPlayGame({
        cards,
        policy: wrapped ? createPolicyRecordingTurnStart(policy) : policy,
        random: createSeededRandom(4),
        wentFirst: true,
      });
    };
    const plain = play(false);
    const recorded = play(true);
    expect(recorded.events.filter((event) => !ADDED_LINE.test(event))).toEqual([
      ...plain.events,
    ]);
    expect(recorded.events.length).toBeGreaterThan(plain.events.length);
    expect({ ...recorded, events: [] }).toEqual({ ...plain, events: [] });
  });

  test("番の行動の前に、手札、自分の場、サイドの残りと山札の枚数を書く", () => {
    // メガリザードンYex(049482)、ヒトカゲ(048351)、基本炎エネルギー(050746)、ふしぎなアメ(050423)
    const fire = buildRecordedCard("050746");
    const state = buildState({
      active: buildRecordedCard("049482"),
      bench: [buildRecordedCard("048351")],
      deck: [fire, fire, fire],
      hand: [fire, buildRecordedCard("050423"), fire],
    });
    if (state.active !== undefined) {
      state.active.damage = 100;
      state.active.energies.push(fire, fire);
    }
    const policy = createPolicyRecordingTurnStart({
      ...createFirstActionPolicy(),
      playTurn: () => undefined,
    });
    policy.playTurn({ choices: policy, state });
    expect(state.events).toEqual([
      "[2] 手札 3 枚: 基本炎エネルギー×2、ふしぎなアメ",
      "[2] 自分の場: バトル場 メガリザードンYex(ダメージ 100、エネルギー 基本炎エネルギー×2) / ベンチ ヒトカゲ",
      "[2] サイドの残り: 自分 6 枚、相手 6 枚。山札 3 枚",
    ]);
  });
});
