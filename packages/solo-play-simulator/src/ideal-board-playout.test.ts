import { describe, expect, test } from "bun:test";
import { useAttack } from "./card-effects.ts";
import { cardRecordTable } from "./card-record-table.ts";
import {
  activeOf,
  benchAt,
  buildRecordedCard,
  buildState,
  namesOf,
} from "./card-test-support.ts";
import type { EffectContext } from "./effect-choices.ts";
import { buildDeck } from "./engine.ts";
import { createIdealBoardGuide } from "./ideal-board-guide.ts";
import {
  chooseEnergyAttachmentTowardIdealBoard,
  createIdealBoardHint,
  createIdealBoardPlayout,
} from "./ideal-board-playout.ts";
import { performAction } from "./player-actions.ts";
import { RECORDED_DECKS } from "./recorded-decks.ts";
import { findRecordedIdealBoard } from "./recorded-ideal-boards.ts";
import type { GameState } from "./state.ts";

// メガリザードンYex デッキ(DxKGxx-6pqCKy-xxJ8Yc)のカードで局面を作る。カードの効果はカードの記録による
const DECK_CODE = "DxKGxx-6pqCKy-xxJ8Yc";
const charmander = buildRecordedCard("048351");
const megaCharizardY = buildRecordedCard("049482");
const megaCharizardX = buildRecordedCard("048353");
const oricorio = buildRecordedCard("048358");
const megaKangaskhan = buildRecordedCard("047847");
const talonflame = buildRecordedCard("050400");
const latias = buildRecordedCard("049524");
const meowth = buildRecordedCard("049694");
const rareCandy = buildRecordedCard("050423");
const fire = buildRecordedCard("050746");
const ignition = buildRecordedCard("049452");
const hilda = buildRecordedCard("048694");

function createGuide() {
  const deck = RECORDED_DECKS.find(({ deckCode }) => deckCode === DECK_CODE);
  const idealBoard = findRecordedIdealBoard(DECK_CODE);
  if (deck === undefined || idealBoard === undefined) {
    throw new Error(`${DECK_CODE} のデッキか理想の盤面が無い`);
  }
  return createIdealBoardGuide(
    idealBoard,
    buildDeck(cardRecordTable, deck.decklist)
  );
}

function createPlayoutContext(state: GameState) {
  const playout = createIdealBoardPlayout(createGuide(), 1);
  const context: EffectContext = { choices: playout, state };
  return { context, playout };
}

describe("理想の盤面から足りないものを読む", () => {
  test("足りないポケモン 1 匹ごとに、たねポケモン、そのポケモン、進化させるカードの順に並べる", () => {
    const state = buildState({ active: meowth, bench: [charmander] });
    expect(createGuide().listPiecesToPlay(state)).toEqual([
      // 途中の盤面の条件が先、理想の盤面の条件が後。それぞれ、条件を書いた順
      "メガガルーラex",
      "ファイアローex",
      "オドリドリex",
      "ラティアスex",
      // 場のヒトカゲ 1 匹は、メガリザードンXex の進化元として数える
      "メガリザードンXex",
      "ふしぎなアメ",
      "ヒトカゲ",
      "メガリザードンYex",
      "ふしぎなアメ",
    ]);
  });

  test("手札にあるカードは、手札に加えたいカードから除く", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [charmander],
      hand: [talonflame, rareCandy],
    });
    expect(createGuide().listPiecesToAcquire(state)).toEqual([
      "オドリドリex",
      "ラティアスex",
      "メガリザードンXex",
      "ヒトカゲ",
      "メガリザードンYex",
      "ふしぎなアメ",
    ]);
  });

  test("途中の盤面の攻撃役がワザを使えるエネルギーを持ったら、途中の盤面のポケモンをもう求めない", () => {
    const state = buildState({ active: talonflame, bench: [charmander] });
    activeOf(state).energies.push(fire, fire);
    expect(createGuide().listPiecesToPlay(state)).not.toContain(
      "メガガルーラex"
    );
  });

  test("ついているポケモンで働きが変わるエネルギーは、つけた形で足りない個数を数える", () => {
    const guide = createGuide();
    const state = buildState({ active: megaKangaskhan, bench: [talonflame] });
    const attacker = benchAt(state, 0);
    expect(guide.listAttackEnergyShortfalls(state)).toEqual([
      {
        attackName: "かぎづめハント",
        boardIndex: 0,
        pokemon: attacker,
        unpaidCount: 2,
      },
    ]);
    expect(
      guide.countUnpaidAfterAttaching(
        state,
        attacker,
        "かぎづめハント",
        ignition
      )
    ).toBe(0);
    expect(
      guide.countUnpaidAfterAttaching(state, attacker, "かぎづめハント", fire)
    ).toBe(1);
    expect(attacker.energies).toEqual([]);
    expect(
      guide.countUnpaidIfInPlayWith(state, megaCharizardY, "プロージョンY", [
        fire,
        fire,
        ignition,
      ])
    ).toBe(0);
    expect(state.bench).toHaveLength(1);
  });
});

describe("理想の盤面に近づく試し回しの手順", () => {
  test("後攻の最初の番に、引く特性を使ってから攻撃役を出し、エネルギーをつけてバトル場に出し、書かれたワザを選ぶ", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [latias, charmander],
      deck: Array.from({ length: 10 }, () => fire),
      hand: [talonflame, ignition],
      turn: 1,
    });
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(state.abilityNamesUsedThisTurn).toContain("おつかいダッシュ");
    expect(activeOf(state).name).toBe("ファイアローex");
    expect(namesOf(activeOf(state).energies)).toEqual([
      "イグニッションエネルギー",
    ]);
    expect(playout.chooseAttack(context)?.attack.name).toBe("かぎづめハント");
    // 攻撃役でないポケモンには、手札の基本炎エネルギーをつけない
    expect(
      state.bench.every(
        (pokemon) =>
          pokemon.energies.length === 0 || pokemon.name === "ファイアローex"
      )
    ).toBe(true);
  });

  test("ワザの効果で山札から選ぶカードは、足りないポケモンと進化させるカードから選ぶ", () => {
    const state = buildState({
      active: talonflame,
      bench: [charmander],
      deck: [fire, meowth, megaCharizardX, fire, rareCandy, megaCharizardY],
    });
    activeOf(state).energies.push(fire, fire);
    const { context, playout } = createPlayoutContext(state);
    const attack = playout.chooseAttack(context);
    if (attack === undefined) {
      throw new Error("使えるワザが無い");
    }
    useAttack(context, attack);
    expect(namesOf(state.hand)).toEqual(["メガリザードンXex", "ふしぎなアメ"]);
  });

  test("エネルギーをトラッシュするワザでは、番の終わりにトラッシュされるエネルギーだけを選ぶ", () => {
    const state = buildState({ active: megaCharizardY });
    activeOf(state).energies.push(fire, fire, ignition);
    const { context, playout } = createPlayoutContext(state);
    const attack = playout.chooseAttack(context);
    expect(attack?.attack.name).toBe("プロージョンY");
    if (attack === undefined) {
      throw new Error("使えるワザが無い");
    }
    useAttack(context, attack);
    expect(namesOf(activeOf(state).energies)).toEqual([
      "基本炎エネルギー",
      "基本炎エネルギー",
    ]);
  });

  test("手札のエネルギーは、つけるとこの番にワザを使える攻撃役を先に選び、番の終わりにトラッシュされるものは残す", () => {
    const guide = createGuide();
    const state = buildState({
      active: megaCharizardY,
      bench: [talonflame, oricorio],
      hand: [ignition, fire],
    });
    activeOf(state).energies.push(fire);
    const { context } = createPlayoutContext(state);
    const first = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    expect([first?.card.name, first?.targetIndex]).toEqual([
      "イグニッションエネルギー",
      1,
    ]);
    state.hand = [fire];
    benchAt(state, 0).energies.push(fire, fire);
    const second = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    expect([second?.card.name, second?.targetIndex]).toEqual([
      "基本炎エネルギー",
      0,
    ]);
  });

  test("番の終わりにトラッシュされるエネルギーは、その番にワザを使えないなら、つけない", () => {
    const guide = createGuide();
    // 先攻の最初の番はワザを使えない(docs/pokemon-tcg/basic-rules.md「番の流れ」)
    const firstTurn = buildState({
      active: megaKangaskhan,
      bench: [latias, talonflame],
      hand: [ignition],
      turn: 1,
      wentFirst: true,
    });
    expect(
      chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(firstTurn).context
      )
    ).toBeUndefined();
    // バトルポケモンがにげられず、入れ替えるカードも無いので、ベンチの攻撃役はこの番にワザを使えない
    const stuck = buildState({
      active: megaKangaskhan,
      bench: [talonflame],
      hand: [ignition],
    });
    expect(
      chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(stuck).context
      )
    ).toBeUndefined();
  });

  test("トラッシュした枚数でダメージが決まるワザでは、取れるサイドが増えない分のエネルギーを残す", () => {
    const state = buildState({ active: megaCharizardX, bench: [oricorio] });
    activeOf(state).energies.push(fire, fire, fire, fire);
    benchAt(state, 0).energies.push(fire, fire);
    const { context, playout } = createPlayoutContext(state);
    const attack = playout.chooseAttack(context);
    expect(attack?.attack.name).toBe("インフェルノX");
    if (attack === undefined) {
      throw new Error("使えるワザが無い");
    }
    useAttack(context, attack);
    // 4 枚で 360 ダメージになり、取れるサイドは 3 枚で頭打ちになる。ベンチの 2 枚から先に使い、バトルポケモンに 2 枚を残す
    expect(state.opponentFieldDamage.active).toBe(360);
    expect(activeOf(state).energies).toHaveLength(2);
    expect(benchAt(state, 0).energies).toHaveLength(0);
  });

  test("手札をトラッシュするコストでは、理想の盤面に足りないカードとエネルギーを残す", () => {
    // ハイパーボール(050742)は手札を 2 枚トラッシュして、山札からポケモンを 1 枚手札に加える
    const ultraBall = buildRecordedCard("050742");
    const state = buildState({
      active: megaKangaskhan,
      bench: [charmander],
      deck: [talonflame, fire, fire],
      hand: [ultraBall, megaCharizardX, fire, meowth, meowth],
    });
    const { context } = createPlayoutContext(state);
    performAction(context, { card: ultraBall, kind: "playTrainer" });
    expect(namesOf(state.discard)).toEqual([
      "ハイパーボール",
      "ニャースex",
      "ニャースex",
    ]);
    expect(namesOf(state.hand)).toContain("ファイアローex");
  });

  test("ワザを使える攻撃役がいない番は、バトル場にいると書かれたポケモンを前に出し、引く特性を使う", () => {
    const state = buildState({
      active: oricorio,
      bench: [megaKangaskhan, latias],
      deck: Array.from({ length: 10 }, () => meowth),
    });
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(activeOf(state).name).toBe("メガガルーラex");
    expect(state.abilityNamesUsedThisTurn).toContain("おつかいダッシュ");
  });

  test("手札のエネルギーをつける特性は、攻撃役のワザに足りた後も、攻撃役につけ続ける", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX, oricorio, latias],
      deck: Array.from({ length: 10 }, () => fire),
      hand: [fire, fire, fire, fire],
    });
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    // 引いた 2 枚を含む 6 枚を、手札からの 1 枚と特性でメガリザードンXex につけてから、バトル場に出す
    expect(activeOf(state).name).toBe("メガリザードンXex");
    expect(activeOf(state).energies).toHaveLength(6);
  });

  test("山札を探すサポートを勧めるかは、ほしいカードが山札にあるかサイドにあるかで変えない", () => {
    const hintedActionWith = (place: "deck" | "prizes") => {
      const state = buildState({
        active: meowth,
        deck: place === "deck" ? [megaCharizardX, fire] : [fire],
        hand: [hilda],
      });
      if (place === "prizes") {
        state.prizes[0] = megaCharizardX;
      }
      const { context } = createPlayoutContext(state);
      return createIdealBoardHint(createGuide()).chooseTurnAction(context);
    };
    // トウコは山札から進化ポケモンを手札に加える(カードの記録 048694)。プレイヤーは山札とサイドの分かれ方を知らない
    expect(hintedActionWith("deck")).toEqual({
      card: hilda,
      kind: "playTrainer",
    });
    expect(hintedActionWith("prizes")).toEqual({
      card: hilda,
      kind: "playTrainer",
    });
  });

  test("足りない攻撃役がいないときは、手札のエネルギーをつけない", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [oricorio],
      hand: [fire],
    });
    const { context } = createPlayoutContext(state);
    expect(
      chooseEnergyAttachmentTowardIdealBoard(createGuide(), context)
    ).toBeUndefined();
  });
});
