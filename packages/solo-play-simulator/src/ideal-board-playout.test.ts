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
import type { Card } from "./cards.ts";
import type { EffectContext } from "./effect-choices.ts";
import { buildDeck } from "./engine.ts";
import { createIdealBoardGuide } from "./ideal-board-guide.ts";
import {
  chooseEnergyAttachmentTowardIdealBoard,
  createIdealBoardHint,
  createIdealBoardPlayout,
  deferHandShuffleUntilPiecesPlayed,
  filterTurnActionsTowardIdealBoard,
} from "./ideal-board-playout.ts";
import { listAvailableActions, performAction } from "./player-actions.ts";
import { RECORDED_DECKS } from "./recorded-decks.ts";
import { findRecordedIdealBoard } from "./recorded-ideal-boards.ts";
import { type GameState, PokemonInPlay } from "./state.ts";

// メガリザードンYex デッキ(DxKGxx-6pqCKy-xxJ8Yc)のカードで局面を作る。カードの効果はカードの記録による
const DECK_CODE = "DxKGxx-6pqCKy-xxJ8Yc";
const charmander = buildRecordedCard("048351");
const charmeleon = buildRecordedCard("049481");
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
  test("足りないポケモン 1 匹ごとに、たねポケモン、そのポケモン、進化させるための道のカードの順に並べる", () => {
    const state = buildState({ active: meowth, bench: [charmander] });
    expect(createGuide().listPiecesToPlay(state)).toEqual([
      // 途中の盤面の条件が先、理想の盤面の条件が後。それぞれ、条件を書いた順
      "メガガルーラex",
      "ファイアローex",
      "オドリドリex",
      "ラティアスex",
      // 場のヒトカゲ 1 匹は、メガリザードンXex の進化元として数える
      "メガリザードンXex",
      // 進化させるための道は、ふしぎなアメ(050423)とリザード(049481)の 2 通り。どちらも手札に無ければ両方を並べる
      "ふしぎなアメ",
      "リザード",
      "ヒトカゲ",
      "メガリザードンYex",
      "ふしぎなアメ",
      "リザード",
    ]);
  });

  test("バトル場にいると書かれたポケモンは、バトル場に置くと次の相手の攻撃できぜつするなら、足りないカードに並べない", () => {
    // メガガルーラex(047847)は HP 300 で、きぜつすると相手はサイドを 3 枚取る。相手の 4 回目からの攻撃は 300 ダメージ
    // (battle-style-solo-play-rules.ts)
    const piecesAfter = (opponentTurnCount: number, hand: Card[] = []) => {
      const state = buildState({ active: latias, bench: [oricorio], hand });
      state.opponentTurnCount = opponentTurnCount;
      return createGuide().listPiecesToPlay(state);
    };
    expect(piecesAfter(2)[0]).toBe("メガガルーラex");
    expect(piecesAfter(3)).not.toContain("メガガルーラex");
    expect(piecesAfter(3)[0]).toBe("ファイアローex");
    // ファイアローex(050400)が手札にあれば、手札からベンチに出る特性「エキサイトダイブ」を使うのに、無色のメガシンカex が
    // 場に要る。メガガルーラex は、ベンチに置いたままでもこの役を果たすので、足りないカードに並べる
    expect(piecesAfter(3, [talonflame]).slice(0, 2)).toEqual([
      "メガガルーラex",
      "ファイアローex",
    ]);
  });

  test("進化させるための道のカードが手札にあれば、その道のカードだけを並べる", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [charmander, talonflame, oricorio, latias],
      hand: [charmeleon],
    });
    expect(createGuide().listPiecesToPlay(state)).toEqual([
      "メガリザードンXex",
      "リザード",
      "ヒトカゲ",
      "メガリザードンYex",
      "ふしぎなアメ",
      "リザード",
    ]);
  });

  test("サイドにしか無いと分かった攻撃役の代わりに、同じ進化の系統でまだ手に入る攻撃役を 2 匹ぶん数える", () => {
    // メガリザードンYex(049482)はデッキに 1 枚、メガリザードンXex(048353)は 2 枚。どちらもヒトカゲから進化する
    const state = buildState({
      active: megaKangaskhan,
      bench: [charmander, talonflame, oricorio, latias],
      deck: [megaCharizardX, megaCharizardX],
    });
    state.prizes[0] = megaCharizardY;
    state.noteWholeDeckSeen();
    const guide = createGuide();
    expect(guide.listPiecesToPlay(state)).toEqual([
      "メガリザードンXex",
      "ふしぎなアメ",
      "リザード",
      "ヒトカゲ",
      "メガリザードンXex",
      "ふしぎなアメ",
      "リザード",
    ]);
    // 山札のメガリザードンXex が 1 枚だけなら、代わりにできる余りが無い
    const withoutSpare = buildState({
      active: megaKangaskhan,
      bench: [charmander, talonflame, oricorio, latias],
      deck: [megaCharizardX],
    });
    withoutSpare.prizes[0] = megaCharizardY;
    withoutSpare.noteWholeDeckSeen();
    expect(guide.listPiecesToPlay(withoutSpare)).toEqual([
      "メガリザードンXex",
      "ふしぎなアメ",
      "リザード",
    ]);
  });

  test("手札の攻撃役を、引き足さずに進化させられるかを読む", () => {
    const guide = createGuide();
    const holds = (bench: Card[], hand: Card[]) =>
      guide.holdsAttackerRouteInHand(
        buildState({ active: megaKangaskhan, bench, hand })
      );
    expect(holds([charmander], [megaCharizardX, charmeleon])).toBe(true);
    expect(holds([charmander], [megaCharizardX, rareCandy])).toBe(true);
    expect(holds([charmeleon], [megaCharizardX])).toBe(true);
    // 進化させるための道のカードが無い
    expect(holds([charmander], [megaCharizardX])).toBe(false);
    // 攻撃役のカードが無い
    expect(holds([charmander], [charmeleon, rareCandy])).toBe(false);
  });

  test("手札にあるカードは、手札に加えたいカードから除く", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [charmander],
      hand: [talonflame, rareCandy],
    });
    expect(createGuide().listPiecesToAcquire(state)).toEqual([
      "ラティアスex",
      "メガリザードンXex",
      "ヒトカゲ",
      "メガリザードンYex",
      "ふしぎなアメ",
      "リザード",
      // オドリドリex の特性は、炎のメガシンカex が場にいないと使えない(カードの記録 048358)ので、後に回す
      "オドリドリex",
    ]);
  });

  test("特性を使うのに要るポケモンが場に出たら、そのカードを後に回さない", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX],
      hand: [talonflame],
    });
    expect(createGuide().listPiecesToAcquire(state)).toEqual([
      "オドリドリex",
      "ラティアスex",
      "ヒトカゲ",
      "メガリザードンYex",
      "ふしぎなアメ",
      "リザード",
    ]);
  });

  test("特性を使うのに要るポケモンの進化の道が手札にそろっていれば、そのカードを後に回さない", () => {
    // 場のリザードは、手札のメガリザードンXex(048353)に次の番までに進化できる。オドリドリex(048358)を先に加えておけば、
    // 進化した番から特性を使える
    const guide = createGuide();
    const assembled = buildState({
      active: megaKangaskhan,
      bench: [charmeleon],
      hand: [megaCharizardX, talonflame],
    });
    expect(guide.listPiecesToAcquire(assembled)[0]).toBe("オドリドリex");
    // 進化させるための道のカードが手札に無ければ、次の番に場にいるとは限らないので、後に回す
    const withoutRoute = buildState({
      active: megaKangaskhan,
      bench: [charmander],
      hand: [megaCharizardX, talonflame],
    });
    expect(guide.listPiecesToAcquire(withoutRoute).at(-1)).toBe("オドリドリex");
  });

  test("つけると特性を失うポケモンには、失うものがあるうちは、手札のエネルギーをつけるのを勧めない", () => {
    // ヒトカゲの「みがる」は、エネルギーがついていない間だけ働く(カードの記録 048351)。つけると、エネルギーを
    // トラッシュせずににげられるポケモンがベンチにいなくなる(失うものが無いときの扱いは、下の 2026-12-03 のテスト)
    const guide = createGuide();
    const state = buildState({
      active: megaKangaskhan,
      bench: [charmander],
      hand: [fire],
    });
    const { context } = createPlayoutContext(state);
    expect(guide.keepsAbilityByStayingWithoutEnergy(benchAt(state, 0))).toBe(
      true
    );
    expect(
      chooseEnergyAttachmentTowardIdealBoard(guide, context)
    ).toBeUndefined();
    // すでにエネルギーがついていれば特性はもう働いていないので、つけるのを勧める
    benchAt(state, 0).energies.push(fire);
    expect(guide.keepsAbilityByStayingWithoutEnergy(benchAt(state, 0))).toBe(
      false
    );
    expect(
      chooseEnergyAttachmentTowardIdealBoard(guide, context)?.targetIndex
    ).toBe(1);
  });

  test("攻撃役へ進化していくバトルポケモンは、エネルギーをトラッシュせずににげられるなら、ほかのポケモンと入れ替えるのを勧める", () => {
    // ヒトカゲは HP 80(048351)。バトル場に置いたままきぜつすると、メガリザードンに進化できなくなる
    const state = buildState({
      active: charmander,
      bench: [latias],
      turn: 1,
      wentFirst: true,
    });
    const { context } = createPlayoutContext(state);
    expect(
      createIdealBoardHint(createGuide()).chooseTurnAction(context)
    ).toMatchObject({ benchIndex: 0, kind: "retreat" });
  });

  test("攻撃役へ進化していくバトルポケモンを下げるために、きぜつさせると攻撃役を作れなくなるポケモンをバトル場に出すのは勧めない", () => {
    // 相手の 4 回目からの攻撃は 300 ダメージ(battle-style-solo-play-rules.ts)。オドリドリex(048358、HP 190)も
    // ラティアスex(049524、HP 210)も、バトル場に出すときぜつし、相手はサイドを 2 枚取る
    const hint = createIdealBoardHint(createGuide());
    const build = (bench: Card[], opponentPrizesLeft: number) => {
      const state = buildState({
        active: charmander,
        bench,
        turn: 4,
        wentFirst: true,
      });
      state.opponentTurnCount = 3;
      state.opponentRemainingPrizeCount = opponentPrizesLeft;
      state.hasUsedSupporter = true;
      return state;
    };
    const actionWith = (bench: Card[], opponentPrizesLeft: number) =>
      hint.chooseTurnAction(
        createPlayoutContext(build(bench, opponentPrizesLeft)).context
      );
    // オドリドリex は、場でただ 1 匹の、手札のエネルギーをつける特性「エキサイトターボ」を持つポケモン
    expect(actionWith([oricorio], 4)).toBeUndefined();
    // ラティアスex は、きぜつしても、エネルギーをつける手段は残る
    expect(actionWith([latias, oricorio], 4)).toMatchObject({
      benchIndex: 0,
      kind: "retreat",
    });
    // 相手のサイドの残りが 2 枚なら、ラティアスex のきぜつで負ける
    expect(actionWith([latias, oricorio], 2)).toBeUndefined();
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

  test("手札をトラッシュするコストでは、攻撃役の予備を、場に出す予定の無いポケモンやほかのカードより残す", () => {
    const ultraBall = buildRecordedCard("050742");
    // メガリザードンXex は場に 1 匹いて理想の盤面の数は足りているが、手札の 1 枚は、場の 1 匹がきぜつした後の次の攻撃役になる
    const state = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX],
      deck: [talonflame],
      hand: [ultraBall, megaCharizardX, meowth, hilda],
    });
    // この番はもうサポートを使ったので、手札のトウコ(048694)は、この番に使うサポートに数えない
    state.hasUsedSupporter = true;
    const { context } = createPlayoutContext(state);
    performAction(context, { card: ultraBall, kind: "playTrainer" });
    expect(namesOf(state.discard)).toEqual([
      "ハイパーボール",
      "ニャースex",
      "トウコ",
    ]);
    expect(namesOf(state.hand)).toContain("メガリザードンXex");
  });

  test("きぜつした後にバトル場に出すポケモンは、攻撃役へ進化していくポケモンを避ける", () => {
    // リザード(049481)はメガリザードンへ進化する。バトル場に出してきぜつすると次の攻撃役がいなくなるので、エネルギーが
    // 多くついていても、ほかに出せるポケモン(ラティアスex)がいればそちらを出す
    const state = buildState({ bench: [charmeleon, latias] });
    benchAt(state, 0).energies.push(fire, fire);
    benchAt(state, 1).energies.push(fire);
    benchAt(state, 1).damage = 200;
    const { playout } = createPlayoutContext(state);
    expect(
      playout.choosePokemonToPromoteAfterKnockOut(state, state.bench).name
    ).toBe("ラティアスex");
    // 出せるポケモンがほかにいなければ、リザードを出す
    expect(
      playout.choosePokemonToPromoteAfterKnockOut(state, [benchAt(state, 0)])
        .name
    ).toBe("リザード");
  });

  test("進化の系統のポケモンが、これから作る攻撃役の数より多く場にいれば、余りはバトル場に出せる", () => {
    // これから作る攻撃役はメガリザードンXex と Yex の 2 匹。ヒトカゲが 3 匹いれば 1 匹は余る
    const guide = createGuide();
    const state = buildState({ bench: [charmander, charmander, charmander] });
    benchAt(state, 0).energies.push(fire);
    expect(
      state.bench.map((pokemon) => guide.isNeededForAttackers(state, pokemon))
    ).toEqual([true, true, false]);
    // 2 匹しかいなければ、どちらも失えない
    const two = buildState({ bench: [charmander, charmander] });
    expect(
      two.bench.map((pokemon) => guide.isNeededForAttackers(two, pokemon))
    ).toEqual([true, true]);
    // メガリザードンYex がサイドにしか無いと分かれば、作る攻撃役は 1 匹になり、1 匹が余る
    two.prizes[0] = megaCharizardY;
    two.noteWholeDeckSeen();
    expect(
      two.bench.map((pokemon) => guide.isNeededForAttackers(two, pokemon))
    ).toEqual([true, false]);
  });

  test("バトル場に出すポケモンは、バトル場に出たまま次の相手の攻撃できぜつするものを後に回し、その中では取られるサイドが少ないものを先に選ぶ", () => {
    // 次の相手の攻撃は 200 ダメージ(相手の 3 回目の番)。ファイアローex(HP 280、にげるエネルギー 0、050400)は残る。
    // 残り HP 80 は、受ける前の HP 280 と同じく、その次の 300 ダメージで残らないので、受けても失うものが無い。
    // オドリドリex(HP 190、にげるエネルギー 1、048358)とヒトカゲ(HP 80、048351)は残らない
    const state = buildState({ bench: [charmander, oricorio, talonflame] });
    state.opponentTurnCount = 2;
    const { playout } = createPlayoutContext(state);
    expect(
      playout.choosePokemonToPromoteAfterKnockOut(state, state.bench).name
    ).toBe("ファイアローex");
    // 残るポケモンがいなければ、失えないヒトカゲ(1 匹だけ)を避けて、オドリドリex を出す
    expect(
      playout.choosePokemonToPromoteAfterKnockOut(state, [
        benchAt(state, 0),
        benchAt(state, 1),
      ]).name
    ).toBe("オドリドリex");
    // ヒトカゲが 3 匹いて 1 匹余るなら、取られるサイドが 1 枚で済むヒトカゲを出す
    const spare = buildState({
      bench: [charmander, charmander, charmander, oricorio],
    });
    spare.opponentTurnCount = 2;
    expect(
      createPlayoutContext(spare).playout.choosePokemonToPromoteAfterKnockOut(
        spare,
        spare.bench
      )
    ).toBe(benchAt(spare, 2));
  });

  test("きぜつした後に出す、にげるエネルギーが 0 のポケモンは、次の相手の攻撃で残らなくても、バトル場に出すのを後に回さない", () => {
    // 相手の番にバトル場に出したポケモンは、次の自分の番ににげれば攻撃を受けない。ラティアスex のスカイライン(046248)で、
    // たねポケモンのにげるエネルギーは 0 になる。メガガルーラex(047847)は、バトル場でおつかいダッシュを使ってから
    // ベンチに下がれる
    const withLatias = buildState({
      bench: [oricorio, megaKangaskhan, latias],
    });
    withLatias.opponentTurnCount = 3;
    withLatias.turnOwner = "opponent";
    expect(
      createPlayoutContext(
        withLatias
      ).playout.choosePokemonToPromoteAfterKnockOut(
        withLatias,
        withLatias.bench
      ).name
    ).toBe("メガガルーラex");
    // ラティアスex がいなければ、にげるエネルギーが 3 個要るメガガルーラex(きぜつで取られるサイド 3 枚)を後に回す
    const withoutLatias = buildState({ bench: [megaKangaskhan, oricorio] });
    withoutLatias.opponentTurnCount = 3;
    withoutLatias.turnOwner = "opponent";
    expect(
      createPlayoutContext(
        withoutLatias
      ).playout.choosePokemonToPromoteAfterKnockOut(
        withoutLatias,
        withoutLatias.bench
      ).name
    ).toBe("オドリドリex");
    // 自分の番に出すポケモンは、番の終わりにバトル場にいれば次の相手の攻撃を受ける(にげられるのは次の自分の番)。にげる
    // エネルギーが 0 でも、きぜつで取られるサイドが少ないポケモン(サイド 2 枚)を先に選ぶ。取られるサイドが同じ
    // オドリドリex(048358)とラティアスex(049524)では、場でただ 1 匹の、手札のエネルギーをつける特性を持つ
    // オドリドリex を残す(先攻・試行 214 の 6 回目の番)
    const inOwnTurn = buildState({
      active: charmander,
      bench: [megaKangaskhan, oricorio, latias],
    });
    inOwnTurn.opponentTurnCount = 3;
    expect(
      namesOf(
        createIdealBoardHint(createGuide()).choices.choosePokemon(inOwnTurn, {
          candidates: inOwnTurn.bench,
          maxCount: 1,
          minCount: 1,
          purpose: "バトル場に出すポケモン",
          role: "newActive",
        })
      )
    ).toEqual(["ラティアスex"]);
    // あと 1 個でワザを使える攻撃役も、自分の番に出すと、次の番の前にきぜつして、ついているエネルギーごと失う。
    // かぎづめハントは無色 2 個、HP 280(050400)で、次の相手の攻撃は 300 ダメージ
    const withAttacker = buildState({
      active: megaCharizardY,
      bench: [talonflame, oricorio, megaKangaskhan],
    });
    withAttacker.opponentTurnCount = 3;
    benchAt(withAttacker, 0).energies.push(fire);
    const promotedIn = (state: GameState) =>
      namesOf(
        createIdealBoardHint(createGuide()).choices.choosePokemon(state, {
          candidates: state.bench,
          maxCount: 1,
          minCount: 1,
          purpose: "バトル場に出すポケモン",
          role: "newActive",
        })
      );
    expect(promotedIn(withAttacker)).toEqual(["オドリドリex"]);
    // 相手の番(バトルポケモンがきぜつした後)に出すなら、次の自分の番にエネルギーをつけてワザを使える
    withAttacker.turnOwner = "opponent";
    expect(promotedIn(withAttacker)).toEqual(["ファイアローex"]);
  });

  test("手札のエネルギーをつける特性は、攻撃役のエネルギーが増えるなら勧める", () => {
    // オドリドリex の「エキサイトターボ」(048358)。勧めに入っていないと、探索は「番を終える」を勧めとして扱い、
    // 手札にエネルギーを抱えたまま番を終える
    const state = buildState({
      active: megaKangaskhan,
      bench: [talonflame, oricorio, latias, megaCharizardX, megaCharizardY],
      hand: [fire],
    });
    state.hasAttachedEnergy = true;
    benchAt(state, 3).energies.push(fire, fire);
    benchAt(state, 4).energies.push(fire, fire, fire);
    const { context } = createPlayoutContext(state);
    expect(
      createIdealBoardHint(createGuide()).chooseTurnAction(context)
    ).toMatchObject({ abilityName: "エキサイトターボ", kind: "useAbility" });
  });

  test("番の終わりにトラッシュされるエネルギーをベンチの攻撃役につけたら、ほかの手の前にバトル場に出す", () => {
    // ヒトカゲはエネルギーがついていなければ、にげるためのエネルギーが 0(カードの記録 048351)。リザード(049481)に
    // 進化するとにげられなくなるので、進化の前に入れ替えないと、ファイアローex につけたイグニッションエネルギー
    // (049452)を使わずに失う
    const state = buildState({
      active: charmander,
      bench: [talonflame],
      hand: [ignition, charmeleon],
    });
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(activeOf(state).name).toBe("ファイアローex");
    expect(namesOf(activeOf(state).energies)).toEqual([
      "イグニッションエネルギー",
    ]);
  });

  test("手札をトラッシュして山札を探すカードは、ほしいカードを手札に加えられないときは使わない", () => {
    const ultraBall = buildRecordedCard("050742");
    // 理想の盤面のポケモンがすべて場にいて、ベンチに空きも無い。ハイパーボール(050742)で手札を 2 枚トラッシュしても、
    // 得るものが無い
    const state = buildState({
      active: megaKangaskhan,
      bench: [talonflame, oricorio, latias, megaCharizardX, megaCharizardY],
      deck: [meowth, fire, fire],
      hand: [ultraBall, meowth, meowth],
    });
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(namesOf(state.discard)).toEqual([]);
    expect(namesOf(state.hand)).toContain("ハイパーボール");
  });

  test("ワザを使える攻撃役がいない番は、バトル場にいると書かれたポケモンをバトル場に出し、引く特性を使う", () => {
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

  test("山札全体を見た後は、サイドにしか無いポケモンを求めず、それを探すサポートも勧めない", () => {
    const state = buildState({
      active: megaKangaskhan,
      bench: [talonflame, oricorio, latias, megaCharizardX],
      // 山札には、トウコで手札に加えられるカード(進化ポケモンとエネルギー)を置かない
      deck: [rareCandy],
      hand: [hilda],
    });
    state.prizes[0] = megaCharizardY;
    const guide = createGuide();
    const { context } = createPlayoutContext(state);
    // サイドの中身を知らない間は、メガリザードンYex を求め、トウコ(カードの記録 048694)で探そうとする
    expect(guide.listPiecesToPlay(state)).toContain("メガリザードンYex");
    expect(
      guide.listMissingAttackers(state).map(({ card }) => card.name)
    ).toEqual(["メガリザードンYex"]);
    expect(createIdealBoardHint(guide).chooseTurnAction(context)).toEqual({
      card: hilda,
      kind: "playTrainer",
    });
    // 山札全体を見て、メガリザードンYex がサイドにしか無いと分かった後は、求めない
    state.noteWholeDeckSeen();
    expect(guide.listPiecesToPlay(state)).toEqual([]);
    expect(guide.listMissingAttackers(state)).toEqual([]);
    expect(
      createIdealBoardHint(guide).chooseTurnAction(context)
    ).toBeUndefined();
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

describe("先攻・試行 1 の負け(2026-12-02 の計測)から足した決まり", () => {
  const lillie = buildRecordedCard("050468");
  const pokemonSwitch = buildRecordedCard("050744");
  const redCard = buildRecordedCard("050205");
  const cyclone = buildRecordedCard("049380");
  const pokePad = buildRecordedCard("050743");
  const hint = createIdealBoardHint(createGuide());

  test("理想の盤面に無いワザでも、つければバトルポケモンがこの番にワザを使えるなら、エネルギーをつける", () => {
    // リザードのヒートブラスト(049481)は炎と無色で 50 ダメージ
    const state = buildState({ active: charmeleon, hand: [fire] });
    activeOf(state).energies.push(fire);
    const { context } = createPlayoutContext(state);
    expect(
      chooseEnergyAttachmentTowardIdealBoard(createGuide(), context)
    ).toMatchObject({ kind: "attachEnergy", targetIndex: 0 });
    // 1 枚ではワザに足りないなら、つけない
    const short = buildState({ active: charmeleon, hand: [fire] });
    expect(
      chooseEnergyAttachmentTowardIdealBoard(
        createGuide(),
        createPlayoutContext(short).context
      )
    ).toBeUndefined();
    // つけると特性を失うヒトカゲ(048351)には、ワザを使えるようになっても、つけない
    const charmanderActive = buildState({ active: charmander, hand: [fire] });
    expect(
      chooseEnergyAttachmentTowardIdealBoard(
        createGuide(),
        createPlayoutContext(charmanderActive).context
      )
    ).toBeUndefined();
  });

  test("手放すものがある手を見分ける", () => {
    const needsClearGainToPlay = (state: GameState, card: Card) =>
      hint.needsClearGain(createPlayoutContext(state).context, {
        card,
        kind: "playTrainer",
      });
    const plain = buildState({ active: megaKangaskhan, bench: [charmander] });
    // 入れ替えるだけのカード(050744)と、何も起きないカード(050205)
    expect(needsClearGainToPlay(plain, pokemonSwitch)).toBe(true);
    expect(needsClearGainToPlay(plain, redCard)).toBe(true);
    // 山札からポケモンを加えるカード(050743)は、手放すものが無い
    expect(needsClearGainToPlay(plain, pokePad)).toBe(false);
    // 場のポケモンを手札に戻すカード(049380)は、戻したポケモンの進化とエネルギーを場から失う。デッキに 1 枚で、
    // 使うと、きぜつするバトルポケモンを戻してサイドを取られなくするのに、もう使えない。ダメカンがのったポケモンが
    // いても、確かに良いときだけ選ぶ
    expect(needsClearGainToPlay(plain, cyclone)).toBe(true);
    const damaged = buildState({ active: megaKangaskhan, bench: [charmander] });
    activeOf(damaged).damage = 200;
    expect(needsClearGainToPlay(damaged, cyclone)).toBe(true);
    // 手札を山札に戻すカード(050468。戻した後、自分のサイドの残りが 6 枚なら 8 枚引く)は、進化の道がそろった攻撃役が
    // 手札にあり、戻す枚数より引く枚数が少ないときだけ、手放すものがある
    expect(needsClearGainToPlay(plain, lillie)).toBe(false);
    const route = [megaCharizardX, charmeleon];
    const spares = [fire, fire, fire, fire, fire, fire, fire];
    const buildHoldingRoute = (others: Card[]) =>
      buildState({
        active: megaKangaskhan,
        bench: [charmander],
        deck: [fire, fire, fire, fire, fire, fire, fire, fire, fire, fire],
        hand: [lillie, ...route, ...others],
      });
    // 戻すのは 9 枚で、引くのは 8 枚
    expect(needsClearGainToPlay(buildHoldingRoute(spares), lillie)).toBe(true);
    // 戻すのは 2 枚で、引くのは 8 枚。進化の道のカードは山札に戻るだけで、手札は増える
    expect(needsClearGainToPlay(buildHoldingRoute([]), lillie)).toBe(false);
    // 手札からのエネルギー
    expect(
      hint.needsClearGain(createPlayoutContext(plain).context, {
        card: fire,
        kind: "attachEnergy",
        targetIndex: 0,
      })
    ).toBe(true);
    // にげる手は、どのポケモンをバトル場に出す手も数える(番に 1 回で、次の相手の攻撃を受けるポケモンが替わる)。得になる
    // 入れ替えは、手がかりが勧める
    const onlyCharmander = buildState({
      active: latias,
      bench: [oricorio, charmander],
      hand: [megaCharizardX],
    });
    onlyCharmander.opponentTurnCount = 3;
    const needsClearGainToRetreatTo = (benchIndex: number) =>
      hint.needsClearGain(createPlayoutContext(onlyCharmander).context, {
        benchIndex,
        energiesToDiscard: [],
        kind: "retreat",
      });
    expect(needsClearGainToRetreatTo(1)).toBe(true);
    expect(needsClearGainToRetreatTo(0)).toBe(true);
  });

  test("次の攻撃役へ進化できるたねポケモンは、攻撃役のカードが残っていれば、ベンチに出すのを勧める", () => {
    // 攻撃役は相手の攻撃できぜつし、場に出たばかりのポケモンはその番に進化できない(docs/pokemon-tcg/basic-rules.md 77 行)。
    // メガリザードンXex(048353)が場にいて、メガリザードンYex(049482)がサイドにしか無いと分かっていても、手札に
    // 2 枚目のメガリザードンXex があれば、ヒトカゲ(048351)を出しておくと、次の攻撃役を作れる
    const buildWithHand = (hand: Card[]) => {
      const state = buildState({
        active: latias,
        bench: [megaCharizardX, oricorio],
        hand,
      });
      state.prizes[0] = megaCharizardY;
      state.noteWholeDeckSeen();
      return hint.chooseTurnAction(createPlayoutContext(state).context);
    };
    expect(buildWithHand([charmander, megaCharizardX])).toMatchObject({
      card: charmander,
      kind: "placeOnBench",
    });
    // サイドのメガリザードンYex も、サイドを取れば手に入るので数える
    expect(buildWithHand([charmander])).toMatchObject({
      card: charmander,
      kind: "placeOnBench",
    });
    // 進化先の攻撃役のカードの残りが、場の進化前のポケモンの数と同じなら、勧めない(探索が試しの点数で決める)
    const enough = buildState({
      active: latias,
      bench: [megaCharizardX, oricorio, charmander],
      hand: [charmander],
    });
    enough.prizes[0] = megaCharizardY;
    enough.noteWholeDeckSeen();
    expect(
      hint.chooseTurnAction(createPlayoutContext(enough).context)?.kind
    ).not.toBe("placeOnBench");
  });

  test("バトルポケモンを攻撃役でないポケモンに進化させる手は、ベンチに下げる手の後に勧める", () => {
    // ヒトカゲ(048351)はエネルギーがついていなければにげるエネルギーが 0。リザード(049481)に進化すると 1 になる
    const state = buildState({
      active: charmander,
      bench: [latias],
      hand: [charmeleon],
    });
    state.opponentTurnCount = 0;
    const { context } = createPlayoutContext(state);
    expect(hint.chooseTurnAction(context)).toMatchObject({ kind: "retreat" });
  });

  test("バトルポケモンを進化させても次の相手の攻撃できぜつするなら、進化を勧めない", () => {
    // リザードは HP 100(049481)。相手の 1 回目の攻撃は 0、2 回目は 100 ダメージ
    // (battle-style-solo-play-rules.ts の calculateOpponentAttackDamage)
    const hintedAfter = (opponentTurnCount: number) => {
      const state = buildState({ active: charmander, hand: [charmeleon] });
      state.opponentTurnCount = opponentTurnCount;
      return hint.chooseTurnAction(createPlayoutContext(state).context);
    };
    expect(hintedAfter(0)).toMatchObject({ kind: "evolve" });
    expect(hintedAfter(1)).toBeUndefined();
  });

  test("場のポケモンが 1 匹だけなら、山札から、進化のカードより先にたねポケモンを加える", () => {
    const state = buildState({ active: charmander });
    const { playout } = createPlayoutContext(state);
    expect(
      namesOf(
        playout.chooseCards(state, {
          candidates: [charmeleon, charmander],
          fromDeck: true,
          maxCount: 1,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      )
    ).toEqual(["ヒトカゲ"]);
    // ベンチにポケモンがいれば、先に要る進化のカードを加える
    const withBench = buildState({
      active: megaKangaskhan,
      bench: [charmander],
    });
    expect(
      namesOf(
        createPlayoutContext(withBench).playout.chooseCards(withBench, {
          candidates: [charmeleon, charmander],
          fromDeck: true,
          maxCount: 1,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      )
    ).toEqual(["リザード"]);
  });

  test("試し回しの手順は、何も起きないカードと、進化の道がそろった手札を、引く枚数より多く山札に戻すカードを使わない", () => {
    // リーリエの決心(050468)は、手札をすべて山札に戻し、自分のサイドの残りが 6 枚なら 8 枚引く。スペシャルレッドカード
    // (050205)は、対戦風の一人回しでは何も起きない。メガリザードンYex(049482)は、リザードが場にいないので出せない
    const stuck = [
      redCard,
      megaCharizardY,
      megaCharizardY,
      megaCharizardX,
      charmeleon,
      redCard,
      redCard,
    ];
    const playTurnWith = (others: Card[]) => {
      const state = buildState({
        active: latias,
        deck: [fire, fire, fire, fire, fire, fire, fire, fire, fire, fire],
        hand: [megaCharizardX, charmeleon, lillie, ...others],
        turn: 2,
      });
      // ヒトカゲはこの番に場に出たので、進化できない(docs/pokemon-tcg/basic-rules.md 77 行)
      state.bench.push(new PokemonInPlay(charmander, 2));
      const { context, playout } = createPlayoutContext(state);
      playout.playTurn(context);
      return namesOf(state.hand);
    };
    // 戻すのは 9 枚で、引くのは 8 枚。手札の枚数が減るので、進化の道(リザード、メガリザードンXex)を手放さない
    expect(playTurnWith(stuck)).toContain("リーリエの決心");
    // 戻すのは 3 枚で、引くのは 8 枚。進化の道のカードは山札に戻るだけなので、使って引き直す
    expect(playTurnWith([redCard])).not.toContain("リーリエの決心");
  });
});

describe("2026-12-02 の計測の負けを読んで足した決まり", () => {
  const lillie = buildRecordedCard("050468");
  const ultraBall = buildRecordedCard("050742");
  const hint = createIdealBoardHint(createGuide());

  test("にげる手は、エネルギーをトラッシュしなくても、手放すものがある手に数える", () => {
    // にげるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 79 行)で、次の相手の攻撃を受けるポケモンが替わる
    const state = buildState({ active: megaCharizardX, bench: [latias] });
    activeOf(state).energies.push(fire, fire);
    const { context } = createPlayoutContext(state);
    expect(
      hint.needsClearGain(context, {
        benchIndex: 0,
        energiesToDiscard: [fire, fire],
        kind: "retreat",
      })
    ).toBe(true);
    const unready = buildState({ active: talonflame, bench: [latias] });
    expect(
      hint.needsClearGain(createPlayoutContext(unready).context, {
        benchIndex: 0,
        energiesToDiscard: [],
        kind: "retreat",
      })
    ).toBe(true);
  });

  test("手札をトラッシュして山札を探すカードは、ほしいカードを加えられないときだけ、手放すものがある手に数える", () => {
    // ハイパーボール(050742)は手札を 2 枚トラッシュして、山札からポケモンを 1 枚加える
    const needsClearGainToPlay = (state: GameState) =>
      hint.needsClearGain(createPlayoutContext(state).context, {
        card: ultraBall,
        kind: "playTrainer",
      });
    const complete = buildState({
      active: megaKangaskhan,
      bench: [talonflame, oricorio, latias, megaCharizardX, megaCharizardY],
      deck: [meowth, fire, fire],
      hand: [ultraBall, meowth, meowth],
    });
    expect(needsClearGainToPlay(complete)).toBe(true);
    const missing = buildState({
      active: megaKangaskhan,
      bench: [charmander],
      deck: [megaCharizardX, fire, fire],
      hand: [ultraBall, meowth, meowth],
    });
    expect(needsClearGainToPlay(missing)).toBe(false);
  });

  test("足りないポケモンを出すためのベンチの空きを、ほかのポケモンで埋める手は、手放すものがある手に数える", () => {
    // ベンチは 5 匹まで(docs/pokemon-tcg/basic-rules.md「場」)。空きは 2 つで、ヒトカゲ(048351)を 2 匹出すのに要る
    const state = buildState({
      active: megaKangaskhan,
      bench: [talonflame, latias, oricorio],
    });
    const { context } = createPlayoutContext(state);
    expect(
      hint.needsClearGain(context, { card: meowth, kind: "placeOnBench" })
    ).toBe(true);
    // 手札からベンチに出る特性(ファイアローex 050400 のエキサイトダイブ)で出す手も同じ
    expect(
      hint.needsClearGain(context, {
        abilityName: "エキサイトダイブ",
        card: talonflame,
        kind: "useAbilityFromHand",
      })
    ).toBe(true);
    // 足りないポケモンそのものを出す手は、数えない
    expect(
      hint.needsClearGain(context, { card: charmander, kind: "placeOnBench" })
    ).toBe(false);
    // 足りないポケモンを出しても空きが余るなら、数えない
    const spare = buildState({
      active: megaKangaskhan,
      bench: [oricorio, latias, megaCharizardX, megaCharizardY],
    });
    expect(
      hint.needsClearGain(createPlayoutContext(spare).context, {
        card: meowth,
        kind: "placeOnBench",
      })
    ).toBe(false);
  });

  test("手札から場に出せる足りないカードが残っている間は、手札を山札に戻すカードを、比べる行動から除く", () => {
    // リーリエの決心(050468)は手札をすべて山札に戻してから引く。先にヒトカゲを出しても、引く枚数は変わらない
    const guide = createGuide();
    const usesLillie = (state: GameState) => {
      const { context } = createPlayoutContext(state);
      return deferHandShuffleUntilPiecesPlayed(
        guide,
        context,
        listAvailableActions(context)
      ).some(
        (action) => action.kind === "playTrainer" && action.card === lillie
      );
    };
    const deck = [fire, fire, fire, fire, fire, fire, fire, fire];
    const holdingBasic = buildState({
      active: latias,
      deck,
      hand: [lillie, charmander],
    });
    expect(usesLillie(holdingBasic)).toBe(false);
    // 場に出せる足りないカードが無くなれば、使える
    const played = buildState({
      active: latias,
      bench: [charmander],
      deck,
      hand: [lillie, meowth],
    });
    expect(usesLillie(played)).toBe(true);
  });

  test("進化の道が手札にそろった攻撃役のエネルギーを、ほかのカードより先に山札から加える", () => {
    // メガリザードンXex(048353)のインフェルノX は炎 2 個。ヒトカゲ(048351)が場にいて、メガリザードンXex とふしぎなアメ
    // (050423)が手札にあれば、次の番に場に出る。エネルギーが手札に無いと、出してもワザを使えない
    const chooseFromDeck = (state: GameState, candidates: Card[]) =>
      namesOf(
        hint.choices.chooseCards(state, {
          candidates,
          fromDeck: true,
          maxCount: 2,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      );
    const assembled = buildState({
      active: megaKangaskhan,
      bench: [talonflame, oricorio, latias, charmander, charmander],
      hand: [megaCharizardX, megaCharizardY, rareCandy],
    });
    benchAt(assembled, 0).energies.push(fire, fire);
    expect(chooseFromDeck(assembled, [meowth, charmeleon, fire, fire])).toEqual(
      ["基本炎エネルギー", "基本炎エネルギー"]
    );
    // 攻撃役のカードが手札に無ければ、先に攻撃役のカードを加え、残りでエネルギーを加える
    const unassembled = buildState({
      active: megaKangaskhan,
      bench: [talonflame, oricorio, latias, charmander, charmander],
    });
    benchAt(unassembled, 0).energies.push(fire, fire);
    expect(
      chooseFromDeck(unassembled, [meowth, megaCharizardX, fire, fire])
    ).toEqual(["メガリザードンXex", "基本炎エネルギー"]);
  });

  test("ワザの効果で山札から加えるときも、場の攻撃役のワザに足りないエネルギーを、払えるタイプのものから先に加える", () => {
    // かぎづめハント(050400)は、ワザを使った後に山札から好きなカードを 2 枚まで加える。この番にワザを使った後でも、
    // ベンチのメガリザードンXex(048353)が次の番に使うインフェルノX(炎 2 個)に足りないエネルギーを数える。
    // イグニッションエネルギー(049452)は無色としてしか働かないので、炎 2 個には払えない
    const state = buildState({
      active: talonflame,
      bench: [oricorio, latias, megaCharizardX],
    });
    activeOf(state).energies.push(fire, ignition);
    state.attacks.set(state.turn, "かぎづめハント");
    expect(
      namesOf(
        hint.choices.chooseCards(state, {
          candidates: [charmander, megaCharizardY, ignition, fire, fire],
          fromDeck: true,
          maxCount: 2,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      )
    ).toEqual(["基本炎エネルギー", "基本炎エネルギー"]);
  });

  test("トラッシュした枚数でダメージが決まるワザのために、サイドをいちばん多く取れる枚数まで、ベンチにもエネルギーをつける", () => {
    // インフェルノX は、自分の場のポケモンについている炎エネルギーを好きなだけトラッシュし、1 枚につき 90 ダメージ
    // (048353)。相手の場のダメージ 100 ごとにサイドを 1 枚取り、1 回の番に 3 枚まで(battle-style-solo-play-rules.ts)
    // なので、4 枚で 360 ダメージにすると 3 枚取れる。エキサイトターボ(048358)はベンチの炎ポケモンにつけられる
    // 攻撃役にはワザに足りた後もつけるので、ほかの攻撃役がいない場で確かめる(メガリザードンYex はサイドにある)
    const short = buildState({
      active: megaCharizardX,
      bench: [oricorio, latias, megaKangaskhan, talonflame],
      hand: [fire, fire, fire],
    });
    activeOf(short).energies.push(fire, fire);
    short.hasAttachedEnergy = true;
    short.prizes[0] = megaCharizardY;
    short.noteWholeDeckSeen();
    const shortContext = createPlayoutContext(short).context;
    for (let count = 0; count < 10; count += 1) {
      const action = hint.chooseTurnAction(shortContext);
      if (action === undefined) {
        break;
      }
      performAction(shortContext, action);
    }
    // 2 枚をオドリドリex につけて 4 枚にし、残りの 1 枚は手札に持つ
    expect(activeOf(short).energies).toHaveLength(2);
    expect(benchAt(short, 0).energies).toHaveLength(2);
    expect(namesOf(short.hand)).toEqual(["基本炎エネルギー"]);
  });

  test("トラッシュした枚数でダメージが決まるワザのために、手札からつける 1 回も、ベンチポケモンに使う", () => {
    // 手札からエネルギーをつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)。攻撃役のワザに足りていても、
    // 場のエネルギーが 4 枚に足りなければ、ベンチポケモンにつける。相手の攻撃を受けるバトルポケモンにはつけない
    const state = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX, talonflame, latias],
      hand: [fire],
    });
    benchAt(state, 0).energies.push(fire, fire);
    state.prizes[0] = megaCharizardY;
    state.noteWholeDeckSeen();
    const { context } = createPlayoutContext(state);
    const action = chooseEnergyAttachmentTowardIdealBoard(
      createGuide(),
      context
    );
    expect(action).toMatchObject({ kind: "attachEnergy" });
    if (action !== undefined) {
      performAction(context, action);
    }
    expect(activeOf(state).energies).toHaveLength(0);
    expect(
      state.bench.reduce((total, { energies }) => total + energies.length, 0)
    ).toBe(3);
  });

  test("この番にワザを使えず、次の相手の攻撃できぜつするバトルポケモンには、手札のエネルギーをつけない", () => {
    // インフェルノX は炎エネルギー 2 個(048353)。1 個つけてもこの番には使えず、HP 360 でダメージ 200 のバトルポケモンは
    // 次の相手の攻撃(4 回目以降は 300 ダメージ。battle-style-solo-play-rules.ts)できぜつして、つけたエネルギーも
    // トラッシュされる。ベンチのメガリザードンYex(049482)につければ、次の番のワザに使える
    const guide = createGuide();
    const state = buildState({
      active: megaCharizardX,
      bench: [megaCharizardY, oricorio, latias],
      hand: [fire],
    });
    activeOf(state).damage = 200;
    state.opponentTurnCount = 3;
    const { context } = createPlayoutContext(state);
    const doomed = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    expect([doomed?.card.name, doomed?.targetIndex]).toEqual([
      "基本炎エネルギー",
      1,
    ]);
    // つけるとこの番にワザを使えるなら、きぜつするバトルポケモンにもつける
    activeOf(state).energies.push(fire);
    const ready = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    expect([ready?.card.name, ready?.targetIndex]).toEqual([
      "基本炎エネルギー",
      0,
    ]);
    // 次の相手の攻撃で残るバトルポケモンには、足りない個数がいちばん少なくなるのでつける
    activeOf(state).energies.pop();
    activeOf(state).damage = 0;
    const surviving = chooseEnergyAttachmentTowardIdealBoard(guide, context);
    expect(surviving?.targetIndex).toBe(0);
  });

  test("ほしいカードを山札から加えられるグッズは、理想の盤面に足りないカードをトラッシュせずに済むなら勧める", () => {
    // ハイパーボール(050742)は手札を 2 枚トラッシュして、山札からポケモンを 1 枚加える。場にヒトカゲ(048351)が
    // いなければ、攻撃役を作れない
    const hintedActionWith = (hand: Card[]) => {
      const state = buildState({
        active: latias,
        bench: [oricorio, talonflame],
        deck: [charmander, fire, fire],
        hand,
      });
      state.hasAttachedEnergy = true;
      return hint.chooseTurnAction(createPlayoutContext(state).context);
    };
    expect(hintedActionWith([ultraBall, meowth, meowth])).toEqual({
      card: ultraBall,
      kind: "playTrainer",
    });
    // トラッシュする 2 枚が、どちらも理想の盤面に足りないカードなら、勧めない
    expect(
      hintedActionWith([ultraBall, megaCharizardX, megaCharizardY])
    ).toBeUndefined();
  });

  test("ワザを使える攻撃役が 2 匹いれば、次の相手の番までを進めて比べ、負けない攻撃役でワザを使う", () => {
    // 相手のサイドの残りが 1 枚で、次の相手の攻撃は 300 ダメージ(battle-style-solo-play-rules.ts)。ファイアローex
    // (HP 280、050400)はバトル場に出るときぜつして負け、メガリザードンXex(HP 360、048353)は残る。イグニッション
    // エネルギー(049452)をつければファイアローex もかぎづめハントを使えるが、使わないのでつけない
    const losing = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX, talonflame, latias],
      deck: [meowth, meowth, meowth, meowth],
      hand: [ignition],
    });
    benchAt(losing, 0).energies.push(fire, fire);
    losing.opponentTurnCount = 4;
    losing.opponentRemainingPrizeCount = 1;
    const losingPlayout = createPlayoutContext(losing);
    losingPlayout.playout.playTurn(losingPlayout.context);
    expect(activeOf(losing).name).toBe("メガリザードンXex");
    expect(namesOf(losing.hand)).toContain("イグニッションエネルギー");
    // どちらでワザを使っても、取るサイドも取られるサイドも同じなら、番の終わりにトラッシュされるエネルギーで
    // ワザを使い、メガリザードンXex のエネルギーを残す(次の相手の攻撃は 100 ダメージで、どちらも残る)
    const even = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX, talonflame, latias],
      deck: [meowth, meowth, meowth, meowth],
      hand: [ignition],
    });
    benchAt(even, 0).energies.push(fire, fire);
    even.opponentTurnCount = 1;
    const evenPlayout = createPlayoutContext(even);
    evenPlayout.playout.playTurn(evenPlayout.context);
    expect(activeOf(even).name).toBe("ファイアローex");
    expect(namesOf(activeOf(even).energies)).toEqual([
      "イグニッションエネルギー",
    ]);
  });

  test("攻撃役のカードは、足りないカードでなくても、手札のエネルギーをつける前に場に出す", () => {
    // メガリザードンXex(048353)が場にいると、ファイアローex(050400)は足りないカードではない。手札からエネルギーを
    // つけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)で、基本炎エネルギーを先にメガリザードンXex に
    // つけると、後から出したファイアローex にイグニッションエネルギー(049452)をつけられず、この番にワザを使えない
    const state = buildState({
      active: megaKangaskhan,
      bench: [megaCharizardX, latias],
      deck: [meowth, meowth, meowth, meowth],
      hand: [talonflame, ignition, fire],
    });
    state.opponentTurnCount = 1;
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(activeOf(state).name).toBe("ファイアローex");
    expect(namesOf(activeOf(state).energies)).toEqual([
      "イグニッションエネルギー",
    ]);
  });

  test("次の番の終わりまでに場につけられる枚数を超えるエネルギーは、足りないカードより先には加えない", () => {
    // 手札のエネルギーをつける特性(エキサイトターボ、048358)のポケモンが場にいなければ、手札からつけられるのは番に
    // 1 回(docs/pokemon-tcg/basic-rules.md 72 行)。この番はもうつけたので、次の番につけられるのは 1 枚で、手札の
    // 1 枚で足りる。エネルギーより先に、オドリドリex を加える
    const gainedWith = (hand: Card[]) => {
      const state = buildState({
        active: talonflame,
        bench: [latias, megaCharizardX],
        hand,
      });
      state.hasAttachedEnergy = true;
      state.attacks.set(state.turn, "かぎづめハント");
      return namesOf(
        hint.choices.chooseCards(state, {
          candidates: [fire, fire, oricorio],
          fromDeck: true,
          maxCount: 2,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      );
    };
    expect(gainedWith([fire])).toEqual(["オドリドリex", "基本炎エネルギー"]);
    // 手札にエネルギーが無ければ、次の番につける 1 枚を先に加える
    expect(gainedWith([])).toEqual(["基本炎エネルギー", "オドリドリex"]);
  });

  test("手札をトラッシュするコストでは、山札からほしいカードを加えられるカードを、ほかのトレーナーズより残す", () => {
    // ヒカリ(050428)は山札からポケモンを加えるサポート。ポケモン回収サイクロン(049380)と夜のタンカ(048681)は、
    // 山札からは加えない。ハイパーボール(050742)は手札を 2 枚トラッシュする
    const hikari = buildRecordedCard("050428");
    const cyclone = buildRecordedCard("049380");
    const nightStretcher = buildRecordedCard("048681");
    const state = buildState({
      active: megaKangaskhan,
      deck: [charmander, oricorio, latias],
      hand: [hikari, ultraBall, cyclone, nightStretcher],
    });
    const { context } = createPlayoutContext(state);
    performAction(context, { card: ultraBall, kind: "playTrainer" });
    expect(namesOf(state.discard).sort()).toEqual(
      ["ハイパーボール", "ポケモン回収サイクロン", "夜のタンカ"].sort()
    );
  });
});

describe("2026-12-03 に、試し回しの手順だけで回した対戦の負けを読んで足した決まり", () => {
  const ultraBall = buildRecordedCard("050742");
  const cyclone = buildRecordedCard("049380");
  const cyano = buildRecordedCard("046442");
  const fireBreather = buildRecordedCard("048418");
  const lillie = buildRecordedCard("050468");
  const hint = createIdealBoardHint(createGuide());
  // 残りの行動は乱数で選ぶので、手順の種を変えて確かめる
  const SEEDS = [1, 2, 3, 4, 5, 6, 7, 8];
  const playTurnWith = (state: GameState, seed: number) => {
    const playout = createIdealBoardPlayout(createGuide(), seed);
    playout.playTurn({ choices: playout, state });
  };
  const benchNamesOf = (state: GameState) =>
    state.bench.map(({ name }) => name);

  test("たねポケモンを 2 進化ポケモンに進化させるカードが手札にあれば、山札を探す手が残っている間は、1 進化ポケモンに進化させない", () => {
    // ふしぎなアメ(050423)は、ヒトカゲ(048351)を手札のメガリザードンXex(048353)に進化させる。リザード(049481)に
    // 進化させた番は、もう進化できない(docs/pokemon-tcg/basic-rules.md 77 行)。ハイパーボール(050742)で
    // メガリザードンXex を加える前にリザードへ進化させると、この番にメガリザードンXex を場に出せない
    const guide = createGuide();
    const build = (hand: Card[]) =>
      buildState({
        active: latias,
        bench: [charmander],
        deck: [megaCharizardX, fire, fire, fire],
        hand,
      });
    const searching = [rareCandy, charmeleon, ultraBall, cyclone, cyclone];
    const one = build(searching);
    expect(guide.givesUpDirectEvolution(one, charmeleon, benchAt(one, 0))).toBe(
      true
    );
    // この番に進化できるヒトカゲが 2 匹いれば、1 匹を進化させても、もう 1 匹にふしぎなアメを使える
    const two = build(searching);
    two.bench.push(new PokemonInPlay(charmander, 0));
    expect(guide.givesUpDirectEvolution(two, charmeleon, benchAt(two, 0))).toBe(
      false
    );
    // この番に場に出たヒトカゲは進化できないので、数えない
    const fresh = build(searching);
    fresh.bench.push(new PokemonInPlay(charmander, fresh.turn));
    expect(
      guide.givesUpDirectEvolution(fresh, charmeleon, benchAt(fresh, 0))
    ).toBe(true);
    // ふしぎなアメが手札に無ければ、進化させても失うものが無い
    const withoutCandy = build([charmeleon, ultraBall, cyclone, cyclone]);
    expect(
      guide.givesUpDirectEvolution(
        withoutCandy,
        charmeleon,
        benchAt(withoutCandy, 0)
      )
    ).toBe(false);
    expect(
      hint.needsClearGain(createPlayoutContext(one).context, {
        card: charmeleon,
        kind: "evolve",
        targetIndex: 1,
      })
    ).toBe(true);
    for (const seed of SEEDS) {
      const state = build(searching);
      playTurnWith(state, seed);
      expect(benchNamesOf(state)).toEqual(["メガリザードンXex"]);
    }
    // 山札を探す手も引く手も残っていなければ、その番に攻撃役のカードは手札に加わらないので、最後にリザードへ進化させる
    const nothingToSearch = build([rareCandy, charmeleon]);
    playTurnWith(nothingToSearch, 1);
    expect(benchNamesOf(nothingToSearch)).toEqual(["リザード"]);
    expect(namesOf(nothingToSearch.hand)).toEqual(["ふしぎなアメ"]);
  });

  test("場のポケモンが 1 匹だけで、手札にたねポケモンが無ければ、たねポケモンを加えられるサポートを先に使う", () => {
    // シアノ(046442)は山札からポケモンex を 3 枚まで、ひふきやろう(048418)は基本炎エネルギーを 7 枚まで加える。サポートは
    // 番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)で、バトルポケモンがきぜつすると場にポケモンがいなくなって
    // 負ける(同「きぜつと勝敗」)
    const build = (hand: Card[]) =>
      buildState({
        active: charmander,
        deck: [oricorio, latias, megaKangaskhan, ...new Array(7).fill(fire)],
        hand,
      });
    const searching = build([cyano, fireBreather, fire]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(searching).context)
    ).toEqual({ card: cyano, kind: "playTrainer" });
    playTurnWith(searching, 1);
    expect(searching.bench.length).toBeGreaterThan(0);
    expect(namesOf(searching.hand)).toContain("ひふきやろう");
    // 山札から引くサポート(リーリエの決心、050468)は、たねポケモンを引けるかもしれないので、引かないサポートより先に使う
    const drawing = build([lillie, fireBreather]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(drawing).context)
    ).toEqual({ card: lillie, kind: "playTrainer" });
    // たねポケモンを加えるサポートも引くサポートも無ければ、山札からほかのカードを加えるサポートを使う。山札が減るぶん、
    // 次の番の最初にたねポケモンを引く見込みが上がる(先攻・試行 167 で、ひふきやろうを使わずに番を終えた)
    const thinning = buildState({
      active: oricorio,
      deck: [charmander, latias, ...new Array(7).fill(fire)],
      hand: [fireBreather, fire, rareCandy],
    });
    expect(
      hint.chooseTurnAction(createPlayoutContext(thinning).context)
    ).toEqual({ card: fireBreather, kind: "playTrainer" });
    // ベンチにポケモンがいれば、足りないカードを多く加えられるサポートを使う(並べ方は変えない)
    const withBench = buildState({
      active: latias,
      bench: [oricorio, megaCharizardX],
      deck: new Array(7).fill(fire),
      hand: [lillie, fireBreather],
    });
    withBench.hasAttachedEnergy = true;
    expect(
      hint.chooseTurnAction(createPlayoutContext(withBench).context)
    ).toEqual({ card: fireBreather, kind: "playTrainer" });
  });

  test("これから出せる攻撃役のためのベンチの空きを、攻撃役でないポケモンで埋めない", () => {
    // ベンチは 5 匹まで(docs/pokemon-tcg/basic-rules.md「場」)。ファイアローex(050400)は、手札に来れば特性で
    // ベンチに出て、ワザを使える。最後の空きをニャースex(049694)で埋めると、出せなくなる
    const build = (deck: Card[]) =>
      buildState({
        active: megaKangaskhan,
        bench: [oricorio, latias, megaCharizardX, megaCharizardY],
        deck,
        hand: [meowth],
      });
    const placesMeowth = { card: meowth, kind: "placeOnBench" } as const;
    // メガガルーラex の特性で 2 枚引いても、ファイアローex は山札に残る
    const awaiting = [fire, fire, talonflame];
    expect(
      hint.needsClearGain(
        createPlayoutContext(build(awaiting)).context,
        placesMeowth
      )
    ).toBe(true);
    for (const seed of SEEDS) {
      const state = build(awaiting);
      playTurnWith(state, seed);
      expect(namesOf(state.hand)).toContain("ニャースex");
    }
    // 出せる攻撃役が残っていなければ、埋めても失うものが無い
    const none = [fire, fire, fire];
    expect(
      hint.needsClearGain(
        createPlayoutContext(build(none)).context,
        placesMeowth
      )
    ).toBe(false);
    const filled = build(none);
    playTurnWith(filled, 1);
    expect(benchNamesOf(filled)).toContain("ニャースex");
  });

  test("場のポケモンが 1 匹だけのときは、場のポケモンを手札に戻すカードを、比べる行動から除く", () => {
    // ポケモン回収サイクロン(049380)は、自分の場のポケモンを手札に戻す。場のポケモンが 1 匹だけのときに使うと、場に
    // ポケモンがいなくなって負ける(docs/pokemon-tcg/basic-rules.md 98 行)
    const guide = createGuide();
    const usesCyclone = (bench: Card[]) => {
      const state = buildState({ active: oricorio, bench, hand: [cyclone] });
      activeOf(state).damage = 100;
      const { context } = createPlayoutContext(state);
      return {
        compared: filterTurnActionsTowardIdealBoard(
          guide,
          context,
          listAvailableActions(context)
        ).some(
          (action) => action.kind === "playTrainer" && action.card === cyclone
        ),
        needsClearGain: hint.needsClearGain(context, {
          card: cyclone,
          kind: "playTrainer",
        }),
      };
    };
    expect(usesCyclone([])).toEqual({ compared: false, needsClearGain: true });
    // ベンチにポケモンがいれば、ダメカンがのったポケモンを手札に戻して出し直す手として比べる(確かに良いときだけ選ぶ)
    expect(usesCyclone([latias])).toEqual({
      compared: true,
      needsClearGain: true,
    });
  });

  test("手札に戻すポケモンは、次の相手の攻撃できぜつするバトルポケモン、ダメカンの多いポケモンの順に選び、ダメカンの無いポケモンは選ばない", () => {
    // 先攻・試行 133 の局面を 12 種で回したうちの 1 つ。ポケモン回収サイクロン(049380)で、エネルギーが 6 枚ついて
    // ワザを使える、ダメカンの無いバトル場のメガリザードンYex(049482)を手札に戻した。メガガルーラex(047847)は
    // HP 300、メガリザードンYex は HP 360。相手の 3 回目の攻撃は 200 ダメージ(battle-style-solo-play-rules.ts)
    const { choices } = createIdealBoardHint(createGuide());
    const returnedWith = (activeDamage: number, benchDamage: number) => {
      const state = buildState({
        active: megaCharizardY,
        bench: [megaKangaskhan, latias],
        turn: 3,
        wentFirst: true,
      });
      state.opponentTurnCount = 2;
      activeOf(state).damage = activeDamage;
      benchAt(state, 0).damage = benchDamage;
      return choices.choosePokemon(state, {
        candidates: state.listPokemonInPlay(),
        maxCount: 1,
        minCount: 1,
        purpose: "手札に戻すポケモン",
        role: "returnedToHand",
      })[0]?.name;
    };
    expect(returnedWith(0, 100)).toBe("メガガルーラex");
    // バトルポケモンが次の相手の攻撃で残るなら、ダメカンの多いポケモン
    expect(returnedWith(100, 200)).toBe("メガガルーラex");
    // バトルポケモンが次の相手の攻撃できぜつするなら、バトルポケモン
    expect(returnedWith(200, 250)).toBe("メガリザードンYex");
  });

  test("ベンチに出しても得るものが無いポケモンは、手札に持っておく", () => {
    // ベンチは 5 匹まで(docs/pokemon-tcg/basic-rules.md「場」)。2 匹目のメガガルーラex(047847)は、理想の盤面にも
    // 途中の盤面にも足りないポケモンではなく、ベンチに出したときに働く特性も無い。手札に持っておけば、後から出せる
    const build = (bench: Card[]) =>
      buildState({
        active: megaKangaskhan,
        bench,
        deck: [fire, fire, fire, fire],
        hand: [megaKangaskhan],
      });
    const placesSecond = {
      card: megaKangaskhan,
      kind: "placeOnBench",
    } as const;
    // ベンチに、失ってよいポケモン(ニャースex、049694)がいる
    const withSpare = [oricorio, latias, megaCharizardX, meowth];
    expect(
      hint.needsClearGain(
        createPlayoutContext(build(withSpare)).context,
        placesSecond
      )
    ).toBe(true);
    for (const seed of SEEDS) {
      const state = build(withSpare);
      playTurnWith(state, seed);
      expect(namesOf(state.hand)).toContain("メガガルーラex");
    }
    // ベンチに、理想の盤面に書かれたポケモンと攻撃役しかいなければ、バトルポケモンがきぜつした後にバトル場へ出すポケモンになる
    const onlyBoardPokemon = [oricorio, latias, megaCharizardX, megaCharizardY];
    expect(
      hint.needsClearGain(
        createPlayoutContext(build(onlyBoardPokemon)).context,
        placesSecond
      )
    ).toBe(false);
    const placed = build(onlyBoardPokemon);
    playTurnWith(placed, 1);
    expect(benchNamesOf(placed)).toContain("メガガルーラex");
  });

  test("攻撃役でないバトルポケモンを残すために、攻撃役へ進化するポケモンを、きぜつするのにバトル場に出さない", () => {
    // 相手の 3 回目の攻撃は 200 ダメージ(battle-style-solo-play-rules.ts)。ラティアスex(049524、HP 210)はダメージ
    // 100 できぜつしてサイドを 2 枚取られ、リザード(049481、HP 100)はバトル場に出すときぜつしてサイドを 1 枚取られる。
    // リザードを失うと、メガリザードンXex(048353)に進化させるポケモンがいなくなる
    const build = (bench: Card[]) => {
      const state = buildState({
        active: latias,
        bench,
        deck: [megaCharizardX, megaCharizardY, fire, fire],
      });
      activeOf(state).damage = 100;
      state.opponentTurnCount = 2;
      return state;
    };
    for (const seed of SEEDS) {
      const state = build([charmeleon]);
      playTurnWith(state, seed);
      expect(activeOf(state).name).toBe("ラティアスex");
    }
    // ポケモンいれかえ(050744)でも出さない。出した後ににげて戻すと、カードと、番に 1 回のにげる
    // (docs/pokemon-tcg/basic-rules.md 79 行)を失うだけになる
    const pokemonSwitch = buildRecordedCard("050744");
    for (const seed of SEEDS) {
      const state = build([charmeleon]);
      state.hand.push(pokemonSwitch);
      playTurnWith(state, seed);
      expect(activeOf(state).name).toBe("ラティアスex");
      expect(namesOf(state.hand)).toContain("ポケモンいれかえ");
    }
    // 進化の系統のポケモンが、これから作る攻撃役の数(2 匹)より多く場にいれば、余りをバトル場に出して、取られるサイドを減らす
    const spare = build([charmeleon, charmander, charmander]);
    playTurnWith(spare, 1);
    expect(activeOf(spare).name).toBe("ヒトカゲ");
    // バトル場に出してもきぜつしない攻撃役は、バトル場に出す。ファイアローex(050400、HP 280)はダメージ 200 で、相手の 5 回目の
    // 攻撃(300 ダメージ)できぜつする。メガリザードンYex(049482、HP 360)は残り、サイドを取られない
    const surviving = buildState({
      active: talonflame,
      bench: [megaCharizardY, latias],
      deck: [fire, fire],
    });
    activeOf(surviving).damage = 200;
    surviving.opponentTurnCount = 4;
    playTurnWith(surviving, 1);
    expect(activeOf(surviving).name).toBe("メガリザードンYex");
  });

  test("ワザを使う前にきぜつするバトルポケモンのワザのためには、ベンチにエネルギーをつけない", () => {
    // インフェルノX(048353)は、場の炎エネルギーをトラッシュした枚数でダメージが決まる。メガリザードンXex(HP 360)は
    // ダメージ 200 で、この番にワザを使えず、相手の 4 回目の攻撃(300 ダメージ)できぜつする。ベンチにつけた
    // エネルギーは、ほかの攻撃役がいなければ使い道が無い
    const guide = createGuide();
    const build = (damage: number) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [oricorio, latias],
        hand: [fire],
      });
      activeOf(state).damage = damage;
      state.opponentTurnCount = 3;
      return state;
    };
    expect(
      chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(build(200)).context
      )
    ).toBeUndefined();
    // 次の相手の攻撃で残るなら、バトルポケモンにつける
    expect(
      chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(build(0)).context
      )?.targetIndex
    ).toBe(0);
  });

  test("バトルポケモンがエネルギーをトラッシュせずにはにげられないときは、手札をトラッシュするコストで、入れ替えるカードを 1 枚残す", () => {
    // オドリドリex(048358)はにげるのにエネルギーが要る。ベンチの攻撃役をバトル場に出すのに、ポケモンいれかえ(050744)が
    // 要る。ハイパーボール(050742)は手札を 2 枚トラッシュする
    const pokemonSwitch = buildRecordedCard("050744");
    const discardedWith = (active: Card) => {
      const state = buildState({
        active,
        bench: [charmander],
        deck: [megaKangaskhan, oricorio, latias],
        hand: [ultraBall, pokemonSwitch, fire, fire, fire],
      });
      const { context } = createPlayoutContext(state);
      performAction(context, { card: ultraBall, kind: "playTrainer" });
      return namesOf(state.discard).sort();
    };
    expect(discardedWith(oricorio)).toEqual(
      ["ハイパーボール", "基本炎エネルギー", "基本炎エネルギー"].sort()
    );
    // ラティアスex(049524)がバトル場にいれば、エネルギーをトラッシュせずににげられる(特性「スカイライン」)ので、
    // 入れ替えるカードは、エネルギーより先に手放す
    expect(discardedWith(latias)).toEqual(
      ["ハイパーボール", "ポケモンいれかえ", "基本炎エネルギー"].sort()
    );
  });

  test("足りないカードを山札から加えられるサポートが手札にあれば、手札のエネルギーは、サポートを使った後につける", () => {
    // 手札からエネルギーをつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)。シアノ(046442)で加えた
    // ファイアローex(050400)は、メガガルーラex(047847)が場にいれば特性でベンチに出て、かぎづめハント(無無)を使う
    // 攻撃役になる。先にヒトカゲ(048351)へつけると、ファイアローex がワザを使える番が 1 回遅れる
    const build = () => {
      const state = buildState({
        active: latias,
        bench: [megaKangaskhan, charmander],
        deck: [talonflame, oricorio, fire, fire, fire],
        hand: [cyano, fire],
      });
      benchAt(state, 1).energies.push(fire);
      return state;
    };
    expect(
      hint.chooseTurnAction(createPlayoutContext(build()).context)
    ).toEqual({ card: cyano, kind: "playTrainer" });
    for (const seed of SEEDS) {
      const state = build();
      playTurnWith(state, seed);
      expect(
        state
          .findAllInPlay("ファイアローex")
          .map(({ energies }) => namesOf(energies))
      ).toEqual([["基本炎エネルギー"]]);
    }
  });

  test("取られるサイドが同じなら、盤面に書かれたポケモンではなく、盤面に要らないポケモンをバトル場に出して、次の相手の攻撃を受けさせる", () => {
    // 相手の 4 回目の攻撃は 300 ダメージ(battle-style-solo-play-rules.ts)。メガガルーラex(047847)はきぜつすると
    // サイドを 3 枚、ラティアスex(049524)、オドリドリex(048358)、ニャースex(049694)は 2 枚取られる。ラティアスex と
    // オドリドリex は理想の盤面に書かれたポケモンで、失うと出し直すことになる。ニャースex は盤面に書かれていない
    const build = (bench: Card[], hand: Card[]) => {
      const state = buildState({
        active: megaKangaskhan,
        bench,
        deck: [fire, fire, fire, fire],
        hand,
      });
      activeOf(state).damage = 200;
      state.opponentTurnCount = 3;
      return state;
    };
    for (const seed of SEEDS) {
      // 手札のニャースex をベンチに出してから、バトル場に出す
      const fromHand = build([latias, oricorio], [meowth]);
      playTurnWith(fromHand, seed);
      expect(activeOf(fromHand).name).toBe("ニャースex");
      expect(benchNamesOf(fromHand).sort()).toEqual(
        ["オドリドリex", "メガガルーラex", "ラティアスex"].sort()
      );
      // ベンチにいるニャースex を、ラティアスex より先に選ぶ
      const fromBench = build([latias, oricorio, meowth], []);
      playTurnWith(fromBench, seed);
      expect(activeOf(fromBench).name).toBe("ニャースex");
    }
  });

  test("エネルギーがついていない間だけ働く特性を持つベンチポケモンには、ほかの効果でにげるエネルギーが 0 のままでも、手札からエネルギーをつけない", () => {
    // ヒトカゲ(048351)の特性「みがる」は、エネルギーがついていなければ、にげるエネルギーが 0 になる。ラティアスex
    // (049524)の特性「スカイライン」が働いている間は、つけた後もにげるエネルギーは 0 だが、ラティアスex がきぜつすると
    // 要るようになる。エネルギーは、オドリドリex(048358)が場に出れば、後から攻撃役につけられる(開発責任者の
    // 2026-12-02 の指摘)。次の番に進化するときだけつける決まりは、別のテストで確かめる
    const guide = createGuide();
    const targetIndexWith = (active: Card, bench: Card[]) =>
      chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(buildState({ active, bench, hand: [fire] }))
          .context
      )?.targetIndex;
    expect(targetIndexWith(megaKangaskhan, [charmander])).toBeUndefined();
    expect(
      targetIndexWith(megaKangaskhan, [charmander, latias])
    ).toBeUndefined();
    expect(targetIndexWith(latias, [charmander])).toBeUndefined();
    expect(
      targetIndexWith(megaKangaskhan, [charmander, latias, oricorio])
    ).toBeUndefined();
  });

  test("エネルギーがついていない間だけ働く特性を失わせる手札からのエネルギーは、進化するまで残るときだけ、比べる行動に入れる", () => {
    // ヒトカゲ(048351、HP 80)の特性「みがる」。相手の 1 回目の攻撃は 0 ダメージ、2 回目は 100 ダメージ
    // (battle-style-solo-play-rules.ts)。場に出たばかりの番は進化できない(docs/pokemon-tcg/basic-rules.md 77 行)
    const guide = createGuide();
    const comparedTargets = (opponentTurnCount: number, hand: Card[]) => {
      const state = buildState({
        active: charmander,
        bench: [charmander, latias],
        hand: [fire, ...hand],
        turn: opponentTurnCount + 1,
        wentFirst: true,
      });
      state.opponentTurnCount = opponentTurnCount;
      const { context } = createPlayoutContext(state);
      return filterTurnActionsTowardIdealBoard(
        guide,
        context,
        listAvailableActions(context)
      ).flatMap((action) =>
        action.kind === "attachEnergy" ? [action.targetIndex] : []
      );
    };
    // ラティアスex(049524)には特性「みがる」が無いので、つける手を比べる
    expect(comparedTargets(0, [])).toEqual([2]);
    // 手札のリザード(049481)で次の番に進化するなら、比べる
    expect(comparedTargets(0, [charmeleon])).toEqual([0, 1, 2]);
    // バトル場のヒトカゲが次の相手の攻撃できぜつするなら、ベンチのヒトカゲもバトル場に出されうるので、比べない
    expect(comparedTargets(1, [charmeleon])).toEqual([2]);
  });

  test("手札に、足りないカードと、足りないカードを加えられるサポートがある間は、手札を山札に戻すサポートを、比べる行動から除く", () => {
    // サポートは番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)。トウコ(048694)でリザード(049481)を加えれば、
    // 手札のメガリザードンXex(048353)に進化させる道がそろう。リーリエの決心(050468)を先に使うと、メガリザードンXex も
    // トウコも山札に戻る。トウコを先に使えば、リーリエの決心は次の番に使える
    const guide = createGuide();
    const deck = [charmeleon, fire, fire, fire, fire, fire, fire, fire];
    const lillieAction = { card: lillie, kind: "playTrainer" } as const;
    const usesLillie = (state: GameState) => {
      const { context } = createPlayoutContext(state);
      return deferHandShuffleUntilPiecesPlayed(
        guide,
        context,
        listAvailableActions(context)
      ).some(
        (action) => action.kind === "playTrainer" && action.card === lillie
      );
    };
    const build = (hand: Card[], bench: Card[] = [charmander]) =>
      buildState({ active: meowth, bench, deck, hand });
    expect(usesLillie(build([lillie, megaCharizardX, hilda]))).toBe(false);
    // 探せるサポートが手札に無ければ、使える
    expect(usesLillie(build([lillie, megaCharizardX]))).toBe(true);
    // 足りないカードが手札に無ければ、比べる行動には残す。ただし、探せるサポートを手放すので、手放すものが無い手より
    // 確かに良いと分かるまで選ばない
    const withoutPiece = build([lillie, hilda, meowth]);
    expect(usesLillie(withoutPiece)).toBe(true);
    expect(
      hint.needsClearGain(
        createPlayoutContext(withoutPiece).context,
        lillieAction
      )
    ).toBe(true);
    // 場のポケモンが 1 匹だけで、手札にたねポケモンが無ければ、たねポケモンを引けるかもしれないリーリエの決心を
    // 先に使いたいので、除かない
    const alone = buildState({
      active: charmander,
      deck,
      hand: [lillie, megaCharizardX, hilda],
    });
    expect(usesLillie(alone)).toBe(true);
    expect(
      hint.needsClearGain(createPlayoutContext(alone).context, lillieAction)
    ).toBe(false);
  });
});

describe("2026-12-03 に、判断基準で測った対戦の負けを読んで足した決まり", () => {
  const switchCard = buildRecordedCard("050744");
  const guide = createGuide();
  const hint = createIdealBoardHint(guide);

  test("手がかりは、ほかの手が残っていなければ、きぜつで取られるサイドを減らす入れ替えを勧める", () => {
    // 先攻・試行 68。相手の 5 回目の攻撃は 300 ダメージ(battle-style-solo-play-rules.ts)で、場の 3 匹はどれもきぜつ
    // する。取られるサイドは、メガリザードンXex(048353)が 3 枚、オドリドリex(048358)とラティアスex(049524)が 2 枚。
    // メガリザードンXex はエネルギーが無く、にげられない(にげるエネルギー 2)ので、ポケモンいれかえ(050744)で下げる
    const build = (hand: Card[]) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [oricorio, latias],
        deck: [fire, fire, fire, fire],
        hand,
        turn: 5,
        wentFirst: true,
      });
      activeOf(state).damage = 300;
      benchAt(state, 0).damage = 100;
      benchAt(state, 1).damage = 200;
      state.opponentTurnCount = 4;
      return state;
    };
    expect(
      hint.chooseTurnAction(createPlayoutContext(build([switchCard])).context)
    ).toMatchObject({ card: switchCard, kind: "playTrainer" });
    // 入れ替えるカードが無ければ、勧める手が無い
    expect(
      hint.chooseTurnAction(createPlayoutContext(build([])).context)
    ).toBeUndefined();
  });

  test("次の番にベンチのまま進化するポケモンには、エネルギーがついていない間だけ働く特性を失っても、手札からエネルギーをつける", () => {
    // 先攻・試行 85。ヒトカゲ(048351、HP 80)の特性「みがる」は、進化すると無くなる。手札にリザード(049481)があり、
    // バトルポケモンが次の相手の攻撃で残れば、ベンチのヒトカゲは次の番にベンチのまま進化するので、つけずに待っても、
    // 特性でにげる番が無い。手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)
    const targetIndexWith = (hand: Card[], opponentTurnCount: number) => {
      const state = buildState({
        active: charmander,
        bench: [charmander],
        hand,
      });
      state.opponentTurnCount = opponentTurnCount;
      return chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(state).context
      )?.targetIndex;
    };
    // 相手の 1 回目の攻撃は 0 ダメージ(battle-style-solo-play-rules.ts)
    expect(targetIndexWith([fire, charmeleon], 0)).toBe(1);
    // リザードが手札に無ければ、つけない
    expect(targetIndexWith([fire], 0)).toBeUndefined();
    // 相手の 2 回目の攻撃(100 ダメージ)でバトルポケモンがきぜつすると、ベンチのヒトカゲはバトル場に出されるので、つけない
    expect(targetIndexWith([fire, charmeleon], 1)).toBeUndefined();
    // ふしぎなアメ(050423)と、ヒトカゲから進化する 2 進化ポケモン(メガリザードンYex、049482)が手札にあるときも同じ
    expect(targetIndexWith([fire, rareCandy, megaCharizardY], 0)).toBe(1);
  });

  test("次の番に進化するバトルポケモンには、次の相手の攻撃で残るなら、手札からエネルギーをつける", () => {
    // 先攻・試行 210。場はヒトカゲ(048351)1 匹で、手札にふしぎなアメ(050423)とメガリザードンYex(049482)がある。
    // 相手の 1 回目の攻撃は 0 ダメージで、次の番に進化する。1 回目の番につけておけば、プロージョンY(炎炎無)を 1 回の
    // 番ぶん早く使える
    const targetIndexWith = (hand: Card[], opponentTurnCount: number) => {
      const state = buildState({ active: charmander, hand });
      state.opponentTurnCount = opponentTurnCount;
      return chooseEnergyAttachmentTowardIdealBoard(
        guide,
        createPlayoutContext(state).context
      )?.targetIndex;
    };
    expect(targetIndexWith([fire, rareCandy, megaCharizardY], 0)).toBe(0);
    // 進化させるカードが手札に無ければ、つけない(特性「みがる」を残す)
    expect(targetIndexWith([fire, megaCharizardY], 0)).toBeUndefined();
    // 次の相手の攻撃(100 ダメージ)できぜつするなら、つけない
    expect(
      targetIndexWith([fire, rareCandy, megaCharizardY], 1)
    ).toBeUndefined();
  });

  test("次の相手の攻撃で失うバトルポケモンは、足りないポケモンの進化元に数えない", () => {
    // 先攻・試行 188。相手の 2 回目の攻撃は 100 ダメージで、ヒトカゲ(048351、HP 80)はきぜつする。場がヒトカゲ 2 匹
    // だけなら、どちらをバトル場に置いても 1 匹を失うので、攻撃役 2 匹の進化元には、ヒトカゲがもう 1 匹要る
    const countCharmanderPieces = (
      bench: Card[],
      opponentTurnCount: number
    ) => {
      const state = buildState({ active: charmander, bench });
      state.opponentTurnCount = opponentTurnCount;
      return guide.listPiecesToPlay(state).filter((name) => name === "ヒトカゲ")
        .length;
    };
    expect(countCharmanderPieces([charmander], 0)).toBe(0);
    expect(countCharmanderPieces([charmander], 1)).toBe(1);
    // 攻撃役の進化の系統でないポケモン(ラティアスex、049524)がベンチにいれば、代わりに攻撃を受けさせられる
    expect(countCharmanderPieces([charmander, latias], 1)).toBe(0);
  });

  test("バトルポケモンを、攻撃役でないポケモンに進化させても次の相手の攻撃できぜつする進化は、手放すものがある手に数える", () => {
    // 先攻・試行 188。リザード(049481)は HP 100 で、相手の 2 回目の攻撃(100 ダメージ)できぜつする。進化させると、
    // リザードを 1 枚失うだけになる
    const needsClearGainToEvolve = (
      targetIndex: number,
      opponentTurnCount: number
    ) => {
      const state = buildState({
        active: charmander,
        bench: [charmander],
        hand: [charmeleon],
      });
      state.opponentTurnCount = opponentTurnCount;
      return hint.needsClearGain(createPlayoutContext(state).context, {
        card: charmeleon,
        kind: "evolve",
        targetIndex,
      });
    };
    expect(needsClearGainToEvolve(0, 1)).toBe(true);
    expect(needsClearGainToEvolve(1, 1)).toBe(false);
    expect(needsClearGainToEvolve(0, 0)).toBe(false);
  });

  test("同じポケモンどうしの入れ替えは勧めない", () => {
    // 先攻・試行 188。攻撃役 2 匹の進化元は、リザード(049481)とヒトカゲ(048351)1 匹で足りる。残るヒトカゲ 1 匹は、
    // バトル場のヒトカゲでもベンチのヒトカゲでも同じで、入れ替えても、次の相手の攻撃(100 ダメージ)できぜつする
    // ポケモンは変わらない
    const state = buildState({
      active: charmander,
      bench: [charmeleon, charmander],
    });
    state.opponentTurnCount = 1;
    expect(
      hint.chooseTurnAction(createPlayoutContext(state).context)
    ).toBeUndefined();
  });
  test("この番に使える、足りないカードを探せるサポートは、手札をトラッシュするカードより先に使い、そのコストで手放さない", () => {
    // 先攻・試行 23。ヒカリ(050428)は山札からたねポケモン、1 進化ポケモン、2 進化ポケモンを 1 枚ずつ加えるサポートで、
    // サポートは番に 1 枚使える(docs/pokemon-tcg/basic-rules.md 75 行)。ハイパーボール(050742)は手札を 2 枚
    // トラッシュする。先にヒカリを使えば、加えたカードを見てから、トラッシュするカードと探すカードを決められる
    const hikari = buildRecordedCard("050428");
    const ultraBall = buildRecordedCard("050742");
    const build = () =>
      buildState({
        active: talonflame,
        bench: [oricorio],
        deck: [charmander, charmeleon, megaCharizardY, latias],
        hand: [hikari, ultraBall, fire, fire, ignition],
        turn: 3,
        wentFirst: true,
      });
    const state = build();
    const { context } = createPlayoutContext(state);
    const playUltraBall = { card: ultraBall, kind: "playTrainer" } as const;
    expect(hint.needsClearGain(context, playUltraBall)).toBe(true);
    expect(hint.chooseTurnAction(context)).toMatchObject({
      card: hikari,
      kind: "playTrainer",
    });
    // 先にハイパーボールを使うことになっても、ヒカリはトラッシュしない
    performAction(context, playUltraBall);
    expect(namesOf(state.discard)).not.toContain("ヒカリ");
    // サポートをもう使った番は、ハイパーボールを先に使っても手放すものが無い
    const later = build();
    later.hasUsedSupporter = true;
    expect(
      hint.needsClearGain(createPlayoutContext(later).context, playUltraBall)
    ).toBe(false);
  });

  test("この番に手札からつけるエネルギーは、手札をトラッシュするカードのコストで手放さない", () => {
    // 先攻・試行 168 の 3 回目の番。メガリザードンXex(048353)のインフェルノX は炎炎で使える。炎エネルギーが 1 枚ついた
    // メガリザードンXex に、手札の 1 枚をつければ、次の番にワザを使える。ハイパーボール(050742)は、手札を 2 枚
    // トラッシュして山札からポケモンを加える。手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)
    const ultraBall = buildRecordedCard("050742");
    const build = (hand: Card[]) => {
      const state = buildState({
        active: meowth,
        bench: [megaCharizardX, charmander],
        deck: [oricorio, latias],
        hand,
        turn: 3,
        wentFirst: true,
      });
      state.opponentTurnCount = 2;
      state.hasUsedSupporter = true;
      benchAt(state, 0).energies.push(fire);
      return state;
    };
    const needsClearGainToPlayBall = (state: GameState) =>
      hint.needsClearGain(createPlayoutContext(state).context, {
        card: ultraBall,
        kind: "playTrainer",
      });
    const last = build([talonflame, fire, ultraBall]);
    expect(needsClearGainToPlayBall(last)).toBe(true);
    expect(
      hint.chooseTurnAction(createPlayoutContext(last).context)
    ).toMatchObject({ kind: "attachEnergy", targetIndex: 1 });
    // 手札に 2 枚あれば、1 枚はトラッシュしてよい
    const spare = build([talonflame, fire, fire, ultraBall]);
    expect(needsClearGainToPlayBall(spare)).toBe(false);
  });

  test("特性でつけられるエネルギーは特性でつけ、手札からつける 1 回を残す", () => {
    // 先攻・試行 23。オドリドリex(048358)のエキサイトターボは、炎のメガシンカex が場にいれば、手札の基本炎エネルギーを
    // ベンチの炎ポケモンにつける。手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)
    const build = (bench: Card[]) =>
      buildState({
        active: latias,
        bench,
        hand: [fire],
        turn: 3,
        wentFirst: true,
      });
    expect(
      hint.chooseTurnAction(
        createPlayoutContext(build([oricorio, megaCharizardY])).context
      )
    ).toMatchObject({ kind: "useAbility" });
    // 特性が無ければ、手札からつける
    expect(
      hint.chooseTurnAction(
        createPlayoutContext(build([megaCharizardY])).context
      )
    ).toMatchObject({ card: fire, kind: "attachEnergy" });
  });

  test("にげるためのエネルギーが足りないバトルポケモンは、きぜつで取られるサイドが減るなら、手札のエネルギーをつけてにげる", () => {
    // 先攻・試行 23。相手の 6 回目の攻撃は 300 ダメージ(battle-style-solo-play-rules.ts)。メガリザードンXex(048353、
    // HP 360、にげるエネルギー 2)はダメージ 300 を受けていて、きぜつするとサイドを 3 枚取られる。イグニッション
    // エネルギー(049452)は、2 進化ポケモンについていれば無色 3 個ぶんで、つければにげられる。ダメージの無いメガ
    // リザードンYex(049482、HP 360)は、次の相手の攻撃を受けても残る
    const build = (activeDamage: number, benchDamage: number) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [megaCharizardY],
        hand: [ignition],
        turn: 6,
        wentFirst: true,
      });
      activeOf(state).damage = activeDamage;
      benchAt(state, 0).damage = benchDamage;
      state.opponentTurnCount = 5;
      return state;
    };
    const state = build(300, 0);
    const { context } = createPlayoutContext(state);
    const attachment = hint.chooseTurnAction(context);
    expect(attachment).toMatchObject({
      card: ignition,
      kind: "attachEnergy",
      targetIndex: 0,
    });
    if (attachment !== undefined) {
      performAction(context, attachment);
    }
    expect(hint.chooseTurnAction(context)).toMatchObject({ kind: "retreat" });
    // バトル場に出すポケモンもきぜつしてサイドを 3 枚取られるなら、エネルギーを使わない
    expect(
      hint.chooseTurnAction(createPlayoutContext(build(300, 300)).context)
    ).toBeUndefined();
    // バトルポケモンが次の相手の攻撃で残るなら、にげない
    expect(
      hint.chooseTurnAction(createPlayoutContext(build(0, 0)).context)
    ).toBeUndefined();
  });
  test("たねポケモンと進化先を順に選ぶ効果では、進化させる道が無い攻撃役の系統のたねポケモンを、進化先と組にして先に加える", () => {
    // 先攻・試行 58 の 2 回目の番。場はメガリザードンXex(048353。HP 360)1 匹。ヒカリ(050428)は、山札からたねポケモン、
    // 1 進化、2 進化を順に 1 枚ずつ加える。ヒトカゲ(048351)を加えなければ、後の選択で加えるリザード(049481)と
    // メガリザードンYex(049482)は、進化元がいないので手札に残ったままになる
    const laterCandidates = [charmeleon, megaCharizardY];
    const build = (
      active: Card,
      rest: { bench?: Card[]; hand?: Card[] } = {}
    ) => {
      const state = buildState({ active, ...rest, turn: 2, wentFirst: true });
      state.opponentTurnCount = 1;
      return state;
    };
    const gainedFrom = (state: GameState, later?: Card[]) =>
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: [oricorio, latias, charmander],
          ...(later === undefined ? {} : { candidatesOfLaterChoices: later }),
          fromDeck: true,
          maxCount: 1,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      );
    expect(gainedFrom(build(megaCharizardX), laterCandidates)).toEqual([
      "ヒトカゲ",
    ]);
    // ベンチに、攻撃役の進化の系統でないポケモンがいても同じ
    expect(
      gainedFrom(
        build(megaCharizardX, { bench: [megaKangaskhan] }),
        laterCandidates
      )
    ).toEqual(["ヒトカゲ"]);
    // 後の選択で進化先を加えられなければ、理想の盤面に書かれた順に加える
    expect(gainedFrom(build(megaCharizardX))).toEqual(["オドリドリex"]);
    // 進化の途中のリザードが場にいれば、進化先は手札に残らない
    expect(
      gainedFrom(
        build(megaCharizardX, { bench: [charmeleon] }),
        laterCandidates
      )
    ).toEqual(["オドリドリex"]);
    // 手札のハイパーボール(050742)で、ヒトカゲを山札から加えられる
    expect(
      gainedFrom(
        build(megaCharizardX, { hand: [buildRecordedCard("050742")] }),
        laterCandidates
      )
    ).toEqual(["オドリドリex"]);
    // ダメカンが 10 個のったメガリザードンXex(残りの HP 260)は、相手の 2 回目と 3 回目の番の攻撃(100 と 200)を
    // 受けきれない。ヒトカゲがメガリザードンYex に進化し終える前に、進化の途中でバトル場に出てきぜつする
    const damaged = build(megaCharizardX);
    activeOf(damaged).damage = 100;
    expect(gainedFrom(damaged, laterCandidates)).toEqual(["オドリドリex"]);
    // 2026-12-03 に足した。試し回しの手順だけで回した先攻・種 26 の 2 回目の番。バトル場のニャースex(049694。HP 170)は
    // 相手の 3 回目の番の攻撃できぜつするが、ベンチのメガガルーラex(047847。HP 300)をバトル場に出して続きを受けられる
    // (docs/pokemon-tcg/basic-rules.md 92 行)。ヒトカゲは、進化し終えるまでバトル場に出ない
    expect(
      gainedFrom(build(meowth, { bench: [megaKangaskhan] }), laterCandidates)
    ).toEqual(["ヒトカゲ"]);
    // ベンチにポケモンがいなければ、ニャースex がきぜつした後にヒトカゲがバトル場に出るので、ヒトカゲを先には加えない
    expect(gainedFrom(build(meowth), laterCandidates)).toEqual([
      "ラティアスex",
    ]);
  });

  test("手札から 1 枚つければワザを使える攻撃役がいれば、その 1 枚を、特性でほかのポケモンにつけて使い切らない", () => {
    // 先攻・試行 58。メガリザードンXex(048353)のインフェルノX は炎炎。バトル場にいて炎エネルギーが 1 枚ついて
    // いれば、次の番に手札から 1 枚つけて(docs/pokemon-tcg/basic-rules.md 72 行)使える。オドリドリex(048358)の
    // エキサイトターボはベンチの炎ポケモンにしかつけられない
    const build = (hand: Card[], activeEnergies: Card[]) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [oricorio],
        hand,
        turn: 2,
        wentFirst: true,
      });
      activeOf(state).energies.push(...activeEnergies);
      state.hasAttachedEnergy = true;
      state.opponentTurnCount = 1;
      return state;
    };
    const turbo = {
      abilityName: "エキサイトターボ",
      kind: "useAbility",
    } as const;
    const findTurbo = (state: GameState) =>
      listAvailableActions(
        createPlayoutContext(state).context,
        "skipRetreat"
      ).find((action) => action.kind === "useAbility");
    const needsClearGainToUseTurbo = (state: GameState) => {
      const action = findTurbo(state);
      if (action === undefined) {
        throw new Error("エキサイトターボを使えない");
      }
      return hint.needsClearGain(createPlayoutContext(state).context, action);
    };
    const last = build([fire], [fire]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(last).context)
    ).toBeUndefined();
    expect(needsClearGainToUseTurbo(last)).toBe(true);
    // 手札に 2 枚あれば、1 枚は特性でつける
    const spare = build([fire, fire], [fire]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(spare).context)
    ).toMatchObject(turbo);
    expect(needsClearGainToUseTurbo(spare)).toBe(false);
    // ワザのエネルギーが足りていれば、ダメージを増やす分として特性でつける
    const ready = build([fire], [fire, fire]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(ready).context)
    ).toMatchObject(turbo);
  });
  test("きぜつするまでにワザに使える枚数を超えるエネルギーは、特性でつけるのを勧めない", () => {
    // 先攻・試行 133。メガリザードンYex(049482、HP 360)のプロージョンY(炎炎無)は、使うたびに自分のエネルギーを
    // 3 枚トラッシュする。相手の 3 回目の攻撃は 200 ダメージ、4 回目は 300 ダメージ(battle-style-solo-play-rules.ts)
    // で、ワザを使えるのはこの番と次の番の 2 回。使えるエネルギーは 6 枚
    const hintedKindWith = (energyCount: number) => {
      const state = buildState({
        active: latias,
        bench: [megaCharizardY, oricorio],
        hand: [fire],
        turn: 3,
        wentFirst: true,
      });
      state.hasAttachedEnergy = true;
      state.opponentTurnCount = 2;
      for (let count = 0; count < energyCount; count += 1) {
        benchAt(state, 0).energies.push(fire);
      }
      return hint.chooseTurnAction(createPlayoutContext(state).context)?.kind;
    };
    expect(hintedKindWith(5)).toBe("useAbility");
    expect(hintedKindWith(6)).not.toBe("useAbility");
  });

  test("場のポケモンが 1 匹だけで、手札に理想の盤面のたねポケモンが無ければ、手札のたねポケモンをベンチに出す", () => {
    // 先攻・試行 214 の 2 回目の番。場はオドリドリex(048358)1 匹。バトルポケモンがきぜつすると場にポケモンがいなく
    // なって負ける(docs/pokemon-tcg/basic-rules.md「きぜつと勝敗」)。ニャースex(049694)は理想の盤面に書かれて
    // いないが、手札からベンチに出すと、おくのてキャッチで山札からサポートを 1 枚手札に加える
    const build = (hand: Card[], bench: Card[] = []) => {
      const state = buildState({
        active: oricorio,
        bench,
        deck: [buildRecordedCard("050428"), buildRecordedCard("050468")],
        hand,
        turn: 2,
        wentFirst: true,
      });
      state.opponentTurnCount = 1;
      return state;
    };
    const place = { card: meowth, kind: "placeOnBench" } as const;
    const hinted = (state: GameState) =>
      hint.chooseTurnAction(createPlayoutContext(state).context);
    const needsClearGainToPlace = (state: GameState) =>
      hint.needsClearGain(createPlayoutContext(state).context, place);
    const alone = build([meowth, fire]);
    expect(hinted(alone)).toMatchObject(place);
    expect(needsClearGainToPlace(alone)).toBe(false);
    // 手札に理想の盤面のたねポケモンがあれば、そちらを出す。ニャースex は、要るベンチの空きを埋める
    const withPiece = build([meowth, latias]);
    expect(hinted(withPiece)).toMatchObject({
      card: latias,
      kind: "placeOnBench",
    });
    expect(needsClearGainToPlace(withPiece)).toBe(true);
    // ベンチにポケモンがいれば、ニャースex は、要るベンチの空きを埋める
    const withBench = build([meowth, fire], [latias]);
    expect(hinted(withBench)?.kind).not.toBe("placeOnBench");
    expect(needsClearGainToPlace(withBench)).toBe(true);
  });

  test("手札をトラッシュするコストでは、ベンチに出すたねポケモンと、山札からエネルギーを加えるカードを残す", () => {
    // 先攻・試行 214 の 2 回目の番。ひふきやろう(048418)は、山札から基本炎エネルギーを 7 枚まで手札に加える。
    // 攻撃役がまだ場にいない間も、攻撃役が場に出ればワザのエネルギーが要る。ハイパーボール(050742)のコストは、
    // 手札 2 枚のトラッシュ
    const fireBreather = buildRecordedCard("048418");
    const lillie = buildRecordedCard("050468");
    const energyRetrieval = buildRecordedCard("049352");
    const state = buildState({
      active: oricorio,
      deck: [fire, fire, charmander],
      hand: [fireBreather, fire, fire, meowth, lillie, energyRetrieval],
      turn: 2,
      wentFirst: true,
    });
    state.opponentTurnCount = 1;
    expect(
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: state.hand,
          losesChosenFrom: "hand",
          maxCount: 2,
          minCount: 2,
          purpose: "手札からトラッシュするカード",
        })
      )
    ).toEqual(["エネルギー回収", "リーリエの決心"]);
  });

  test("山札からサポートを加えるときは、足りないカードをいちばん多く加えられるサポートを選ぶ", () => {
    // ニャースex(049694)のおくのてキャッチ。ヒカリ(050428)は、山札からたねポケモン、1 進化、2 進化を 1 枚ずつ
    // 加える。リーリエの決心(050468)は、手札を山札に戻して引く
    const hikari = buildRecordedCard("050428");
    const lillie = buildRecordedCard("050468");
    const state = buildState({
      active: oricorio,
      bench: [meowth],
      deck: [lillie, hikari, charmander, charmeleon, megaCharizardY],
      turn: 2,
      wentFirst: true,
    });
    state.opponentTurnCount = 1;
    expect(
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: [lillie, hikari],
          fromDeck: true,
          maxCount: 1,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      )
    ).toEqual(["ヒカリ"]);
  });
});

describe("2026-12-03 に、試し回しの手順だけで回した対戦の負けを読み直して足した決まり", () => {
  const pokemonSwitch = buildRecordedCard("050744");
  const lillie = buildRecordedCard("050468");
  const energyRetrieval = buildRecordedCard("049352");
  const cyclone = buildRecordedCard("049380");
  const fireBreather = buildRecordedCard("048418");
  const hikari = buildRecordedCard("050428");
  const bossOrders = buildRecordedCard("050467");
  const guide = createGuide();
  const hint = createIdealBoardHint(guide);
  const fires = (count: number) => Array.from({ length: count }, () => fire);
  /** 番の行動を済ませ、選んだワザを使う。 */
  const playTurnAndAttack = (state: GameState) => {
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    const attack = playout.chooseAttack(context);
    if (attack !== undefined) {
      useAttack(context, attack);
    }
    return attack?.attack.name;
  };

  test("この番にワザを使う攻撃役が次の相手の攻撃で残るなら、手札の、番の終わりにトラッシュされるエネルギーをつけて、ワザのトラッシュに当てる", () => {
    // 先攻・種 21 の 4 回目の番。メガリザードンYex(049482、HP 360)のプロージョンY は、自分のエネルギーを 3 個
    // トラッシュする。イグニッションエネルギー(049452)は 1 進化・2 進化ポケモンについていると 3 個ぶんとして働き、
    // 1 枚だけをトラッシュできる(カードの記録 049482 の裁定のデータ)。相手の 4 回目の攻撃は 300 ダメージ
    // (battle-style-solo-play-rules.ts)
    const build = (damage: number) => {
      const state = buildState({
        active: megaCharizardY,
        bench: [oricorio],
        hand: [ignition],
        turn: 4,
        wentFirst: true,
      });
      activeOf(state).energies.push(...fires(4));
      activeOf(state).damage = damage;
      state.opponentTurnCount = 3;
      return state;
    };
    const surviving = build(0);
    expect(playTurnAndAttack(surviving)).toBe("プロージョンY");
    expect(namesOf(activeOf(surviving).energies)).toEqual(namesOf(fires(4)));
    expect(namesOf(surviving.discard)).toEqual(["イグニッションエネルギー"]);
    // 次の相手の攻撃できぜつするなら、残したエネルギーも失うので、つけない
    const falling = build(100);
    expect(playTurnAndAttack(falling)).toBe("プロージョンY");
    expect(namesOf(falling.hand)).toEqual(["イグニッションエネルギー"]);
  });

  test("この番のワザのトラッシュに、手札の、番の終わりにトラッシュされるエネルギーを当てられるなら、その 1 回ぶんのエネルギーをつけない", () => {
    // 先攻・種 196 の 3 回目の番。メガリザードンYex は、相手の 3 回目の攻撃(200 ダメージ)では残り、4 回目の攻撃
    // (300 ダメージ)できぜつするので、ワザを使えるのは 2 回。1 回目のトラッシュにイグニッションエネルギーを当てれば、
    // 基本炎エネルギーは 2 回目のぶんの 3 枚で足りる。それより多くつけると、きぜつで失う
    const build = (hand: Card[]) => {
      const state = buildState({
        active: oricorio,
        bench: [megaCharizardY],
        hand,
        turn: 3,
        wentFirst: true,
      });
      state.opponentTurnCount = 2;
      return state;
    };
    const withIgnition = build([...fires(8), ignition, pokemonSwitch]);
    expect(playTurnAndAttack(withIgnition)).toBe("プロージョンY");
    expect(namesOf(activeOf(withIgnition).energies)).toEqual(namesOf(fires(3)));
    // イグニッションエネルギーが無ければ、1 回目のワザでトラッシュした後に、2 回目のぶんの 3 枚以上が残るようにつける
    const withoutIgnition = build([...fires(8), pokemonSwitch]);
    expect(playTurnAndAttack(withoutIgnition)).toBe("プロージョンY");
    expect(activeOf(withoutIgnition).energies.length).toBeGreaterThanOrEqual(3);
  });

  test("対戦の準備では、手札からベンチに出したときに働く特性を持つたねポケモンを、ベンチに出さない", () => {
    // 先攻・種 136。ニャースex(049694)の「おくのてキャッチ」は、対戦の準備でベンチに出したときは使えない
    // (カードの記録 049694 の裁定のデータ)
    const state = buildState({ active: charmander, hand: [meowth, latias] });
    const { playout } = createPlayoutContext(state);
    expect(
      namesOf(playout.chooseBenchAtSetup(state, [meowth, latias]))
    ).toEqual(["ラティアスex"]);
    expect(hint.keepsInHandAtSetup(meowth)).toBe(true);
    expect(hint.keepsInHandAtSetup(latias)).toBe(false);
  });

  test("山札から加えるカードに、使っても何も起きないサポートを選ばず、場の攻撃役のワザのエネルギーを選ぶ", () => {
    // 先攻・種 21 の 3 回目の番。ファイアローex(050400)のかぎづめハントは、山札から 2 枚を手札に加える。ボスの指令
    // (050467)は、対戦風の一人回しでは使っても何も起きない(カードの記録 050467)。メガリザードンYex のプロージョンY は
    // 使うたびにエネルギーを 3 個トラッシュするので、ついている 3 枚のほかに、次の 1 回のぶんが要る
    const state = buildState({
      active: talonflame,
      bench: [megaCharizardY, oricorio, latias, megaKangaskhan],
      deck: [bossOrders, fire, fire],
      turn: 3,
      wentFirst: true,
    });
    benchAt(state, 0).energies.push(...fires(3));
    state.opponentTurnCount = 2;
    expect(
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: state.deck,
          fromDeck: true,
          maxCount: 2,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      )
    ).toEqual(namesOf(fires(2)));
  });

  test("きぜつさせるポケモンをバトル場に出すときは、取られるサイドとエネルギーが同じなら、場でただ 1 匹の、手札のエネルギーをつける特性を持つポケモンを出さない", () => {
    // 先攻・種 21 の 6 回目の番。オドリドリex(048358)とラティアスex(049524)は、どちらもきぜつでサイドを 2 枚
    // 取られる。オドリドリex を失うと、エネルギーは手札から番に 1 回しかつけられない
    // (docs/pokemon-tcg/basic-rules.md 72 行)。メガガルーラex(047847)は、ラティアスex のスカイラインで、
    // エネルギーをトラッシュせずににげられる
    for (const bench of [
      [oricorio, latias],
      [latias, oricorio],
    ]) {
      const state = buildState({
        active: megaKangaskhan,
        bench,
        turn: 6,
        wentFirst: true,
      });
      activeOf(state).damage = 100;
      state.opponentTurnCount = 5;
      const { context, playout } = createPlayoutContext(state);
      playout.playTurn(context);
      expect(activeOf(state).name).toBe("ラティアスex");
    }
  });

  test("手札をトラッシュするコストでは、山札を引くサポートと、トラッシュからエネルギーを戻すカードを、場のポケモンを手札に戻すカードより残す", () => {
    // 先攻・種 117 の 3 回目の番。リーリエの決心(050468)は手札を山札に戻して引くサポート、エネルギー回収(049352)は
    // トラッシュの基本エネルギーを 2 枚まで手札に加える。ポケモン回収サイクロン(049380)は、場のポケモンを手札に戻す
    const state = buildState({
      active: megaCharizardX,
      bench: [oricorio, latias, oricorio],
      discard: fires(3),
      hand: [lillie, energyRetrieval, latias, cyclone],
      turn: 3,
      wentFirst: true,
    });
    activeOf(state).damage = 100;
    state.opponentTurnCount = 2;
    expect(
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: state.hand,
          losesChosenFrom: "hand",
          maxCount: 2,
          minCount: 2,
          purpose: "手札からトラッシュするカード",
        })
      )
    ).toEqual(["ラティアスex", "ポケモン回収サイクロン"]);
  });

  test("手札を山札に戻すサポートを使う前に、手札のエネルギーを特性で場につける", () => {
    // 先攻・種 117 の 3 回目の番。手札からつけられるエネルギーは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)。
    // 残りの基本炎エネルギーは、リーリエの決心(050468)を使うと山札に戻る。オドリドリex(048358)のエキサイトターボで
    // ベンチの炎ポケモンにつけておけば、メガリザードンXex(048353)のインフェルノX のトラッシュに使える
    const state = buildState({
      active: megaCharizardX,
      bench: [oricorio, latias],
      deck: Array.from({ length: 8 }, () => bossOrders),
      hand: [fire, fire, lillie],
      turn: 3,
      wentFirst: true,
    });
    state.opponentTurnCount = 2;
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(namesOf(state.discard)).toContain("リーリエの決心");
    expect(activeOf(state).energies).toHaveLength(1);
    expect(benchAt(state, 0).energies).toHaveLength(1);
    expect(namesOf(state.deck)).not.toContain("基本炎エネルギー");
  });

  test("山札からサポートを加えるときは、場の攻撃役のワザに足りないエネルギーを加えられるサポートを先に選ぶ", () => {
    // 先攻・種 117 の 5 回目の番。メガリザードンXex のインフェルノX は炎エネルギー 2 個で使える(カードの記録
    // 048353)。ヒカリ(050428)はポケモンを 3 枚まで加えるが、加えたポケモンはこの番にワザを使えない。ひふきやろう
    // (048418)は、山札から基本炎エネルギーを加える
    const build = (active: Card) => {
      const state = buildState({
        active,
        bench: [oricorio, latias, meowth],
        deck: [hikari, fireBreather, fire, fire, charmander, charmeleon],
        turn: 5,
        wentFirst: true,
      });
      state.opponentTurnCount = 4;
      return state;
    };
    const pick = (state: GameState) =>
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: [hikari, fireBreather],
          fromDeck: true,
          maxCount: 1,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      );
    expect(pick(build(megaCharizardX))).toEqual(["ひふきやろう"]);
    // 場に攻撃役がいなければ、足りないポケモンをいちばん多く加えられるサポートを選ぶ
    expect(pick(build(megaKangaskhan))).toEqual(["ヒカリ"]);
  });

  test("理想の盤面に書かれていない、ベンチに出したときに働く特性を持つたねポケモンは、出すとこの番に取るサイドが増えるときに出す", () => {
    // 先攻・種 117 の 6 回目の番。メガリザードンXex は炎エネルギーが 1 枚で、あと 1 枚あればインフェルノX を使える。
    // ニャースex(049694)をベンチに出すと、おくのてキャッチで山札からサポートを 1 枚加えられ、ひふきやろう(048418)で
    // 基本炎エネルギーを加えて、手札からつけられる。ベンチの空きは 1 つで、手札のファイアローex(050400)を出すために
    // 残している(無色のメガシンカex が場にいないので、この番は出せない)
    const build = (attached: number) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [latias, oricorio, charmeleon, oricorio],
        deck: [fireBreather, fire, fire, fire, bossOrders, bossOrders],
        hand: [meowth, talonflame],
        turn: 6,
        wentFirst: true,
      });
      activeOf(state).energies.push(...fires(attached));
      activeOf(state).damage = 300;
      state.opponentTurnCount = 5;
      state.prizes.splice(1);
      return state;
    };
    const short = build(1);
    expect(playTurnAndAttack(short)).toBe("インフェルノX");
    expect(short.bench.map(({ name }) => name)).toContain("ニャースex");
    // ワザを使えて、残りのサイドを取り切れる番は、出さない(ベンチの空きを残す)
    const ready = build(2);
    expect(playTurnAndAttack(ready)).toBe("インフェルノX");
    expect(namesOf(ready.hand)).toContain("ニャースex");
  });

  test("バトルポケモンが次の相手の攻撃できぜつし、手札のエネルギーをつければにげられるなら、番に 1 回のエネルギーを、ほかのポケモンにつけずに、にげるために使う", () => {
    // 先攻・種 136 の 5 回目の番。メガリザードンXex(048353。HP 360、にげるためのエネルギー 2 個)はダメカン 30 個で、
    // 相手の 5 回目の攻撃(300 ダメージ)できぜつし、相手は残りのサイド 3 枚を取り切る。イグニッションエネルギー
    // (049452)は 2 進化ポケモンについていると 3 個ぶんとして働くので、つければにげられる。手札からつけられるのは番に
    // 1 回(docs/pokemon-tcg/basic-rules.md 72 行)で、先に基本炎エネルギーをほかのポケモンにつけると、にげられない
    const state = buildState({
      active: megaCharizardX,
      bench: [meowth, charmeleon, latias, talonflame],
      hand: [ignition, fire, fire],
      turn: 5,
      wentFirst: true,
    });
    activeOf(state).damage = 300;
    state.opponentTurnCount = 4;
    state.opponentRemainingPrizeCount = 3;
    const { context, playout } = createPlayoutContext(state);
    playout.playTurn(context);
    expect(activeOf(state).name).not.toBe("メガリザードンXex");
    expect(state.bench.map(({ name }) => name)).toContain("メガリザードンXex");
    expect(namesOf(state.discard)).toEqual(["イグニッションエネルギー"]);
  });

  test("ワザを使っても勝てず、ワザを使ったポケモンが次の相手の攻撃できぜつして負けるなら、ワザを使わずに、きぜつしても負けないポケモンをバトル場に出す", () => {
    // 先攻・種 121 の 8 回目の番。相手の残りのサイドは 2 枚。場の炎エネルギーは 3 枚で、メガリザードンXex(048353)の
    // インフェルノX は 270 ダメージ(サイド 2 枚)。メガリザードンXex もメガリザードンYex(049482)もダメカン 30 個で、
    // 次の相手の攻撃(300 ダメージ)できぜつし、サイドを 3 枚取られる。リザード(049481)は、きぜつしてもサイド 1 枚
    const build = (ownPrizesLeft: number) => {
      const state = buildState({
        active: megaCharizardY,
        bench: [latias, oricorio, megaCharizardX, charmeleon, megaKangaskhan],
        hand: [pokemonSwitch],
        turn: 8,
        wentFirst: true,
      });
      activeOf(state).damage = 300;
      benchAt(state, 1).energies.push(fire);
      benchAt(state, 2).damage = 300;
      benchAt(state, 2).energies.push(fire, fire);
      state.opponentTurnCount = 7;
      state.opponentRemainingPrizeCount = 2;
      state.prizes.splice(ownPrizesLeft);
      return state;
    };
    const losing = build(3);
    expect(playTurnAndAttack(losing)).toBeUndefined();
    expect(activeOf(losing).name).toBe("リザード");
    // 自分の残りのサイドが 2 枚なら、番の終わりに取り切って勝つので、メガリザードンXex を出してワザを使う
    const winning = build(2);
    expect(playTurnAndAttack(winning)).toBe("インフェルノX");
    expect(activeOf(winning).name).toBe("メガリザードンXex");
  });

  test("ワザのエネルギーが足りないバトル場の攻撃役は、ベンチに下げて特性でエネルギーをつけ、バトル場に戻してワザを使う", () => {
    // 先攻・種 195 の 7 回目の番。オドリドリex(048358)のエキサイトターボは、ベンチの炎ポケモンにしかつけられない。
    // メガリザードンYex のプロージョンY はエネルギー 3 個で、手札からつけられるのは番に 1 回
    // (docs/pokemon-tcg/basic-rules.md 72 行)。ポケモンいれかえ(050744)でベンチに下げ、ラティアスex(049524)の
    // スカイラインでエネルギーをトラッシュせずににげるたねポケモンと入れ替えて戻す
    const state = buildState({
      active: megaCharizardY,
      bench: [latias, oricorio, charmeleon, talonflame, megaKangaskhan],
      hand: [pokemonSwitch, fire, fire],
      turn: 7,
      wentFirst: true,
    });
    activeOf(state).energies.push(fire);
    activeOf(state).damage = 300;
    state.opponentTurnCount = 6;
    state.prizes.splice(1);
    expect(playTurnAndAttack(state)).toBe("プロージョンY");
    expect(activeOf(state).name).toBe("メガリザードンYex");
  });

  test("入れ替えるカードが手札にあれば、きぜつするバトルポケモンをにげさせるためのエネルギーを先につけず、攻撃役のワザに使う", () => {
    // 先攻・種 430 の 4 回目の番。バトル場のメガリザードンXex(048353。HP 360)はダメカン 20 個で、次の相手の攻撃
    // (300 ダメージ)できぜつする。ポケモンいれかえ(050744)があるので、エネルギーをつけなくてもベンチに下げられる。
    // エネルギー回収(049352)で戻した基本炎エネルギー 2 枚をエキサイトターボ(048358)で、イグニッションエネルギー
    // (049452。進化ポケモンについていれば無色 3 個ぶん)を手札から、ベンチのメガリザードンYex(049482)につければ、
    // プロージョンY(炎炎無。280 ダメージ)でサイドを 2 枚取れる。メガリザードンYex は HP 360 で、次の攻撃で残る
    const build = (hand: Card[]) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [megaCharizardY, latias, megaKangaskhan],
        discard: fires(2),
        hand: [ignition, energyRetrieval, oricorio, ...hand],
        turn: 4,
        wentFirst: true,
      });
      activeOf(state).damage = 200;
      benchAt(state, 2).damage = 100;
      state.opponentTurnCount = 3;
      state.prizes.splice(5);
      return state;
    };
    const withSwitch = build([pokemonSwitch]);
    expect(playTurnAndAttack(withSwitch)).toBe("プロージョンY");
    expect(activeOf(withSwitch).name).toBe("メガリザードンYex");
    expect(withSwitch.prizes).toHaveLength(5);
    // 入れ替えるカードが無ければ、イグニッションエネルギーをつけてにげ、メガリザードンXex を残す(ワザは使えない)
    const withoutSwitch = build([]);
    expect(playTurnAndAttack(withoutSwitch)).toBeUndefined();
    expect(activeOf(withoutSwitch).name).toBe("メガリザードンYex");
  });

  test("特性を使うのに要る攻撃役を、同じ効果で加えてこの番に場に出せるなら、攻撃役とそのカードを先に加える", () => {
    // 先攻・種 33 の 3 回目の番。手札に基本炎エネルギーが 7 枚あり、ベンチのリザード(049481)はこの番に進化できる
    // (docs/pokemon-tcg/basic-rules.md 77 行)。シアノ(046442)は、山札からポケモンex を 3 枚まで加える。オドリドリex
    // (048358)のエキサイトターボは、炎のメガシンカex が場にいれば、手札の基本炎エネルギーをベンチの炎ポケモンに
    // 何回でもつけられる。メガリザードンXex(048353)を加えて進化させれば、この番から使える
    const exCandidates = [
      megaKangaskhan,
      latias,
      megaCharizardX,
      megaCharizardY,
      oricorio,
      talonflame,
    ];
    const gainedFrom = (
      state: GameState,
      choice: { candidates: Card[]; later?: Card[]; maxCount: number }
    ) =>
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: choice.candidates,
          ...(choice.later === undefined
            ? {}
            : { candidatesOfLaterChoices: choice.later }),
          fromDeck: true,
          maxCount: choice.maxCount,
          minCount: 0,
          purpose: "山札から手札に加えるカード",
        })
      );
    const build = (bench: Card[], turn = 3) => {
      const state = buildState({
        active: charmander,
        bench,
        hand: [...fires(7), ignition],
        turn,
        wentFirst: true,
      });
      state.opponentTurnCount = turn - 1;
      return state;
    };
    const ready = build([charmeleon, meowth]);
    benchAt(ready, 0).energies.push(fire, fire);
    expect(
      gainedFrom(ready, { candidates: exCandidates, maxCount: 3 })
    ).toEqual(["メガリザードンXex", "オドリドリex", "メガガルーラex"]);
    // 1 枚しか加えられなければ、攻撃役を加える
    expect(
      gainedFrom(ready, { candidates: exCandidates, maxCount: 1 })
    ).toEqual(["メガリザードンXex"]);
    // 攻撃役を同じ効果の後の選択で加えるなら、先の選択でオドリドリex を加える
    expect(
      gainedFrom(ready, {
        candidates: [megaKangaskhan, latias, oricorio],
        later: [megaCharizardX],
        maxCount: 1,
      })
    ).toEqual(["オドリドリex"]);
    // 場に出たばかりのリザードは、この番に進化できない。オドリドリex は、この番には働かないので、後に回したままにする
    const fresh = build([charmeleon, meowth]);
    benchAt(fresh, 0).turnEvolved = fresh.turn;
    expect(
      gainedFrom(fresh, { candidates: exCandidates, maxCount: 3 })
    ).not.toContain("オドリドリex");
    // 炎のメガシンカex がもう場にいれば、オドリドリex は待っていない。並びを変えず、2 匹目の攻撃役より先にオドリドリex を加える
    const inPlay = build([megaCharizardX, charmeleon]);
    expect(
      gainedFrom(inPlay, { candidates: exCandidates, maxCount: 1 })
    ).toEqual(["オドリドリex"]);
  });

  test("バトル場でだけ使える引く特性を持つベンチポケモンは、引いた後ににげられるなら、入れ替えるカードでバトル場に出して引く", () => {
    // 先攻・種 430 の 7 回目の番を小さくした局面。自分のサイドの残りは 1 枚。バトル場のメガリザードンYex(049482)は
    // エネルギーが無く、手札にもエネルギーが無い。メガガルーラex(047847)のおつかいダッシュは、バトル場にいれば 2 枚
    // 引ける。ラティアスex(049524)のスカイラインで、たねポケモンはエネルギーなしでにげられるので、ポケモンいれかえ
    // (050744)でメガガルーラex をバトル場に出して引いた後に、バトル場に出すポケモンを選び直せる。引いたイグニッション
    // エネルギー(049452。進化ポケモンについていれば無色 3 個ぶん)をファイアローex(050400。かぎづめハントは
    // 無色 2 個で 150 ダメージ)につければ、取り切れる
    const build = (bench: Card[]) => {
      const state = buildState({
        active: megaCharizardY,
        bench,
        deck: [ignition, ignition, ignition],
        hand: [pokemonSwitch],
        turn: 7,
        wentFirst: true,
      });
      activeOf(state).damage = 300;
      state.opponentTurnCount = 6;
      state.prizes.splice(1);
      return state;
    };
    const newActiveIn = (scene: GameState) =>
      hint.choices.choosePokemon(scene, {
        candidates: scene.bench,
        maxCount: 1,
        minCount: 1,
        purpose: "バトル場に出すポケモン",
        role: "newActive",
      })[0]?.name;
    const state = build([latias, talonflame, megaKangaskhan]);
    expect(newActiveIn(state)).toBe("メガガルーラex");
    expect(hint.chooseTurnAction({ choices: hint.choices, state })).toEqual({
      card: pokemonSwitch,
      kind: "playTrainer",
    });
    expect(playTurnAndAttack(state)).toBe("かぎづめハント");
    expect(activeOf(state).name).toBe("ファイアローex");
    // この番にもうにげていれば、引いた後にバトル場に出すポケモンを選び直せないので、引く特性のためには選ばない
    const retreated = build([latias, talonflame, megaKangaskhan]);
    retreated.hasRetreated = true;
    expect(newActiveIn(retreated)).not.toBe("メガガルーラex");
    // ラティアスex がいなければ、メガガルーラex はにげるためのエネルギーが 3 個要る(047847)。バトル場に出したままに
    // なるので、引く特性のためには出さない
    const withoutFreeRetreat = build([talonflame, megaKangaskhan]);
    expect(newActiveIn(withoutFreeRetreat)).not.toBe("メガガルーラex");
  });

  test("山札を探すだけで、ほしいカードを 1 枚も加えられないサポートは使わず、山札を引くサポートを使う", () => {
    // 先攻・種 430 の 7 回目の番。シアノ(046442)は山札からポケモンex を加えるだけのサポートで、足りないポケモンが
    // 無ければ、使っても得るものが無い。サポートは番に 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)なので、先に使うと、
    // リーリエの決心(050468。手札を山札に戻して引く)をその番に使えない
    const cyano = buildRecordedCard("046442");
    const state = buildState({
      active: megaCharizardY,
      bench: [megaCharizardX, oricorio, latias, megaKangaskhan, talonflame],
      deck: fires(8),
      hand: [cyano, lillie],
      turn: 5,
      wentFirst: true,
    });
    state.opponentTurnCount = 4;
    const context = { choices: hint.choices, state };
    expect(
      hint.needsClearGain(context, { card: cyano, kind: "playTrainer" })
    ).toBe(true);
    const { context: playoutContext, playout } = createPlayoutContext(state);
    playout.playTurn(playoutContext);
    const supporters = state.events.filter((event) =>
      event.includes("サポート ")
    );
    expect(supporters).toHaveLength(1);
    expect(supporters[0]).toContain("リーリエの決心");
  });

  test("トラッシュした枚数でダメージが決まるワザでは、次の相手の攻撃できぜつするバトルポケモンのエネルギーからトラッシュする", () => {
    // 先攻・種 47 の 6 回目の番。インフェルノX(048353)は、場の炎エネルギーをトラッシュした枚数 × 90 ダメージで、4 枚で
    // サイドを 3 枚取れる(battle-style-solo-play-rules.ts)。ワザを使ったメガリザードンXex(HP 360)は、番の終わりにバトル場に
    // いて、次の相手の攻撃(300 ダメージ)を受ける。きぜつするなら、ついたエネルギーは残しても失うので、先にトラッシュし、
    // ベンチのメガリザードンYex(049482)のエネルギーを残す
    const build = (damage: number) => {
      const state = buildState({
        active: megaCharizardX,
        bench: [megaCharizardY, oricorio, latias],
        turn: 6,
        wentFirst: true,
      });
      activeOf(state).damage = damage;
      activeOf(state).energies.push(...fires(3));
      benchAt(state, 0).energies.push(...fires(3));
      state.opponentTurnCount = 5;
      state.prizes.splice(4);
      return state;
    };
    const knockedOutNext = build(300);
    expect(playTurnAndAttack(knockedOutNext)).toBe("インフェルノX");
    expect(activeOf(knockedOutNext).energies).toHaveLength(0);
    expect(benchAt(knockedOutNext, 0).energies).toHaveLength(2);
    // 次の相手の攻撃で残るなら、バトルポケモンのエネルギーを残す(次の番も、そのままワザを使える)
    const surviving = build(0);
    expect(playTurnAndAttack(surviving)).toBe("インフェルノX");
    expect(activeOf(surviving).energies).toHaveLength(2);
    expect(benchAt(surviving, 0).energies).toHaveLength(0);
  });

  test("場の攻撃役のワザに足りないエネルギーを加えられるサポートが手札に無ければ、山札から特性のたねポケモンを加えてベンチに出し、サポートを加えて使う", () => {
    // 先攻・種 67 の 5 回目の番。自分のサイドの残りは 3 枚。インフェルノX(048353)は炎エネルギー 2 個で使え、場の
    // 炎エネルギーをトラッシュした枚数 × 90 ダメージで、4 枚でサイドを 3 枚取れる(battle-style-solo-play-rules.ts)。
    // 手札の炎エネルギーは 1 枚。ハイパーボール(050742)は、手札を 2 枚トラッシュして山札からポケモンを 1 枚加える。
    // ニャースex(049694)は、手札からベンチに出したとき、山札からサポートを 1 枚加える(おくのてキャッチ)。
    // ひふきやろう(048418)は、山札から基本炎エネルギーを加える。エキサイトターボ(048358)で、手札の基本炎エネルギーを
    // ベンチの炎タイプのポケモンにつけられる。ベンチの空きは 1 つで、ヒトカゲ(048351)を先に出すと、ニャースex を出せない
    const ultraBall = buildRecordedCard("050742");
    const build = (hand: Card[]) => {
      const state = buildState({
        active: megaKangaskhan,
        bench: [oricorio, megaCharizardX, latias, megaCharizardY],
        deck: [meowth, fireBreather, ...fires(3), charmeleon, lillie],
        hand: [
          bossOrders,
          charmander,
          ignition,
          fire,
          pokemonSwitch,
          oricorio,
          ...hand,
        ],
        turn: 5,
        wentFirst: true,
      });
      state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
      state.opponentTurnCount = 4;
      state.prizes.splice(3);
      state.noteWholeDeckSeen();
      return state;
    };
    const fetching = build([hikari, ultraBall]);
    expect(playTurnAndAttack(fetching)).toBe("インフェルノX");
    expect(namesOf(fetching.bench.map(({ card }) => card))).toContain(
      "ニャースex"
    );
    expect(
      fetching.events.some((event) =>
        event.includes("サポート ひふきやろう を使う")
      )
    ).toBe(true);
    expect(fetching.discard.filter((card) => card === fire)).toHaveLength(4);
    // ひふきやろうが手札にあれば、ニャースex を加えなくても使える。ベンチの空きには、次の攻撃役へ進化するヒトカゲを出す
    const holding = build([fireBreather, ultraBall]);
    expect(playTurnAndAttack(holding)).toBe("インフェルノX");
    expect(namesOf(holding.bench.map(({ card }) => card))).toContain(
      "ヒトカゲ"
    );
  });

  test("手札のエネルギーを 1 枚つけてもこの番にワザを使えないなら、1 枚で足りるエネルギーを加えられるサポートを、ほしいカードを加えられるサポートに数える", () => {
    // 先攻・種 88 の 5 回目の番。ファイアローex(050400)のかぎづめハントは無色 2 個。手札からつけられるのは番に 1 回
    // (docs/pokemon-tcg/basic-rules.md 72 行)で、基本炎エネルギーを 1 枚つけても足りない。炎タイプのメガシンカex が
    // 場にいないので、エキサイトターボ(048358)は使えない。イグニッションエネルギー(049452)は、2 進化ポケモンについて
    // いると無色 3 個ぶんとして働く。トウコ(048694)は、山札から進化ポケモンとエネルギーを 1 枚ずつ加える
    const build = (attached: Card[]) => {
      const state = buildState({
        active: megaKangaskhan,
        bench: [latias, talonflame, oricorio],
        deck: [ignition, ...fires(4), bossOrders],
        hand: [...fires(4), lillie, hilda],
        turn: 5,
        wentFirst: true,
      });
      state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
      state.opponentTurnCount = 4;
      benchAt(state, 1).energies.push(...attached);
      return state;
    };
    const supportersUsedIn = (state: GameState) =>
      state.events.filter((event) => event.includes("サポート "));
    const short = build([]);
    expect(playTurnAndAttack(short)).toBe("かぎづめハント");
    expect(supportersUsedIn(short)).toHaveLength(1);
    expect(supportersUsedIn(short)[0]).toContain("トウコ");
    expect(namesOf(activeOf(short).energies)).toEqual([
      "イグニッションエネルギー",
    ]);
    // 手札のエネルギー 1 枚で足りるなら、数えない
    const ready = build([fire]);
    expect(playTurnAndAttack(ready)).toBe("かぎづめハント");
    expect(supportersUsedIn(ready)[0]).toContain("リーリエの決心");
  });

  test("場のポケモンが 1 匹だけの番は、理想の盤面に近づくたねポケモンを加えられるグッズを、手札の 2 匹目のメガガルーラex を出す前に使う", () => {
    // 開発責任者の指摘(2026-12-02)の「ベンチにメガガルーラex がいるのに、さらにメガガルーラex を加える」と同じ形。
    // ポケパッド(050424)は、山札からポケモンを 1 枚加える(手放すものは無い)。加えたヒトカゲ(048351)をベンチに出せば、
    // 2 匹目のメガガルーラex(047847)でベンチの空き(5 匹まで。docs/pokemon-tcg/basic-rules.md「場」)を使わずに済む
    const pokePad = buildRecordedCard("050424");
    const build = (hand: Card[]) => {
      const state = buildState({
        active: megaKangaskhan,
        deck: [charmander, fire, fire, charmeleon],
        hand,
        turn: 2,
        wentFirst: true,
      });
      // バトル場で使える引く特性(おつかいダッシュ)は、この番にもう使った
      state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
      return state;
    };
    const withItem = build([megaKangaskhan, pokePad]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(withItem).context)
    ).toMatchObject({ card: pokePad, kind: "playTrainer" });
    // グッズが無ければ、場にポケモンがいなくなって負けないよう(同 98 行)、手札のメガガルーラex を出す
    const withoutItem = build([megaKangaskhan]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(withoutItem).context)
    ).toMatchObject({ card: megaKangaskhan, kind: "placeOnBench" });
  });

  test("手札をトラッシュするコストでは、ほしいカードを 2 枚加えられるサポートを、ほしいエネルギー 1 枚より残す", () => {
    // トウコ(048694)は、山札から進化ポケモンとエネルギーを 1 枚ずつ加える。先攻の 1 回目の番はサポートを使えない
    // (docs/pokemon-tcg/basic-rules.md 75 行)ので、この番には使えないが、手放すと、次の番に加えられた
    // 2 枚を失う。基本炎エネルギーは、手放しても 1 枚を失うだけで、1 枚はこの番にポケモンにつける
    const touko = buildRecordedCard("048694");
    const state = buildState({
      active: charmander,
      bench: [latias],
      deck: [megaCharizardX, charmeleon, fire, fire],
      hand: [touko, fire, fire, lillie],
      turn: 1,
      wentFirst: true,
    });
    expect(
      namesOf(
        createPlayoutContext(state).playout.chooseCards(state, {
          candidates: state.hand,
          losesChosenFrom: "hand",
          maxCount: 2,
          minCount: 2,
          purpose: "手札からトラッシュするカード",
        })
      )
    ).toEqual(["リーリエの決心", "基本炎エネルギー"]);
  });
});

describe("2026-12-03 の計測の対戦を、手を替えて数え直して足した決まり", () => {
  const lillie = buildRecordedCard("050468");

  test("探索に渡す手がかりは、ほかの手を済ませた後に、戻す枚数より多く引けるサポートを勧める", () => {
    // 後攻・試行 200 の最初の番。リーリエの決心(050468)は、手札をすべて山札に戻し、自分のサイドの残りが 6 枚なら
    // 8 枚引く。自分の最初の番は進化できない(docs/pokemon-tcg/basic-rules.md 77 行)ので、手札のリザード(049481)と
    // メガリザードンXex(048353)はこの番に出せない。戻すのは 2 枚で、引くのは 8 枚
    const state = buildState({
      active: meowth,
      bench: [charmander, latias],
      deck: [fire, fire, fire, fire, fire, fire, fire, fire, fire, fire],
      hand: [charmeleon, lillie, megaCharizardX],
      turn: 1,
    });
    state.hasAttachedEnergy = true;
    state.hasRetreated = true;
    const hint = createIdealBoardHint(createGuide());
    expect(hint.chooseTurnAction(createPlayoutContext(state).context)).toEqual({
      card: lillie,
      kind: "playTrainer",
    });
  });

  test("探索に渡す手がかりは、取るサイドが同じでも、番の終わりの攻撃役のエネルギーが増えるなら、サポートを加える特性のたねポケモンを、ほかのサポートより先に出す", () => {
    // 先攻・試行 64 の 2 回目の番と同じ形。手札にエネルギーが無い。ニャースex(049694)を手札からベンチに出すと、特性
    // 「おくのてキャッチ」で山札からサポートを 1 枚加えられる。ひふきやろう(048418)は山札から基本炎エネルギーを 7 枚まで
    // 加え、オドリドリex(048358)の特性で、ベンチのメガリザードンXex(048353)に番のうちにつけられる。サポートは番に
    // 1 枚(docs/pokemon-tcg/basic-rules.md 75 行)なので、手札のヒカリ(050428)を先に使うと、ひふきやろうを使えない。
    // この番にはワザを使えず、取るサイドは変わらないが、番の終わりの攻撃役のエネルギーが増える
    const fireBreather = buildRecordedCard("048418");
    const hikari = buildRecordedCard("050428");
    const build = (supporters: Card[]) => {
      const state = buildState({
        active: megaKangaskhan,
        bench: [oricorio, megaCharizardX],
        deck: [...supporters, fire, fire, fire, fire, fire, fire, latias],
        hand: [meowth, hikari],
        turn: 2,
        wentFirst: true,
      });
      // バトル場で使える引く特性(おつかいダッシュ)は、この番にもう使った
      state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
      return state;
    };
    const hint = createIdealBoardHint(createGuide());
    const withSupporter = build([fireBreather, fireBreather, fireBreather]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(withSupporter).context)
    ).toEqual({ card: meowth, kind: "placeOnBench" });
    // 山札にサポートが無ければ、出してもエネルギーは増えない。ベンチの空きを使わずに、手札のサポートを使う
    const withoutSupporter = build([]);
    expect(
      hint.chooseTurnAction(createPlayoutContext(withoutSupporter).context)
    ).toEqual({ card: hikari, kind: "playTrainer" });
  });
});
