/**
 * 局面のテスト。開発責任者が指摘した手と、計測の履歴から見つけた誤りを、その局面のまま組み、実際の判断基準
 * (ideal-board-hinted-search-16)に手を選ばせて、正しい手を選ぶことを確かめる(AGENTS.md「対戦風の一人回しの手の質」)。
 * 判断基準を変えて、ここにある局面の手が変わったら、このテストが落ちる。誤りを見つけたら、その局面をここに足す。
 *
 * 正しい手は実戦の判断で、局面ごとに理由を書く。カードの効果はカードの記録による(カード ID を添える)。局面は
 * メガリザードンYex デッキ(DxKGxx-6pqCKy-xxJ8Yc)で、見えていないカードの並びと判断基準の種を変えて 2 回ずつ確かめる。
 */

import { describe, expect, test } from "bun:test";
import { useAttack } from "./card-effects.ts";
import { cardRecordTable } from "./card-record-table.ts";
import { buildState } from "./card-test-support.ts";
import type { Card } from "./cards.ts";
import { advanceBattleStyleSoloPlay, buildDeck } from "./engine.ts";
import {
  extractWinRateFeatures,
  LEARNING_OPTIONS,
  listDeckCardNames,
  trainLearnedWinRateModel,
} from "./learned-win-rate-evaluation.ts";
import { PLAYING_POLICY_SETTINGS } from "./playing-policy-candidates.ts";
import { createSeededRandom } from "./random.ts";
import { RECORDED_DECKS } from "./recorded-decks.ts";
import { findRecordedIdealBoard } from "./recorded-ideal-boards.ts";
import type { SearchPolicy } from "./search-policy.ts";
import { GameState, PokemonInPlay } from "./state.ts";

const DECK_CODE = "DxKGxx-6pqCKy-xxJ8Yc";
const SEEDS = [1, 2];
/** 探索で手を選ぶので、既定の制限時間では足りない局面がある。 */
const TIMEOUT_MS = 60_000;

/** 履歴の文の頭に付く番の印(「[3] 」「[相手 2] 」)。 */
const TURN_LABEL = /^\[[^\]]*\] /;

const FIRE = "基本炎エネルギー";
const IGNITION = "イグニッションエネルギー";
const CHARMANDER = "ヒトカゲ";
const CHARMELEON = "リザード";
const MEGA_CHARIZARD_X = "メガリザードンXex";
const MEGA_CHARIZARD_Y = "メガリザードンYex";
const MEGA_KANGASKHAN = "メガガルーラex";
const TALONFLAME = "ファイアローex";
const LATIAS = "ラティアスex";
const ORICORIO = "オドリドリex";
const MEOWTH = "ニャースex";
const CYCLONE = "ポケモン回収サイクロン";
const CYANO = "シアノ";
const POKE_PAD = "ポケパッド";
const JAMMING_TOWER = "ジャミングタワー";
const TOUKO = "トウコ";
const LILLIE = "リーリエの決心";
const SWITCH = "ポケモンいれかえ";
const STRETCHER = "夜のタンカ";
const RED_CARD = "スペシャルレッドカード";
const HYPER_BALL = "ハイパーボール";
const HIKARI = "ヒカリ";
const RARE_CANDY = "ふしぎなアメ";
const BOSS = "ボスの指令";
const FIRE_BREATHER = "ひふきやろう";

interface PokemonSpec {
  readonly damage?: number;
  readonly energies?: readonly string[];
  readonly name: string;
  readonly underneath?: readonly string[];
}

interface Scene {
  readonly active?: PokemonSpec;
  /** 局面を組んだ後に、状態に足すこと(この番にもう手札からエネルギーをつけた、など)。 */
  readonly afterBuild?: (state: GameState) => void;
  readonly bench: readonly PokemonSpec[];
  readonly discard?: readonly string[];
  readonly hand: readonly string[];
  readonly knowsPrizeContents?: boolean;
  readonly opponentPrizesLeft?: number;
  /** 相手の番を何回終えたか。次の相手の攻撃のダメージが決まる。 */
  readonly opponentTurnCount: number;
  readonly ownPrizesLeft?: number;
  /** サイドにあると決めるカード。残りは見えていないカードから埋める。 */
  readonly prizes?: readonly string[];
  readonly stadium?: string;
  readonly turn: number;
  readonly turnOwner?: "opponent";
  readonly wentFirst: boolean;
}

const recordedDeck = RECORDED_DECKS.find(
  ({ deckCode }) => deckCode === DECK_CODE
);
const idealBoard = findRecordedIdealBoard(DECK_CODE);
if (recordedDeck === undefined || idealBoard === undefined) {
  throw new Error(`${DECK_CODE} のデッキか理想の盤面が無い`);
}
const deckCards = buildDeck(cardRecordTable, recordedDeck.decklist);
const deckCardNames = listDeckCardNames(deckCards);
const [firstCard] = deckCards;
if (firstCard === undefined) {
  throw new Error("デッキが空");
}
const preparation = {
  deckCardNames,
  deckCards,
  idealBoard,
  // 学習した場の評価には、重みがすべて 0 の学習結果を渡す(テストが計測の出力に依らないようにする)
  learnedModel: trainLearnedWinRateModel(
    extractWinRateFeatures(buildState({ active: firstCard }), deckCardNames)
      .names,
    [],
    LEARNING_OPTIONS
  ),
};
const setting = PLAYING_POLICY_SETTINGS["ideal-board-hinted-search-16"];

function createPolicy(seed: number): SearchPolicy {
  return setting.createPolicy(
    preparation,
    setting.parameters,
    seed * 7919
  ) as SearchPolicy;
}

/** pool から、名前が name のカードを 1 枚取り出す。 */
function takeCard(pool: Card[], name: string): Card {
  const index = pool.findIndex((candidate) => candidate.name === name);
  const [card] = index < 0 ? [] : pool.splice(index, 1);
  if (card === undefined) {
    throw new Error(`デッキの残りに ${name} が無い`);
  }
  return card;
}

/** pool からカードを取り出して、場のポケモンを 1 匹作る。 */
function placePokemon(pool: Card[], spec: PokemonSpec): PokemonInPlay {
  const pokemon = new PokemonInPlay(takeCard(pool, spec.name), 0);
  pokemon.damage = spec.damage ?? 0;
  for (const name of spec.energies ?? []) {
    pokemon.energies.push(takeCard(pool, name));
  }
  for (const name of spec.underneath ?? []) {
    pokemon.underneath.push(takeCard(pool, name));
  }
  return pokemon;
}

/** カードの並びを、種で決まる順に混ぜる。 */
function shuffleBySeed(cards: Card[], seed: number): void {
  const random = createSeededRandom(seed);
  for (let index = cards.length - 1; index > 0; index -= 1) {
    const other = Math.floor(random.nextFloat() * (index + 1));
    const moved = cards[index];
    const swapped = cards[other];
    if (moved !== undefined && swapped !== undefined) {
      cards[index] = swapped;
      cards[other] = moved;
    }
  }
}

/** 局面に書いたカードを pool から取り出して、置き場所ごとにまとめる。 */
function takeSceneCards(scene: Scene, pool: Card[]) {
  const take = (name: string): Card => takeCard(pool, name);
  return {
    active:
      scene.active === undefined ? undefined : placePokemon(pool, scene.active),
    bench: scene.bench.map((spec) => placePokemon(pool, spec)),
    discard: (scene.discard ?? []).map(take),
    hand: scene.hand.map(take),
    prizes: (scene.prizes ?? []).map(take),
    stadium: scene.stadium === undefined ? undefined : take(scene.stadium),
  };
}

/** デッキの 60 枚から、局面に書いたカードを置き、残りを種で混ぜて山札とサイドにする。 */
function buildScene(scene: Scene, seed: number): GameState {
  const pool = [...deckCards];
  const cards = takeSceneCards(scene, pool);
  shuffleBySeed(pool, seed);
  const prizeCount = scene.ownPrizesLeft ?? 6;
  const prizes = [
    ...cards.prizes,
    ...pool.splice(0, prizeCount - cards.prizes.length),
  ];
  const state = new GameState(
    createSeededRandom(seed + 1000),
    pool,
    scene.wentFirst
  );
  state.hand = cards.hand;
  state.discard.push(...cards.discard);
  state.prizes.push(...prizes);
  state.active = cards.active;
  state.bench.push(...cards.bench);
  state.stadium = cards.stadium;
  state.turn = scene.turn;
  state.opponentTurnCount = scene.opponentTurnCount;
  state.opponentRemainingPrizeCount = scene.opponentPrizesLeft ?? 6;
  state.knowsPrizeContents = scene.knowsPrizeContents ?? false;
  state.turnOwner = scene.turnOwner ?? state.turnOwner;
  scene.afterBuild?.(state);
  return state;
}

/** 履歴の文(番の印を除いたもの)。 */
function listEventTexts(state: GameState): string[] {
  return state.events.map((event) => event.replace(TURN_LABEL, ""));
}

function findInHand(state: GameState, name: string): Card {
  const card = state.hand.find((candidate) => candidate.name === name);
  if (card === undefined) {
    throw new Error(`手札に ${name} が無い`);
  }
  return card;
}

/** 局面を種ごとに組み、判断基準に手を選ばせた結果(probe が返す文字)を並べる。 */
function probeScene(
  scene: Scene,
  probe: (state: GameState, policy: SearchPolicy) => string
): string[] {
  return SEEDS.map((seed) =>
    probe(buildScene(scene, seed), createPolicy(seed))
  );
}

function expectEverySeed(outcomes: readonly string[], expected: string): void {
  expect(outcomes).toEqual(SEEDS.map(() => expected));
}

/** 相手の番にバトルポケモンがきぜつした後に、バトル場に出すポケモンの名前。 */
const promote = (state: GameState, policy: SearchPolicy): string =>
  policy.choosePokemonToPromoteAfterKnockOut(state, state.bench).name;

describe("手札に加えるカード", () => {
  test(
    "シアノでは、場に 1 匹いるメガガルーラex ではなく、まだ場にいないメガリザードンXex を加える",
    () => {
      // 開発責任者の指摘(2026-12-02)。シアノ(046442)はポケモンex を 3 枚まで加える。オドリドリex の特性は炎の
      // メガシンカex が場にいないと使えない(048358)ので、メガリザードンXex が先に要る。残りの 2 枚は指摘に含まれないので確かめない
      const outcomes = probeScene(
        {
          active: { damage: 100, energies: [FIRE], name: MEOWTH },
          bench: [
            { energies: [FIRE], name: CHARMANDER },
            { name: CHARMANDER },
            { name: MEGA_KANGASKHAN },
          ],
          discard: [
            POKE_PAD,
            "リーリエの決心",
            "ハイパーボール",
            "ボスの指令",
            "夜のタンカ",
          ],
          hand: [CYANO, CYANO, "ひふきやろう", "ヒカリ"],
          knowsPrizeContents: true,
          opponentTurnCount: 2,
          prizes: [
            MEGA_KANGASKHAN,
            FIRE,
            "エネルギー回収",
            "トウコ",
            MEGA_CHARIZARD_Y,
          ],
          stadium: JAMMING_TOWER,
          turn: 3,
          wentFirst: true,
        },
        (state, policy) => {
          policy.performTurnAction(
            { choices: policy, state },
            { card: findInHand(state, CYANO), kind: "playTrainer" }
          );
          const added = listEventTexts(state)
            .filter((event) => event.startsWith("山札から手札に加える: "))
            .join("、");
          return `${MEGA_CHARIZARD_X} ${added.includes(MEGA_CHARIZARD_X) ? "を加える" : "を加えない"} / ${MEGA_KANGASKHAN} ${added.includes(MEGA_KANGASKHAN) ? "を加える" : "を加えない"}`;
        }
      );
      expectEverySeed(
        outcomes,
        `${MEGA_CHARIZARD_X} を加える / ${MEGA_KANGASKHAN} を加えない`
      );
    },
    TIMEOUT_MS
  );

  test(
    "場のポケモンが 1 匹だけで手札にポケパッドがあれば、ポケパッドでポケモンを加えてベンチに出す",
    () => {
      // 計測の履歴で見つけた誤り(2026-12-02)。場のポケモンがいなくなると負ける。ポケパッド(050743)は
      // ルールを持たないポケモンを 1 枚加える
      const outcomes = probeScene(
        {
          active: { name: CHARMANDER },
          bench: [],
          hand: [
            "エネルギー回収",
            FIRE,
            FIRE,
            FIRE,
            POKE_PAD,
            CYCLONE,
            JAMMING_TOWER,
          ],
          opponentTurnCount: 1,
          turn: 1,
          wentFirst: false,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const used = listEventTexts(state).some((event) =>
            event.includes(`${POKE_PAD} を使う`)
          );
          return `${used ? "使う" : "使わない"} / ベンチ ${state.bench.length} 匹`;
        }
      );
      expectEverySeed(outcomes, "使う / ベンチ 1 匹");
    },
    TIMEOUT_MS
  );
});

describe("最初の番", () => {
  test(
    "進化させたいヒトカゲをバトル場に置かず、ラティアスex をバトル場に出す。手札のエネルギーは誰にもつけない",
    () => {
      // 開発責任者の指摘(2026-12-02)。ヒトカゲは HP 80 で、エネルギーがついていなければにげるエネルギーが 0
      // (048351)。ラティアスex は HP 210(046248)。エネルギーは、オドリドリex の特性(048358)で後からつけられる
      const outcomes = probeScene(
        {
          active: { name: CHARMANDER },
          bench: [],
          hand: [
            MEGA_CHARIZARD_X,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            "スペシャルレッドカード",
            LATIAS,
          ],
          opponentTurnCount: 0,
          turn: 1,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const attached = listEventTexts(state).filter((event) =>
            event.startsWith("エネルギー ")
          );
          return `バトル場 ${state.active?.name} / エネルギー ${attached.length} 枚`;
        }
      );
      expectEverySeed(outcomes, `バトル場 ${LATIAS} / エネルギー 0 枚`);
    },
    TIMEOUT_MS
  );

  test(
    "手札にヒトカゲがあれば、ベンチに出す",
    () => {
      // 計測の履歴で見つけた誤り(2026-12-02)。場に出た番は進化できない(docs/pokemon-tcg/basic-rules.md 77 行)
      // ので、出すのが 1 番遅れると、メガリザードンも 1 番遅れる
      const outcomes = probeScene(
        {
          active: { name: MEOWTH },
          bench: [],
          hand: [
            POKE_PAD,
            MEGA_CHARIZARD_X,
            JAMMING_TOWER,
            CHARMELEON,
            FIRE,
            TALONFLAME,
            CHARMANDER,
          ],
          opponentTurnCount: 0,
          turn: 1,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return listEventTexts(state).some((event) =>
            event.startsWith(`${CHARMANDER} をベンチに出す`)
          )
            ? "出す"
            : "出さない";
        }
      );
      expectEverySeed(outcomes, "出す");
    },
    TIMEOUT_MS
  );
});

describe("きぜつした後にバトル場に出すポケモン", () => {
  const afterKnockOut = {
    discard: ["ボスの指令", ORICORIO],
    hand: ["ふしぎなアメ", "エネルギー回収"],
    opponentPrizesLeft: 4,
    turn: 3,
    turnOwner: "opponent",
    wentFirst: false,
  } as const;

  test(
    "進化の系統が 1 匹だけなら、そのリザードをバトル場に出さない",
    () => {
      // 開発責任者の指摘(2026-12-02)。リザード(049481)がきぜつすると、メガリザードンに進化できるポケモンがいなくなる
      const outcomes = probeScene(
        {
          ...afterKnockOut,
          bench: [
            { damage: 200, energies: [FIRE], name: LATIAS },
            {
              energies: [FIRE, FIRE],
              name: CHARMELEON,
              underneath: [CHARMANDER],
            },
          ],
          opponentTurnCount: 4,
        },
        promote
      );
      expectEverySeed(outcomes, LATIAS);
    },
    TIMEOUT_MS
  );

  test(
    "ヒトカゲが 3 匹いて攻撃役は 2 匹ぶんなら、余る 1 匹をバトル場に出す",
    () => {
      // 開発責任者の指摘(2026-12-02)。余るヒトカゲは、きぜつしても取られるサイドが 1 枚で済む
      const outcomes = probeScene(
        {
          ...afterKnockOut,
          bench: [
            { name: CHARMANDER },
            { name: CHARMANDER },
            { name: CHARMANDER },
            { damage: 100, name: LATIAS },
          ],
          opponentTurnCount: 3,
        },
        promote
      );
      expectEverySeed(outcomes, CHARMANDER);
    },
    TIMEOUT_MS
  );

  test(
    "ヒトカゲが 2 匹で攻撃役も 2 匹ぶん要るなら、ヒトカゲをバトル場に出さない",
    () => {
      const outcomes = probeScene(
        {
          ...afterKnockOut,
          bench: [
            { name: CHARMANDER },
            { name: CHARMANDER },
            { damage: 100, name: LATIAS },
          ],
          opponentTurnCount: 3,
        },
        promote
      );
      expectEverySeed(outcomes, LATIAS);
    },
    TIMEOUT_MS
  );

  test(
    "次の相手の攻撃で残るポケモンがいれば、それをバトル場に出す",
    () => {
      // 計測の履歴で見つけた誤り(2026-12-02)。次の相手の攻撃は 200 ダメージ。ファイアローex は HP 280(050400)で
      // 残り、オドリドリex は HP 190(048358)できぜつする
      const outcomes = probeScene(
        {
          bench: [
            { name: CHARMANDER },
            { name: TALONFLAME },
            { name: ORICORIO },
          ],
          discard: [CYCLONE],
          hand: [MEGA_KANGASKHAN, CHARMELEON, MEGA_CHARIZARD_X, FIRE],
          opponentTurnCount: 2,
          turn: 2,
          turnOwner: "opponent",
          wentFirst: false,
        },
        promote
      );
      expectEverySeed(outcomes, TALONFLAME);
    },
    TIMEOUT_MS
  );
});

describe("攻撃役のエネルギーと攻撃", () => {
  const lateDiscard = [
    "ふしぎなアメ",
    "ひふきやろう",
    TALONFLAME,
    IGNITION,
    FIRE,
    FIRE,
    FIRE,
  ];

  test(
    "手札に炎エネルギーがあり、ベンチにメガリザードンがいれば、エキサイトターボでつけてからバトル場に出す",
    () => {
      // 計測の履歴で見つけた誤り(2026-12-02)。エキサイトターボ(048358)は、手札の基本炎エネルギーをベンチの
      // 炎ポケモンに何回でもつけられる。手札に抱えたまま番を終えない
      const outcomes = probeScene(
        {
          active: { name: MEGA_KANGASKHAN },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasUsedSupporter = true;
          },
          bench: [
            { name: LATIAS },
            { name: ORICORIO },
            {
              energies: [FIRE],
              name: MEGA_CHARIZARD_X,
              underneath: [CHARMANDER],
            },
            { name: MEGA_CHARIZARD_Y, underneath: [CHARMANDER] },
          ],
          discard: [
            "ふしぎなアメ",
            "ふしぎなアメ",
            "ひふきやろう",
            TALONFLAME,
            IGNITION,
            IGNITION,
            "ヒカリ",
          ],
          hand: [FIRE, FIRE, FIRE, FIRE, FIRE, FIRE, FIRE],
          knowsPrizeContents: true,
          opponentPrizesLeft: 4,
          opponentTurnCount: 3,
          ownPrizesLeft: 4,
          stadium: JAMMING_TOWER,
          turn: 4,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const turboCount = listEventTexts(state).filter((event) =>
            event.includes("エキサイトターボ を使う")
          ).length;
          return `${turboCount >= 2 ? "2 回以上使う" : `${turboCount} 回`} / バトル場 ${state.active?.name}`;
        }
      );
      expectEverySeed(outcomes, `2 回以上使う / バトル場 ${MEGA_CHARIZARD_X}`);
    },
    TIMEOUT_MS
  );

  test(
    "ポケモン回収サイクロンでは、次の相手の攻撃できぜつする、傷んだバトル場の攻撃役を戻す",
    () => {
      // 開発責任者の指摘(2026-12-02)。メガリザードンXex は HP 360(048353)で、ダメージ 300 のまま次の攻撃
      // (300)を受けるときぜつし、サイドを 3 枚取られる。手札に戻せばダメージが消える。この番には取り切れない
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMANDER],
          },
          bench: [
            { name: CHARMANDER },
            { name: LATIAS },
            { damage: 100, name: MEOWTH },
            { name: TALONFLAME },
            { damage: 200, name: MEGA_KANGASKHAN },
          ],
          discard: [
            POKE_PAD,
            "リーリエの決心",
            "ハイパーボール",
            "ボスの指令",
            "夜のタンカ",
            CYANO,
            CYANO,
            IGNITION,
            TALONFLAME,
            "ふしぎなアメ",
            "トウコ",
            FIRE,
            FIRE,
            FIRE,
          ],
          hand: [
            "ひふきやろう",
            "ヒカリ",
            MEGA_KANGASKHAN,
            MEGA_KANGASKHAN,
            "ボスの指令",
            ORICORIO,
            ORICORIO,
            CYCLONE,
            "ハイパーボール",
            "ハイパーボール",
            FIRE,
            FIRE,
            POKE_PAD,
            MEGA_CHARIZARD_X,
            IGNITION,
            "エネルギー回収",
          ],
          knowsPrizeContents: true,
          opponentPrizesLeft: 4,
          opponentTurnCount: 5,
          ownPrizesLeft: 3,
          prizes: ["トウコ", MEGA_CHARIZARD_Y],
          stadium: JAMMING_TOWER,
          turn: 6,
          wentFirst: true,
        },
        (state, policy) => {
          policy.performTurnAction(
            { choices: policy, state },
            { card: findInHand(state, CYCLONE), kind: "playTrainer" }
          );
          return listEventTexts(state)
            .filter((event) => event.endsWith("を手札に戻す"))
            .join("、");
        }
      );
      expectEverySeed(outcomes, `${MEGA_CHARIZARD_X} を手札に戻す`);
    },
    TIMEOUT_MS
  );

  test(
    "傷んだ攻撃役でも、この番の攻撃で残りのサイドを取り切れるなら、戻さずに攻撃する",
    () => {
      // 開発責任者の指摘(2026-12-02)。残りのサイドは 2 枚。インフェルノX(048353)は炎エネルギー 2 枚の
      // トラッシュで 180 ダメージになり、取り切れる
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            energies: [FIRE, FIRE],
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMANDER],
          },
          bench: [
            { name: LATIAS },
            { name: ORICORIO },
            { damage: 200, name: MEGA_KANGASKHAN },
          ],
          discard: lateDiscard,
          hand: [CYCLONE, "ボスの指令", MEGA_KANGASKHAN, "ヒカリ"],
          knowsPrizeContents: true,
          opponentPrizesLeft: 1,
          opponentTurnCount: 6,
          ownPrizesLeft: 2,
          stadium: JAMMING_TOWER,
          turn: 7,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const returned = listEventTexts(state).some((event) =>
            event.endsWith("を手札に戻す")
          );
          const attack = policy.chooseAttack(context);
          return `${returned ? "戻す" : "戻さない"} / ワザ ${attack?.attack.name}`;
        }
      );
      expectEverySeed(outcomes, "戻さない / ワザ インフェルノX");
    },
    TIMEOUT_MS
  );

  test(
    "バトルポケモンがにげられなくても、ポケモンいれかえで攻撃役をバトル場に出して取り切る",
    () => {
      // 開発責任者の指摘(2026-12-02)。ベンチのメガリザードンXex にエネルギーをつけ、ポケモンいれかえ(050744)で
      // バトル場に出して、インフェルノX で残りのサイド 2 枚を取り切る
      const outcomes = probeScene(
        {
          active: { damage: 100, name: ORICORIO },
          bench: [
            {
              damage: 300,
              energies: [FIRE],
              name: MEGA_CHARIZARD_X,
              underneath: [CHARMANDER],
            },
            { damage: 200, name: MEGA_KANGASKHAN },
          ],
          discard: [...lateDiscard, LATIAS],
          hand: ["ポケモンいれかえ", FIRE, FIRE, "ボスの指令"],
          knowsPrizeContents: true,
          opponentPrizesLeft: 1,
          opponentTurnCount: 6,
          ownPrizesLeft: 2,
          stadium: JAMMING_TOWER,
          turn: 7,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const attack = policy.chooseAttack(context);
          return `バトル場 ${state.active?.name} / ワザ ${attack?.attack.name}`;
        }
      );
      expectEverySeed(
        outcomes,
        `バトル場 ${MEGA_CHARIZARD_X} / ワザ インフェルノX`
      );
    },
    TIMEOUT_MS
  );
});

describe("先攻・試行 1 の負け(2026-12-02 の計測)で見つけた誤り", () => {
  test(
    "トウコでは、次の番にヒトカゲを進化させられるリザードを加える。まだ出せないファイアローex を加えない",
    () => {
      // トウコ(048694)は進化ポケモン 1 枚とエネルギー 1 枚を加える。手札にメガリザードンXex、ベンチにヒトカゲが
      // いるので、リザード(049481)を加えれば次の番に進化でき、その次の番にメガリザードンXex(048353)に進化できる。
      // ファイアローex の特性(050400)は、無色のメガシンカex が場にいないと使えない
      const outcomes = probeScene(
        {
          active: { energies: [FIRE], name: MEOWTH },
          bench: [{ name: CHARMANDER }],
          discard: [POKE_PAD],
          hand: [LILLIE, IGNITION, STRETCHER, FIRE, MEGA_CHARIZARD_X, TOUKO],
          knowsPrizeContents: true,
          opponentTurnCount: 1,
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const added = listEventTexts(state)
            .filter((event) => event.startsWith("山札から手札に加える: "))
            .join("、");
          return `${CHARMELEON} ${added.includes(CHARMELEON) ? "を加える" : "を加えない"} / ${TALONFLAME} ${added.includes(TALONFLAME) ? "を加える" : "を加えない"}`;
        }
      );
      expectEverySeed(
        outcomes,
        `${CHARMELEON} を加える / ${TALONFLAME} を加えない`
      );
    },
    TIMEOUT_MS
  );

  test(
    "手札のメガリザードンXex に進化できる番は、リーリエの決心で山札に戻さずに進化させる",
    () => {
      // リーリエの決心(050468)は手札をすべて山札に戻して切ってから引く。ベンチのリザードは前の番から場にいるので、
      // 手札のメガリザードンXex(048353)にこの番に進化できる(docs/pokemon-tcg/basic-rules.md 77 行)。進化させてから
      // 使えば、攻撃役を手放さずに引ける
      const outcomes = probeScene(
        {
          active: { damage: 100, energies: [FIRE], name: MEOWTH },
          bench: [{ name: CHARMELEON, underneath: [CHARMANDER] }],
          discard: [POKE_PAD, TOUKO],
          hand: [
            LILLIE,
            IGNITION,
            STRETCHER,
            FIRE,
            FIRE,
            MEGA_CHARIZARD_X,
            SWITCH,
          ],
          knowsPrizeContents: true,
          opponentTurnCount: 2,
          turn: 3,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return `${MEGA_CHARIZARD_X} ${state.countInPlay(MEGA_CHARIZARD_X)} 匹`;
        }
      );
      expectEverySeed(outcomes, `${MEGA_CHARIZARD_X} 1 匹`);
    },
    TIMEOUT_MS
  );

  test(
    "メガリザードンYex がサイドにあると分かっていても、2 匹目のヒトカゲをベンチに出す。効果の無いカードは使わない",
    () => {
      // メガリザードンXex(048353)はデッキに 2 枚あり、サイドに落ちたメガリザードンYex(049482)の代わりの攻撃役に
      // なる。場に出た番は進化できない(docs/pokemon-tcg/basic-rules.md 77 行)ので、ヒトカゲは引いた番に出す。
      // スペシャルレッドカード(050205)は、対戦風の一人回しでは何も起きない
      const outcomes = probeScene(
        {
          active: { damage: 100, energies: [FIRE], name: MEOWTH },
          afterBuild: (state) => {
            state.hasUsedSupporter = true;
          },
          bench: [{ name: CHARMANDER }],
          discard: [POKE_PAD, TOUKO, LILLIE],
          hand: [
            ORICORIO,
            SWITCH,
            FIRE,
            IGNITION,
            SWITCH,
            CHARMANDER,
            "ひふきやろう",
            RED_CARD,
          ],
          knowsPrizeContents: true,
          opponentTurnCount: 2,
          prizes: [MEGA_CHARIZARD_Y],
          turn: 3,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const events = listEventTexts(state);
          const usedRedCard = events.some((event) =>
            event.includes(`${RED_CARD} を使う`)
          );
          return `${CHARMANDER} ${state.countInPlay(CHARMANDER)} 匹 / ${ORICORIO} ${state.countInPlay(ORICORIO)} 匹 / ${RED_CARD} を${usedRedCard ? "使う" : "使わない"}`;
        }
      );
      expectEverySeed(
        outcomes,
        `${CHARMANDER} 2 匹 / ${ORICORIO} 1 匹 / ${RED_CARD} を使わない`
      );
    },
    TIMEOUT_MS
  );

  test(
    "ポケモンいれかえを、行って戻るだけの入れ替えに使わない",
    () => {
      // ポケモンいれかえ(050744)はデッキに 2 枚。この番にワザを使えるポケモンはいない。バトル場に出すポケモンを替えるなら
      // 1 枚で足りる。2 枚とも使うと、メガリザードンXex をバトル場に出すための入れ替えが残らない
      const outcomes = probeScene(
        {
          active: { name: ORICORIO },
          afterBuild: (state) => {
            state.hasUsedSupporter = true;
          },
          bench: [{ name: CHARMANDER }],
          discard: [
            POKE_PAD,
            TOUKO,
            LILLIE,
            RED_CARD,
            "ひふきやろう",
            MEOWTH,
            FIRE,
          ],
          hand: [
            SWITCH,
            SWITCH,
            IGNITION,
            IGNITION,
            CHARMANDER,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
          ],
          knowsPrizeContents: true,
          opponentPrizesLeft: 4,
          opponentTurnCount: 3,
          prizes: [MEGA_CHARIZARD_Y],
          turn: 4,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const switchCount = listEventTexts(state).filter((event) =>
            event.includes(`${SWITCH} を使う`)
          ).length;
          return `${SWITCH} ${switchCount <= 1 ? "1 枚以下" : `${switchCount} 枚`} / ${CHARMANDER} ${state.countInPlay(CHARMANDER)} 匹`;
        }
      );
      expectEverySeed(outcomes, `${SWITCH} 1 枚以下 / ${CHARMANDER} 2 匹`);
    },
    TIMEOUT_MS
  );

  test(
    "バトル場のリザードにエネルギーをつければワザを使えるなら、つけてワザを使う",
    () => {
      // リザードのヒートブラスト(049481)は炎と無色で 50 ダメージ。手札からエネルギーをつけられるのは番に 1 回
      // (docs/pokemon-tcg/basic-rules.md 72 行)で、つけずに番を終えると、その 1 回とダメージを失う
      const outcomes = probeScene(
        {
          active: {
            energies: [FIRE],
            name: CHARMELEON,
            underneath: [CHARMANDER],
          },
          bench: [],
          discard: [
            POKE_PAD,
            TOUKO,
            LILLIE,
            RED_CARD,
            "ひふきやろう",
            MEOWTH,
            ORICORIO,
            CHARMANDER,
            SWITCH,
            SWITCH,
          ],
          hand: [
            IGNITION,
            IGNITION,
            IGNITION,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
          ],
          knowsPrizeContents: true,
          opponentPrizesLeft: 1,
          opponentTurnCount: 5,
          turn: 6,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const attack = policy.chooseAttack(context);
          return `エネルギー ${state.active?.energies.length} 枚 / ワザ ${attack?.attack.name}`;
        }
      );
      expectEverySeed(outcomes, "エネルギー 2 枚 / ワザ ヒートブラスト");
    },
    TIMEOUT_MS
  );
});

describe("2026-12-02 の計測の負けを読んで見つけた誤り", () => {
  test(
    "バトル場のメガリザードンXex がワザを使えるなら、エネルギーをトラッシュしてにげずに、インフェルノX を使う",
    () => {
      // 後攻・試行 82 の 5 回目の番。メガリザードンXex(048353)はダメージを負っておらず、HP 360 で次の相手の攻撃
      // (300)を受けても残る。インフェルノX は自分の場の炎エネルギーをトラッシュした枚数で 90 ずつダメージが増える。
      // にげるエネルギーは 2 個で、にげるとワザに要るエネルギーを 2 枚とも失う
      const outcomes = probeScene(
        {
          active: {
            energies: [FIRE, FIRE],
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [
            {
              energies: [FIRE],
              name: MEGA_CHARIZARD_Y,
              underneath: [CHARMELEON, CHARMANDER],
            },
            { damage: 200, name: MEGA_KANGASKHAN },
            { name: ORICORIO },
            { damage: 100, name: LATIAS },
          ],
          discard: [
            TALONFLAME,
            TALONFLAME,
            "ヒカリ",
            "ヒカリ",
            "ハイパーボール",
            SWITCH,
            CYCLONE,
            "エネルギー回収",
            IGNITION,
            POKE_PAD,
            FIRE,
            FIRE,
          ],
          hand: [
            LILLIE,
            LILLIE,
            MEGA_CHARIZARD_X,
            CHARMANDER,
            LATIAS,
            MEOWTH,
            RED_CARD,
            FIRE,
            ORICORIO,
            STRETCHER,
          ],
          knowsPrizeContents: true,
          opponentPrizesLeft: 2,
          opponentTurnCount: 5,
          ownPrizesLeft: 4,
          turn: 5,
          wentFirst: false,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const attack = policy.chooseAttack(context);
          const discarded = listEventTexts(state).some((event) =>
            event.includes("がにげる(エネルギー ")
          );
          return `バトル場 ${state.active?.name} / ワザ ${attack?.attack.name} / エネルギーをトラッシュして${discarded ? "にげる" : "にげない"}`;
        }
      );
      expectEverySeed(
        outcomes,
        `バトル場 ${MEGA_CHARIZARD_X} / ワザ インフェルノX / エネルギーをトラッシュしてにげない`
      );
    },
    TIMEOUT_MS
  );

  test(
    "ベンチに空きが無く、加えたいポケモンも無いなら、ハイパーボールで次の番に使えるサポートをトラッシュしない",
    () => {
      // 後攻・試行 82 の 5 回目の番の終わり。ハイパーボール(050742)は手札を 2 枚トラッシュして、山札からポケモンを
      // 1 枚加える。この番はサポートとエネルギーをもう使っていて、ベンチは 5 匹で空きが無い。トウコ(048694)は
      // 次の番に進化ポケモンとエネルギーを 1 枚ずつ加えられる
      const outcomes = probeScene(
        {
          active: {
            energies: [FIRE, FIRE],
            name: MEGA_CHARIZARD_Y,
            underneath: [CHARMELEON, CHARMANDER],
          },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasUsedSupporter = true;
          },
          bench: [
            {
              energies: [FIRE],
              name: MEGA_CHARIZARD_X,
              underneath: [CHARMELEON, CHARMANDER],
            },
            { damage: 200, name: MEGA_KANGASKHAN },
            { name: ORICORIO },
            { damage: 100, name: LATIAS },
            { name: TALONFLAME },
          ],
          discard: [
            TALONFLAME,
            "ヒカリ",
            "ヒカリ",
            LILLIE,
            SWITCH,
            CYCLONE,
            "エネルギー回収",
            IGNITION,
            POKE_PAD,
            STRETCHER,
            RED_CARD,
            FIRE,
            FIRE,
          ],
          hand: [
            MEGA_CHARIZARD_X,
            "ハイパーボール",
            "ふしぎなアメ",
            IGNITION,
            TOUKO,
          ],
          knowsPrizeContents: true,
          opponentPrizesLeft: 2,
          opponentTurnCount: 5,
          ownPrizesLeft: 4,
          turn: 5,
          wentFirst: false,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const used = listEventTexts(state).some((event) =>
            event.includes("ハイパーボール を使う")
          );
          return `ハイパーボール を${used ? "使う" : "使わない"}`;
        }
      );
      expectEverySeed(outcomes, "ハイパーボール を使わない");
    },
    TIMEOUT_MS
  );

  test(
    "ヒトカゲを出すベンチの空きを、2 匹目のファイアローex やニャースex で埋めない",
    () => {
      // 先攻・試行 108 の 2 回目の番。理想の盤面の攻撃役(メガリザードンXex 048353、メガリザードンYex 049482)は
      // ヒトカゲ(048351)から進化する。ベンチは 5 匹までで(docs/pokemon-tcg/basic-rules.md「場」)、空きは 2 つ。
      // ここを埋めると、ヒトカゲを出せず、攻撃役を作れない
      const outcomes = probeScene(
        {
          active: { name: MEGA_KANGASKHAN },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasUsedSupporter = true;
          },
          bench: [
            { energies: [FIRE], name: TALONFLAME },
            { name: LATIAS },
            { name: ORICORIO },
          ],
          discard: [CYANO],
          hand: [
            LILLIE,
            CHARMELEON,
            FIRE,
            "ヒカリ",
            MEGA_CHARIZARD_X,
            TALONFLAME,
            MEOWTH,
            "エネルギー回収",
          ],
          opponentTurnCount: 1,
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return `${TALONFLAME} ${state.countInPlay(TALONFLAME)} 匹 / ${MEOWTH} ${state.countInPlay(MEOWTH)} 匹`;
        }
      );
      expectEverySeed(outcomes, `${TALONFLAME} 1 匹 / ${MEOWTH} 0 匹`);
    },
    TIMEOUT_MS
  );

  test(
    "バトル場の攻撃役がワザを使えるなら、次の相手の攻撃できぜつするとしても、ワザを使わずにベンチに下げない",
    () => {
      // 先攻・試行 108 の 4 回目の番。ファイアローex(050400)は HP 280 でダメージ 200。かぎづめハントは無色 2 個で
      // 150 ダメージ。下げても、替わりにバトル場に出たポケモンがきぜつして相手が取るサイドは変わらず、この番のワザを失う
      const outcomes = probeScene(
        {
          active: {
            damage: 200,
            energies: [FIRE, FIRE, FIRE],
            name: TALONFLAME,
          },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasUsedSupporter = true;
          },
          bench: [
            { name: LATIAS },
            { name: ORICORIO },
            { name: TALONFLAME },
            { name: MEOWTH },
            { damage: 100, name: MEGA_KANGASKHAN },
          ],
          discard: [CYANO, CYANO, "ヒカリ"],
          hand: [
            LILLIE,
            CHARMELEON,
            CHARMELEON,
            MEGA_CHARIZARD_X,
            MEGA_CHARIZARD_X,
            "エネルギー回収",
            "ボスの指令",
            "ふしぎなアメ",
            MEGA_KANGASKHAN,
            MEGA_KANGASKHAN,
            CHARMANDER,
            LATIAS,
            TOUKO,
            ORICORIO,
          ],
          opponentTurnCount: 3,
          ownPrizesLeft: 5,
          turn: 4,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const attack = policy.chooseAttack(context);
          return `バトル場 ${state.active?.name} / ワザ ${attack?.attack.name}`;
        }
      );
      expectEverySeed(outcomes, `バトル場 ${TALONFLAME} / ワザ かぎづめハント`);
    },
    TIMEOUT_MS
  );

  test(
    "場のポケモンが 1 匹だけで手札にヒトカゲがあれば、リーリエの決心で山札に戻す前にベンチに出す",
    () => {
      // 後攻・試行 150 の最初の番。場のポケモンがいなくなると負ける(docs/pokemon-tcg/basic-rules.md「きぜつと勝敗」)。
      // リーリエの決心(050468)は手札をすべて山札に戻す。先にヒトカゲをベンチに出しても、引く枚数は変わらない
      const outcomes = probeScene(
        {
          active: { name: CHARMANDER },
          bench: [],
          hand: [
            IGNITION,
            MEGA_CHARIZARD_X,
            LILLIE,
            FIRE,
            FIRE,
            TOUKO,
            CHARMANDER,
          ],
          opponentTurnCount: 1,
          turn: 1,
          wentFirst: false,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return state.countInPlay(CHARMANDER) >= 2
            ? `${CHARMANDER} 2 匹以上`
            : `${CHARMANDER} 1 匹`;
        }
      );
      expectEverySeed(outcomes, `${CHARMANDER} 2 匹以上`);
    },
    TIMEOUT_MS
  );

  test(
    "次の番に場に出る攻撃役のエネルギーが手札に無ければ、かぎづめハントでエネルギーを払う手段を加える",
    () => {
      // 先攻・試行 108 の 5 回目の番のワザ。ヒトカゲ(048351)がベンチにいて、手札にメガリザードンXex(048353)と
      // ふしぎなアメ(050423)があり、次の番に進化できる。インフェルノX は炎 2 個で、手札にエネルギーは無い。
      // かぎづめハント(050400)は山札から好きなカードを 2 枚まで加える。ここでエネルギーを加えないと、次の番に
      // メガリザードンXex を出してもワザを使えない。基本炎エネルギー 2 枚でも、山札から基本炎エネルギーを 7 枚まで
      // 加えるひふきやろう(048418)でも払える(手札からの 1 枚と、オドリドリex 048358 のエキサイトターボでつける)
      const outcomes = probeScene(
        {
          active: { energies: [FIRE, IGNITION], name: TALONFLAME },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasUsedSupporter = true;
          },
          bench: [
            { name: LATIAS },
            { name: ORICORIO },
            { damage: 200, energies: [FIRE, FIRE], name: TALONFLAME },
            { damage: 100, name: MEGA_KANGASKHAN },
            { name: CHARMANDER },
          ],
          discard: [CYANO, CYANO, "ヒカリ", MEOWTH, TOUKO],
          hand: [
            LILLIE,
            CHARMELEON,
            CHARMELEON,
            MEGA_CHARIZARD_X,
            MEGA_CHARIZARD_X,
            "エネルギー回収",
            "ボスの指令",
            "ボスの指令",
            "ふしぎなアメ",
            MEGA_KANGASKHAN,
            MEGA_KANGASKHAN,
            LATIAS,
            ORICORIO,
          ],
          opponentPrizesLeft: 4,
          opponentTurnCount: 4,
          ownPrizesLeft: 5,
          turn: 5,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const attack = policy.chooseAttack(context);
          if (attack === undefined) {
            return "ワザを使わない";
          }
          const handBefore = new Set(state.hand);
          useAttack(context, attack);
          const gained = state.hand
            .filter((card) => !handBefore.has(card))
            .map((card) => card.name)
            .sort();
          const paysNextTurn =
            gained.includes("ひふきやろう") ||
            gained.filter((name) => name === FIRE).length === 2;
          return paysNextTurn
            ? `${attack.attack.name}: 次の番に払える`
            : `${attack.attack.name}: ${gained.join("、")}`;
        }
      );
      expectEverySeed(outcomes, "かぎづめハント: 次の番に払える");
    },
    TIMEOUT_MS
  );

  test(
    "場にヒトカゲがいなければ、バトル場に出すときぜつするメガガルーラex より先に、ハイパーボールでヒトカゲを加える",
    () => {
      // 後攻・試行 22 の 3 回目の番。次の相手の攻撃は 300 ダメージで、メガガルーラex(047847)は HP 300。バトル場に出すと
      // きぜつして、相手はサイドを 3 枚取る。攻撃役(048353、049482)はヒトカゲ(048351)から進化し、場に出した番には
      // 進化できない(docs/pokemon-tcg/basic-rules.md「進化」)。ハイパーボール(050742)は、ヒトカゲを加えるのに使う
      const outcomes = probeScene(
        {
          active: { damage: 200, name: LATIAS },
          bench: [{ damage: 100, name: ORICORIO }],
          discard: [TOUKO, SWITCH],
          hand: [
            FIRE,
            MEGA_CHARIZARD_X,
            MEGA_CHARIZARD_X,
            "バトルコロシアム",
            MEGA_CHARIZARD_Y,
            IGNITION,
            "ハイパーボール",
          ],
          opponentTurnCount: 3,
          stadium: JAMMING_TOWER,
          turn: 3,
          wentFirst: false,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const charmanderOnBench = state.bench.some(
            ({ name }) => name === CHARMANDER
          );
          const kangaskhanInActive = state.active?.name === MEGA_KANGASKHAN;
          return `${CHARMANDER}がベンチに${charmanderOnBench ? "いる" : "いない"} / ${MEGA_KANGASKHAN}をバトル場に${kangaskhanInActive ? "出す" : "出さない"}`;
        }
      );
      expectEverySeed(
        outcomes,
        `${CHARMANDER}がベンチにいる / ${MEGA_KANGASKHAN}をバトル場に出さない`
      );
    },
    TIMEOUT_MS
  );
});

describe("2026-12-03 の計測の負けを読んで見つけた誤り", () => {
  test(
    "ワザを使えない番は、きぜつでサイドを 3 枚取られるバトルポケモンを、ポケモンいれかえでベンチに下げる",
    () => {
      // 先攻・試行 68 の 5 回目の番。次の相手の攻撃は 300 ダメージで、場の 3 匹はどれもきぜつする(メガリザードンXex
      // 048353 は HP 360、オドリドリex 048358 は HP 190、ラティアスex 046248 は HP 210)。取られるサイドは、メガシンカex
      // が 3 枚、ポケモンex が 2 枚。メガリザードンXex はエネルギーが無く、にげられない(にげるエネルギー 2)。手札の
      // ポケモンいれかえで下げれば、取られるサイドは 2 枚で済み、場に 1 匹だけの攻撃役も残る
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [
            { damage: 100, name: ORICORIO },
            { damage: 200, name: LATIAS },
          ],
          discard: [FIRE, FIRE, FIRE, FIRE],
          hand: [
            TALONFLAME,
            TALONFLAME,
            RED_CARD,
            SWITCH,
            MEGA_CHARIZARD_Y,
            IGNITION,
          ],
          opponentTurnCount: 4,
          ownPrizesLeft: 3,
          turn: 5,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return state.active?.name === MEGA_CHARIZARD_X
            ? `${MEGA_CHARIZARD_X}をバトル場に残す`
            : `${MEGA_CHARIZARD_X}を下げる`;
        }
      );
      expectEverySeed(outcomes, `${MEGA_CHARIZARD_X}を下げる`);
    },
    TIMEOUT_MS
  );

  test(
    "次の番に手札のリザードへ進化するベンチのヒトカゲには、1 回目の番から手札の炎エネルギーをつける",
    () => {
      // 先攻・試行 85 の 1 回目の番。ヒトカゲ(048351)の特性 みがる は、エネルギーがついていない間だけ、にげるエネルギーを
      // 無くす。次の相手の攻撃は 0 ダメージで、バトルポケモンは残るので、ベンチのヒトカゲは次の番にベンチのままリザード
      // (049481)に進化し、特性は無くなる。手札からエネルギーをつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md
      // 72 行)で、つけずに番を終えると、その 1 回を失う
      const outcomes = probeScene(
        {
          active: { name: CHARMANDER },
          bench: [{ name: CHARMANDER }],
          hand: [FIRE, FIRE, FIRE, TALONFLAME, CHARMELEON, "エネルギー回収"],
          opponentTurnCount: 0,
          turn: 1,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          if (state.bench.some(({ energies }) => energies.length > 0)) {
            return `ベンチの${CHARMANDER}につける`;
          }
          return (state.active?.energies.length ?? 0) > 0
            ? `バトル場の${CHARMANDER}につける`
            : "つけない";
        }
      );
      expectEverySeed(outcomes, `ベンチの${CHARMANDER}につける`);
    },
    TIMEOUT_MS
  );

  test(
    "次の相手の攻撃で、進化させてもきぜつするバトルポケモンは進化させず、ポケパッドでは 3 匹目のヒトカゲを加える",
    () => {
      // 先攻・試行 188 の 2 回目の番。次の相手の攻撃は 100 ダメージで、バトル場のヒトカゲ(048351、HP 80)は、リザード
      // (049481、HP 100)に進化させてもきぜつする。進化させると、リザードを 1 枚失うだけになる。ポケパッド(050743)は
      // ルールを持たないポケモンを 1 枚加える。リザードは手札の 1 枚でベンチのヒトカゲを進化させられるので、3 匹目の
      // ヒトカゲを加えてベンチに出す(バトルポケモンがきぜつした後も、場に 2 匹残る)。3 匹目のヒトカゲがサイドに
      // あると加えられないので、サイドの 6 枚を決めておく
      const outcomes = probeScene(
        {
          active: { name: CHARMANDER },
          bench: [{ name: CHARMANDER }],
          discard: [POKE_PAD],
          hand: [
            MEGA_CHARIZARD_Y,
            "ボスの指令",
            "ボスの指令",
            FIRE,
            FIRE,
            CHARMELEON,
            POKE_PAD,
          ],
          opponentTurnCount: 1,
          prizes: [
            FIRE,
            FIRE,
            FIRE,
            IGNITION,
            "エネルギー回収",
            "ハイパーボール",
          ],
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const names = state.bench.map(({ name }) => name).sort();
          return `バトル場 ${state.active?.name} / ベンチ ${names.join("、")}`;
        }
      );
      expectEverySeed(
        outcomes,
        `バトル場 ${CHARMANDER} / ベンチ ${[CHARMANDER, CHARMELEON].sort().join("、")}`
      );
    },
    TIMEOUT_MS
  );

  test(
    "次の番にふしぎなアメで進化するバトル場のヒトカゲには、1 回目の番に手札の炎エネルギーをつける",
    () => {
      // 先攻・試行 210 の 1 回目の番。場はヒトカゲ(048351)1 匹で、手札にふしぎなアメ(050423)とメガリザードンYex
      // (049482)がある。次の相手の攻撃は 0 ダメージで、ヒトカゲは次の番に進化する(進化すると特性 みがる は無くなる)。
      // プロージョンY は炎炎無で、手札からつけられるのは番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)なので、
      // 1 回目の番につければ、ワザを 1 回の番ぶん早く使える
      const outcomes = probeScene(
        {
          active: { name: CHARMANDER },
          bench: [],
          hand: [
            JAMMING_TOWER,
            SWITCH,
            "ふしぎなアメ",
            "ひふきやろう",
            MEGA_CHARIZARD_Y,
            FIRE,
            RED_CARD,
          ],
          opponentTurnCount: 0,
          turn: 1,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return (state.active?.energies.length ?? 0) > 0
            ? `${CHARMANDER}につける`
            : "つけない";
        }
      );
      expectEverySeed(outcomes, `${CHARMANDER}につける`);
    },
    TIMEOUT_MS
  );
  test(
    "使えるサポートのヒカリを、ハイパーボールでトラッシュせずに使う",
    () => {
      // 先攻・試行 23 の 3 回目の番。ヒカリ(050428)は、山札からたねポケモン、1 進化ポケモン、2 進化ポケモンを 1 枚ずつ
      // 手札に加えるサポート。場にヒトカゲはいなく、手札にほかのサポートは無い。サポートは番に 1 枚使える
      // (docs/pokemon-tcg/basic-rules.md 75 行)ので、ハイパーボール(050742。手札を 2 枚トラッシュ)でヒカリを
      // トラッシュすると、ヒトカゲとメガリザードンYex を加える手を、使わずに手放す
      const outcomes = probeScene(
        {
          active: { damage: 100, name: TALONFLAME },
          bench: [{ name: MEGA_KANGASKHAN }, { name: ORICORIO }],
          discard: [
            "ひふきやろう",
            RED_CARD,
            HYPER_BALL,
            TOUKO,
            FIRE,
            IGNITION,
          ],
          hand: [
            MEGA_CHARIZARD_X,
            FIRE,
            FIRE,
            CHARMELEON,
            HIKARI,
            IGNITION,
            POKE_PAD,
            HYPER_BALL,
          ],
          opponentTurnCount: 2,
          ownPrizesLeft: 5,
          turn: 3,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          if (
            listEventTexts(state).some((text) =>
              text.includes(`サポート ${HIKARI} を使う`)
            )
          ) {
            return `${HIKARI}を使う`;
          }
          return state.hand.some(({ name }) => name === HIKARI)
            ? `${HIKARI}を手札に残す`
            : `${HIKARI}を使わずに手放す`;
        }
      );
      expectEverySeed(outcomes, `${HIKARI}を使う`);
    },
    TIMEOUT_MS
  );

  test(
    "ワザを使えない番は、きぜつでサイドを 3 枚取られるバトルポケモンに、手札のエネルギーをつけてにげさせる",
    () => {
      // 先攻・試行 23 の 6 回目の番。自分のサイドは残り 1 枚、相手は残り 4 枚。次の相手の攻撃は 300 ダメージで、
      // バトル場のメガリザードンXex(048353。HP 360、にげるエネルギー 2)はダメージ 300 を受けていて、きぜつすると
      // サイドを 3 枚取られる。手札のエネルギーは基本炎エネルギー 1 枚とイグニッションエネルギー(049452。2 進化ポケモンに
      // ついていれば無色 3 個ぶん)で、この番にワザを使える攻撃役は作れない(インフェルノX は炎炎、プロージョンY と
      // ほのおのつばさは炎炎無)。イグニッションエネルギーをつけてにげ、ダメージの無いメガリザードンYex(049482。HP 360)
      // をバトル場に出せば、次の相手の攻撃でどのポケモンもきぜつせず、メガリザードンXex も場に残る。基本炎エネルギーは、
      // オドリドリex(048358)のエキサイトターボでベンチの炎ポケモンにつけられるので、手札からつける 1 回
      // (docs/pokemon-tcg/basic-rules.md 72 行)をイグニッションエネルギーに使える
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [
            { name: ORICORIO },
            { name: LATIAS },
            { name: MEGA_CHARIZARD_Y, underneath: [CHARMANDER] },
            { damage: 200, name: MEGA_KANGASKHAN },
          ],
          discard: [
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            TALONFLAME,
            IGNITION,
            "ひふきやろう",
            RED_CARD,
            HYPER_BALL,
            HYPER_BALL,
            TOUKO,
            POKE_PAD,
            HIKARI,
            RARE_CANDY,
          ],
          hand: [
            IGNITION,
            BOSS,
            CHARMELEON,
            CHARMANDER,
            FIRE,
            RARE_CANDY,
            LATIAS,
          ],
          opponentPrizesLeft: 4,
          opponentTurnCount: 5,
          ownPrizesLeft: 1,
          turn: 6,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          advanceBattleStyleSoloPlay(
            { choices: policy, state },
            policy,
            "ownTurnAttack",
            "ownTurnStart"
          );
          return `相手のサイドの残り ${state.opponentRemainingPrizeCount} 枚`;
        }
      );
      expectEverySeed(outcomes, "相手のサイドの残り 4 枚");
    },
    TIMEOUT_MS
  );
  test(
    "ヒカリでは、進化させるヒトカゲを加え、次の番にワザに使う炎エネルギーを、エキサイトターボで使い切らない",
    () => {
      // 先攻・試行 58 の 2 回目の番。場はメガリザードンXex(048353。インフェルノX は炎炎)1 匹で、炎エネルギーが 1 枚
      // ついていて、この番はもう手札からエネルギーをつけた。手札の炎エネルギー 1 枚は、次の番に手札からつければ
      // (docs/pokemon-tcg/basic-rules.md 72 行)インフェルノX を使える。オドリドリex(048358)のエキサイトターボは
      // ベンチの炎ポケモンにしかつけられず、使うと、次の番にワザを使えなくなる。
      // ヒカリ(050428)で加えるリザード(049481)とメガリザードンYex(049482)は、ヒトカゲ(048351)が場にいないと
      // 出せない。場に出た番には進化できない(同 77 行)ので、ヒトカゲを加えるのが 1 回の番遅れると、2 匹目の攻撃役も
      // 1 回の番遅れる
      const outcomes = probeScene(
        {
          active: {
            energies: [FIRE],
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMANDER],
          },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
          },
          bench: [],
          discard: [RARE_CANDY],
          hand: [HIKARI, "バトルコロシアム", BOSS, FIRE],
          opponentTurnCount: 1,
          // ヒトカゲの残り 2 枚がサイドに無い局面にする
          prizes: [FIRE, FIRE, IGNITION, POKE_PAD, TOUKO, RED_CARD],
          stadium: JAMMING_TOWER,
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const benched = state.bench.some(({ name }) => name === CHARMANDER);
          const keepsFire = state.hand.some(({ name }) => name === FIRE);
          return `${CHARMANDER}を${benched ? "出す" : "出さない"} / ${FIRE}を${keepsFire ? "手札に残す" : "使い切る"}`;
        }
      );
      expectEverySeed(outcomes, `${CHARMANDER}を出す / ${FIRE}を手札に残す`);
    },
    TIMEOUT_MS
  );
  test(
    "きぜつするまでにワザに使える枚数を超える炎エネルギーは、エキサイトターボでつけずに手札に残す",
    () => {
      // 先攻・試行 133 の 3 回目の番。ひふきやろう(048418)で炎エネルギーを 7 枚加えた後。メガリザードンYex(049482。
      // HP 360)のプロージョンY(炎炎無)は、使うたびに自分のエネルギーを 3 枚トラッシュする。相手の 3 回目の攻撃は
      // 200 ダメージ、4 回目は 300 ダメージ(battle-style-solo-play-rules.ts)で、メガリザードンYex がワザを使えるのは
      // この番と次の番の 2 回。使えるエネルギーは 6 枚で、それを超えてつけた分は、きぜつで失う。場には、ほかに
      // エキサイトターボ(048358)でつけられる攻撃役がいない
      const outcomes = probeScene(
        {
          active: { damage: 100, name: MEGA_KANGASKHAN },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasUsedSupporter = true;
          },
          bench: [
            { name: LATIAS },
            {
              energies: [FIRE, FIRE, FIRE],
              name: MEGA_CHARIZARD_Y,
              underneath: [CHARMANDER],
            },
            { name: ORICORIO },
            { name: TALONFLAME },
          ],
          discard: [HIKARI, RARE_CANDY, "ひふきやろう"],
          hand: [
            "バトルコロシアム",
            BOSS,
            RARE_CANDY,
            CHARMELEON,
            MEGA_CHARIZARD_X,
            LILLIE,
            TALONFLAME,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
          ],
          opponentTurnCount: 2,
          turn: 3,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const attacker = state
            .listPokemonInPlay()
            .find(({ name }) => name === MEGA_CHARIZARD_Y);
          const held = state.hand.filter(({ name }) => name === FIRE).length;
          return `${MEGA_CHARIZARD_Y}のエネルギー ${attacker?.energies.length} 枚 / 手札の${FIRE} ${held} 枚`;
        }
      );
      expectEverySeed(
        outcomes,
        `${MEGA_CHARIZARD_Y}のエネルギー 6 枚 / 手札の${FIRE} 4 枚`
      );
    },
    TIMEOUT_MS
  );

  test(
    "場のポケモンが 1 匹だけで、手札に出せるポケモンが無い番は、山札から加えるサポートを使って山札を減らす",
    () => {
      // 先攻・試行 167 の 2 回目の番。場はオドリドリex(048358、HP 190)だけで、相手の 2 回目と 3 回目の攻撃
      // (100 と 200 ダメージ。battle-style-solo-play-rules.ts)できぜつし、場のポケモンがいなくなって負ける
      // (docs/pokemon-tcg/basic-rules.md 98 行)。ひふきやろう(048418)は山札から基本炎エネルギーを 7 枚まで加える。
      // 使っても手放すものは無く、山札が減るぶん、次の番にたねポケモンを引く見込みが上がる
      const outcomes = probeScene(
        {
          active: { name: ORICORIO },
          bench: [],
          hand: [
            FIRE,
            FIRE,
            FIRE,
            TALONFLAME,
            FIRE_BREATHER,
            RARE_CANDY,
            "エネルギー回収",
          ],
          opponentTurnCount: 1,
          stadium: JAMMING_TOWER,
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          return listEventTexts(state).some((event) =>
            event.includes(`${FIRE_BREATHER} を使う`)
          )
            ? `${FIRE_BREATHER}を使う`
            : `${FIRE_BREATHER}を使わない`;
        }
      );
      expectEverySeed(outcomes, `${FIRE_BREATHER}を使う`);
    },
    TIMEOUT_MS
  );

  test(
    "あと 1 枚でワザを使える攻撃役につける手札の炎エネルギーを、ハイパーボールのコストでトラッシュしない",
    () => {
      // 先攻・試行 168 の 3 回目の番。メガリザードンXex(048353)のインフェルノX は炎炎で使える。リザードには炎
      // エネルギーが 1 枚ついている。手札の炎エネルギーは 1 枚で、ハイパーボール(050742)を使うと、ほかの手札 2 枚
      // (ファイアローex とその炎エネルギー)をトラッシュする。手札からつけられるのは番に 1 回
      // (docs/pokemon-tcg/basic-rules.md 72 行)で、つけずに番を終えると、次の番にワザを使えない
      const outcomes = probeScene(
        {
          active: { damage: 100, name: MEOWTH },
          bench: [
            {
              energies: [FIRE],
              name: CHARMELEON,
              underneath: [CHARMANDER],
            },
            { name: CHARMANDER },
          ],
          discard: [POKE_PAD],
          hand: [MEGA_CHARIZARD_X, TALONFLAME, FIRE, HYPER_BALL],
          opponentTurnCount: 2,
          stadium: JAMMING_TOWER,
          turn: 3,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const attacker = state
            .listPokemonInPlay()
            .find(({ name }) => name === MEGA_CHARIZARD_X);
          return `${MEGA_CHARIZARD_X}のエネルギー ${attacker?.energies.length} 枚`;
        }
      );
      expectEverySeed(outcomes, `${MEGA_CHARIZARD_X}のエネルギー 2 枚`);
    },
    TIMEOUT_MS
  );

  test(
    "きぜつでサイドを 3 枚取られるバトルポケモンは、手札のポケモンいれかえで、取られるサイドの少ないポケモンと替える",
    () => {
      // 先攻・試行 187 の 6 回目の番。相手のサイドは残り 4 枚。次の相手の攻撃は 300 ダメージ
      // (battle-style-solo-play-rules.ts)で、バトル場のメガリザードンYex(049482。HP 360)はダメージ 300 を受けて
      // いて、きぜつするとサイドを 3 枚取られる。手札にエネルギーは無く、この番にワザを使える攻撃役は作れない。
      // ポケモンいれかえ(050744)でヒトカゲ(048351)をバトル場に出せば、取られるサイドは 1 枚で済む
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            energies: [FIRE],
            name: MEGA_CHARIZARD_Y,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [{ name: CHARMANDER }],
          discard: [LILLIE, CYCLONE, LATIAS],
          hand: [
            SWITCH,
            "エネルギー回収",
            "エネルギー回収",
            "バトルコロシアム",
            RED_CARD,
            ORICORIO,
          ],
          opponentPrizesLeft: 4,
          opponentTurnCount: 5,
          turn: 6,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          advanceBattleStyleSoloPlay(
            { choices: policy, state },
            policy,
            "ownTurnAttack",
            "ownTurnStart"
          );
          return `相手のサイドの残り ${state.opponentRemainingPrizeCount} 枚`;
        }
      );
      expectEverySeed(outcomes, "相手のサイドの残り 3 枚");
    },
    TIMEOUT_MS
  );

  test(
    "ワザでエネルギーをすべてトラッシュした攻撃役がきぜつする前に、エネルギー回収とエキサイトターボで次の攻撃役のワザを使う",
    () => {
      // 先攻・試行 207 の 5 回目の番。バトル場のメガリザードンYex(049482。HP 360)は、プロージョンY でエネルギーを
      // すべてトラッシュし、ダメージ 300 を受けている。次の相手の攻撃は 300 ダメージ(battle-style-solo-play-rules.ts)
      // で、きぜつするとサイドを 3 枚取られる。ベンチのリザード(049481)をメガリザードンXex(048353)に進化させ、
      // エネルギー回収でトラッシュの基本炎エネルギーを 2 枚手札に加え、手札から 1 枚(docs/pokemon-tcg/basic-rules.md
      // 72 行)とオドリドリex(048358)のエキサイトターボで 1 枚をつければ、インフェルノX(炎炎)を使える。
      // ポケモンいれかえ(050744)でバトル場に出す
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            name: MEGA_CHARIZARD_Y,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [
            { damage: 100, name: LATIAS },
            { damage: 200, name: MEGA_KANGASKHAN },
            { name: ORICORIO },
            { name: CHARMELEON, underneath: [CHARMANDER] },
            { name: TALONFLAME },
          ],
          discard: [
            TOUKO,
            STRETCHER,
            HYPER_BALL,
            HYPER_BALL,
            POKE_PAD,
            IGNITION,
            IGNITION,
            FIRE,
            FIRE,
            FIRE,
          ],
          hand: [
            MEGA_CHARIZARD_X,
            SWITCH,
            "エネルギー回収",
            RARE_CANDY,
            BOSS,
            "バトルコロシアム",
          ],
          opponentTurnCount: 4,
          ownPrizesLeft: 4,
          turn: 5,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          policy.playTurn(context);
          const attack = policy.chooseAttack(context);
          return `バトル場 ${state.active?.name} / ワザ ${attack?.attack.name}`;
        }
      );
      expectEverySeed(
        outcomes,
        `バトル場 ${MEGA_CHARIZARD_X} / ワザ インフェルノX`
      );
    },
    TIMEOUT_MS
  );

  test(
    "場のポケモンが 1 匹だけの番は、手札のニャースex をベンチに出し、ハイパーボールのコストでトラッシュしない",
    () => {
      // 先攻・試行 214 の 2 回目の番。場はオドリドリex(048358)1 匹。ニャースex(049694)は、手札からベンチに出すと、
      // おくのてキャッチで山札からサポートを 1 枚手札に加える。ハイパーボール(050742)は、手札を 2 枚トラッシュして
      // 山札からポケモンを 1 枚加える。ひふきやろう(048418)は、山札から基本炎エネルギーを 7 枚まで手札に加える
      const outcomes = probeScene(
        {
          active: { name: ORICORIO },
          bench: [],
          hand: [
            FIRE_BREATHER,
            FIRE,
            FIRE,
            MEOWTH,
            LILLIE,
            "エネルギー回収",
            HYPER_BALL,
          ],
          opponentTurnCount: 1,
          stadium: JAMMING_TOWER,
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const events = listEventTexts(state);
          const benched = events.some((event) =>
            event.startsWith(`${MEOWTH} をベンチに出す`)
          );
          const discarded = events.some(
            (event) =>
              event.startsWith("手札からトラッシュ") &&
              (event.includes(MEOWTH) || event.includes(FIRE_BREATHER))
          );
          return `ニャースex を${benched ? "出す" : "出さない"} / ニャースex とひふきやろうを${discarded ? "トラッシュする" : "トラッシュしない"}`;
        }
      );
      expectEverySeed(
        outcomes,
        "ニャースex を出す / ニャースex とひふきやろうをトラッシュしない"
      );
    },
    // 山札から加えるカードの選び方が多く、1 種あたりの時間がほかの局面より長い
    TIMEOUT_MS * 3
  );

  test(
    "バトル場でだけ使える引く特性を持つポケモンがベンチにいれば、入れ替えるカードでバトル場に出して引いてから、サポートを使う",
    () => {
      // 試し回しの手順だけで回した対戦(先攻・種 430 の 7 回目の番)の局面を、判断基準に選ばせて見つけた誤り
      // (2026-12-03)。自分のサイドの残りも相手のサイドの残りも 1 枚で、次の相手の攻撃(300 ダメージ)では、場のどの
      // ポケモンをバトル場に置いてもきぜつする(メガリザードンYex 049482 は HP 360 でダメカン 30 個、メガガルーラex
      // 047847 は HP 300 でダメカン 10 個、ファイアローex 050400 は HP 280)。勝つには、この番に 100 ダメージが要るが、
      // 手札にエネルギーが無い。メガガルーラex のおつかいダッシュは、バトル場にいれば 2 枚引ける。ラティアスex
      // (049524)のスカイラインで、たねポケモンはエネルギーなしでにげられるので、ポケモンいれかえ(050744)で
      // メガガルーラex をバトル場に出して引いた後も、バトル場に出すポケモンを選び直せる。ポケモンいれかえは、
      // リーリエの決心(050468)を使えば山札に戻るので、先に使って失うものは無い
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            name: MEGA_CHARIZARD_Y,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [
            { name: LATIAS },
            { name: ORICORIO },
            { name: CHARMANDER },
            { name: TALONFLAME },
            { damage: 100, name: MEGA_KANGASKHAN },
          ],
          discard: [
            CHARMANDER,
            CHARMELEON,
            MEGA_CHARIZARD_X,
            MEGA_KANGASKHAN,
            TALONFLAME,
            MEOWTH,
            "エネルギー回収",
            SWITCH,
            HYPER_BALL,
            POKE_PAD,
            POKE_PAD,
            CYANO,
            TOUKO,
            HIKARI,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            IGNITION,
          ],
          hand: [
            CYCLONE,
            "バトルコロシアム",
            RED_CARD,
            HYPER_BALL,
            LATIAS,
            CYANO,
            ORICORIO,
            MEGA_KANGASKHAN,
            SWITCH,
            MEGA_CHARIZARD_X,
            LILLIE,
          ],
          opponentPrizesLeft: 1,
          opponentTurnCount: 6,
          ownPrizesLeft: 1,
          turn: 7,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const events = listEventTexts(state);
          const drawIndex = events.findIndex((event) =>
            event.includes("おつかいダッシュ を使う")
          );
          const supporterIndex = events.findIndex((event) =>
            event.startsWith(`サポート ${LILLIE} を使う`)
          );
          const wastedSupporter = events.some(
            (event) => event === `${CYANO}: 山札から手札に加えたカードはない`
          );
          if (
            drawIndex < 0 ||
            (supporterIndex >= 0 && supporterIndex < drawIndex)
          ) {
            return "リーリエの決心の前に、おつかいダッシュで引かない";
          }
          return wastedSupporter
            ? "おつかいダッシュで引く / 何も加えられないシアノを使う"
            : "おつかいダッシュで引く";
        }
      );
      expectEverySeed(outcomes, "おつかいダッシュで引く");
    },
    TIMEOUT_MS * 3
  );

  test(
    "場の攻撃役のエネルギーが足りず、手札にエネルギーを加える手段が無ければ、ハイパーボールでニャースex を加え、おくのてキャッチでひふきやろうを加えて取り切る",
    () => {
      // 試し回しの手順だけで回した先攻・種 67 の 5 回目の番。自分のサイドの残りは 3 枚。メガリザードンXex(048353)の
      // インフェルノX は、場の炎エネルギーをトラッシュした枚数 × 90 ダメージで、4 枚でサイドを 3 枚取れる
      // (battle-style-solo-play-rules.ts)。手札の炎エネルギーは 1 枚で、山札に 3 枚ある。ハイパーボール(050742)は、
      // 手札を 2 枚トラッシュして山札からポケモンを 1 枚加える。ニャースex(049694)は、手札からベンチに出したとき、
      // 山札からサポートを 1 枚加える(おくのてキャッチ)。ひふきやろう(048418)は、山札から基本炎エネルギーを加える。
      // オドリドリex(048358)のエキサイトターボで、手札の基本炎エネルギーをベンチのポケモンにつけられる
      const outcomes = probeScene(
        {
          active: { damage: 100, name: MEGA_KANGASKHAN },
          afterBuild: (state) => {
            state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
          },
          bench: [
            { name: ORICORIO },
            { name: MEGA_CHARIZARD_X, underneath: [CHARMANDER] },
            { name: LATIAS },
            {
              damage: 200,
              name: MEGA_CHARIZARD_Y,
              underneath: [CHARMELEON, CHARMANDER],
            },
          ],
          discard: [
            TALONFLAME,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            MEGA_KANGASKHAN,
            CYCLONE,
            TOUKO,
            LILLIE,
            HYPER_BALL,
            RARE_CANDY,
            POKE_PAD,
            STRETCHER,
          ],
          hand: [
            HIKARI,
            BOSS,
            CHARMANDER,
            IGNITION,
            FIRE,
            SWITCH,
            SWITCH,
            ORICORIO,
            HYPER_BALL,
          ],
          knowsPrizeContents: true,
          opponentPrizesLeft: 4,
          opponentTurnCount: 4,
          ownPrizesLeft: 3,
          prizes: [JAMMING_TOWER, FIRE, IGNITION],
          turn: 5,
          wentFirst: true,
        },
        (state, policy) => {
          advanceBattleStyleSoloPlay(
            { choices: policy, state },
            policy,
            "ownTurnActions",
            "opponentTurn"
          );
          const won = state.decision?.reason === "ownPrizesTaken";
          return won ? "この番に取り切る" : "取り切らない";
        }
      );
      expectEverySeed(outcomes, "この番に取り切る");
    },
    TIMEOUT_MS * 3
  );

  test(
    "ベンチに出すポケモンをほかに加えられる番は、場に 1 匹いるメガガルーラex の 2 匹目をベンチに出さない",
    () => {
      // 試し回しの手順だけで回した先攻・種 70 の 1 回目の番。理想の盤面(recorded-ideal-boards.ts)は、バトル場の
      // メガガルーラex のほかに 5 匹(オドリドリex、ラティアスex、メガリザードンXex、メガリザードンYex、ファイアローex)を
      // 場に置く形で、ベンチは 5 匹まで(docs/pokemon-tcg/basic-rules.md「場」)なので、ベンチの空きに余りが無い。
      // ポケパッド(050424)とハイパーボール(050742)で、ベンチに出すポケモンを山札から加えられる
      const outcomes = probeScene(
        {
          active: { name: MEGA_KANGASKHAN },
          afterBuild: (state) => {
            state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
          },
          bench: [],
          hand: [
            FIRE,
            FIRE,
            STRETCHER,
            POKE_PAD,
            HYPER_BALL,
            TOUKO,
            IGNITION,
            CYANO,
            MEGA_KANGASKHAN,
          ],
          opponentTurnCount: 0,
          turn: 1,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const others = state.bench.filter(
            ({ name }) => name !== MEGA_KANGASKHAN
          ).length;
          return `ベンチのメガガルーラex ${state.bench.length - others} 匹 / ほかのポケモン ${Math.min(others, 1)} 匹以上`;
        }
      );
      expectEverySeed(
        outcomes,
        "ベンチのメガガルーラex 0 匹 / ほかのポケモン 1 匹以上"
      );
    },
    TIMEOUT_MS * 3
  );

  test(
    "手札にエネルギーが無い番は、ベンチの最後の空きを、この番にワザを使えないファイアローex ではなくニャースex に使い、次の番に取り切る",
    () => {
      // 2026-12-03 の 2 回目の計測の先攻・試行 79 の 5 回目の番。自分のサイドの残りは 2 枚で、手札に基本炎エネルギーが
      // 無い。ヒカリ(050428)でニャースex(049694)を加えてベンチに出すと、おくのてキャッチでひふきやろう(048418)を
      // 加えられる(サポートは番に 1 枚なので、使うのは次の番。docs/pokemon-tcg/basic-rules.md 75 行)。次の番に、
      // ひふきやろうで基本炎エネルギーを加え、オドリドリex(048358)のエキサイトターボでベンチのメガリザードンXex
      // (048353)につければ、インフェルノX で残りの 2 枚を取れる。ファイアローex(050400)は、この番にエネルギーが
      // 足りずワザを使えないので、先に出すとベンチの空きを失うだけになる
      const outcomes = probeScene(
        {
          active: {
            damage: 300,
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMELEON, CHARMANDER],
          },
          bench: [
            { name: LATIAS },
            { name: MEGA_CHARIZARD_Y, underneath: [CHARMELEON, CHARMANDER] },
            { name: ORICORIO },
            { name: MEGA_KANGASKHAN },
          ],
          discard: [
            SWITCH,
            RED_CARD,
            HYPER_BALL,
            HIKARI,
            TOUKO,
            TALONFLAME,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            FIRE,
            IGNITION,
          ],
          hand: [
            LILLIE,
            HIKARI,
            LATIAS,
            IGNITION,
            ORICORIO,
            MEGA_CHARIZARD_X,
            TALONFLAME,
            RARE_CANDY,
            BOSS,
          ],
          opponentPrizesLeft: 4,
          opponentTurnCount: 4,
          ownPrizesLeft: 2,
          prizes: [JAMMING_TOWER, CYCLONE],
          turn: 5,
          wentFirst: true,
        },
        (state, policy) => {
          const context = { choices: policy, state };
          advanceBattleStyleSoloPlay(
            context,
            policy,
            "ownTurnActions",
            "opponentTurn"
          );
          advanceBattleStyleSoloPlay(
            context,
            policy,
            "opponentTurn",
            "opponentTurn"
          );
          const won = state.decision?.reason === "ownPrizesTaken";
          return won ? "次の番までに取り切る" : "取り切らない";
        }
      );
      expectEverySeed(outcomes, "次の番までに取り切る");
    },
    TIMEOUT_MS * 6
  );

  test(
    "エキサイトターボを使える場では、トウコで加えるエネルギーに、手札に 1 枚あるイグニッションエネルギーではなく基本炎エネルギーを選ぶ",
    () => {
      // 2026-12-03 の 2 回目の計測の対戦を回し直した先攻・試行 32 の 4 回目の番。トウコ(048694)は、山札から進化
      // ポケモンとエネルギーを 1 枚ずつ加える。オドリドリex(048358)のエキサイトターボは、炎のメガシンカex が場に
      // いれば、手札の基本炎エネルギーをベンチの炎タイプのポケモンに、番に何回でもつけられる。イグニッション
      // エネルギー(049452)は、手札からつける番に 1 回(docs/pokemon-tcg/basic-rules.md 72 行)でしかつけられず、
      // 自分の番の終わりにトラッシュされるので、手札に 1 枚あれば 2 枚目はこの番に使えない。基本炎エネルギーを
      // 加えれば、この番にベンチのメガリザードンYex(049482)につけられ、インフェルノX(048353。自分のポケモンから
      // トラッシュした炎エネルギーの枚数 × 90)のダメージにも、次の番のプロージョンY のエネルギーにもなる
      const outcomes = probeScene(
        {
          active: {
            energies: [FIRE],
            name: MEGA_CHARIZARD_X,
            underneath: [CHARMANDER],
          },
          bench: [
            { name: MEOWTH },
            { name: LATIAS },
            { name: CHARMELEON, underneath: [CHARMANDER] },
            { name: MEGA_KANGASKHAN },
          ],
          discard: [
            TALONFLAME,
            FIRE,
            FIRE,
            RARE_CANDY,
            CYANO,
            HIKARI,
            HIKARI,
            HYPER_BALL,
            HYPER_BALL,
            "バトルコロシアム",
            LILLIE,
            CYCLONE,
          ],
          hand: [
            HYPER_BALL,
            MEGA_CHARIZARD_Y,
            LILLIE,
            MEGA_CHARIZARD_X,
            ORICORIO,
            MEGA_KANGASKHAN,
            IGNITION,
            FIRE,
            TOUKO,
            POKE_PAD,
          ],
          opponentPrizesLeft: 4,
          opponentTurnCount: 3,
          ownPrizesLeft: 4,
          turn: 4,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const events = listEventTexts(state);
          const used = events.findIndex((event) =>
            event.includes(`${TOUKO} を使う`)
          );
          if (used < 0) {
            return "トウコを使わない";
          }
          // 加えたカードは 1 枚ずつ履歴に書かれる
          const gained: string[] = [];
          for (const event of events.slice(used + 1)) {
            if (!event.startsWith("山札から手札に加える")) {
              break;
            }
            gained.push(event);
          }
          return gained.some((event) => event.includes(FIRE))
            ? "基本炎エネルギーを加える"
            : "基本炎エネルギーを加えない";
        }
      );
      expectEverySeed(outcomes, "基本炎エネルギーを加える");
    },
    TIMEOUT_MS * 3
  );

  test(
    "これから進化させるヒトカゲを、ポケモンいれかえで、きぜつするのにバトル場へ出さない",
    () => {
      // 2026-12-03 の 2 回目の計測の対戦を回し直した後攻・試行 28 の 2 回目の番。バトル場のニャースex(049694。HP 170、
      // ダメージ 100)は、次の相手の攻撃(相手の 3 回目の番は 200。battle-style-solo-play-rules.ts)できぜつする。
      // ポケモンいれかえでヒトカゲ(048351)をバトル場に出すと、ヒトカゲがきぜつして、手札のリザードとメガリザードンXex
      // (048353)へ進化させるポケモンが場からいなくなる。ヒトカゲがにげてニャースex を戻すと、場は使う前と同じで、
      // ポケモンいれかえ 1 枚と、番に 1 回のにげる(docs/pokemon-tcg/basic-rules.md 79 行)を失っただけになる
      const outcomes = probeScene(
        {
          active: { damage: 100, name: MEOWTH },
          bench: [],
          discard: [TOUKO, POKE_PAD],
          hand: [
            BOSS,
            BOSS,
            FIRE,
            SWITCH,
            "バトルコロシアム",
            CHARMELEON,
            MEGA_CHARIZARD_X,
            IGNITION,
            CHARMANDER,
          ],
          opponentTurnCount: 2,
          turn: 2,
          wentFirst: false,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const usedSwitch = listEventTexts(state).some((event) =>
            event.includes(`${SWITCH} を使う`)
          );
          return `ポケモンいれかえを${usedSwitch ? "使う" : "使わない"} / バトル場 ${state.active?.name}`;
        }
      );
      expectEverySeed(
        outcomes,
        "ポケモンいれかえを使わない / バトル場 ニャースex"
      );
    },
    TIMEOUT_MS * 3
  );

  test(
    "少ない手札に進化の道がそろっていても、戻す枚数より多く引けるリーリエの決心を使う",
    () => {
      // 2026-12-03 の 2 回目の計測の後攻・試行 200 の最初の番。手札はエネルギー回収、リザード(049481)、メガリザードンXex
      // (048353)とリーリエの決心(049445。手札をすべて山札に戻して切り、自分のサイドの残りが 6 枚なら 8 枚引く)。
      // 自分の最初の番は進化できない(docs/pokemon-tcg/basic-rules.md 77 行)ので、この番に手札から場に出せるカードは無い。
      // 戻すのは 3 枚で、引くのは 8 枚。リザードとメガリザードンXex は山札に戻るだけで、失わない。
      // この局面から試し回しの手順だけで 600 回ずつ回すと、使えば 406 勝、使わずに番を終える形は 241 勝だった
      const outcomes = probeScene(
        {
          active: { name: MEOWTH },
          afterBuild: (state) => {
            state.hasAttachedEnergy = true;
            state.hasRetreated = true;
          },
          bench: [{ energies: [FIRE], name: CHARMANDER }, { name: LATIAS }],
          hand: ["エネルギー回収", CHARMELEON, LILLIE, MEGA_CHARIZARD_X],
          opponentTurnCount: 1,
          turn: 1,
          wentFirst: false,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const used = listEventTexts(state).some((event) =>
            event.includes(`${LILLIE} を使う`)
          );
          return `リーリエの決心を${used ? "使う" : "使わない"}`;
        }
      );
      expectEverySeed(outcomes, "リーリエの決心を使う");
    },
    TIMEOUT_MS * 3
  );

  test(
    "手札にエネルギーが無い番に、ニャースex をベンチに出して、ひふきやろうで攻撃役のエネルギーをそろえる",
    () => {
      // 2026-12-03 の 2 回目の計測の先攻・試行 64 の 2 回目の番。手札にエネルギーが 1 枚も無い。ニャースex(049694)を
      // 手札からベンチに出すと、特性「おくのてキャッチ」で山札からサポートを 1 枚加えられ、ひふきやろう(048418)は山札から
      // 基本炎エネルギーを 7 枚まで加える。ふしぎなアメでメガリザードンXex(048353)を出せば、オドリドリex(048358)の
      // 特性で、加えたエネルギーをこの番に何枚でもベンチの炎タイプのポケモンにつけられる。この番にワザは使えないが、
      // 次の番のワザに足りる。この局面から試し回しの手順だけで 400 回回すと、ニャースex を出す形は 392 勝だった
      // (取るサイドが増えるときだけ出していた形は、同じ対戦を数え直した値で 7 割弱)
      const outcomes = probeScene(
        {
          active: { name: MEGA_KANGASKHAN },
          afterBuild: (state) => {
            state.abilityNamesUsedThisTurn.push("おつかいダッシュ");
          },
          bench: [
            { name: ORICORIO },
            { name: CHARMANDER },
            { name: TALONFLAME },
          ],
          discard: [HYPER_BALL, FIRE, IGNITION],
          hand: [RARE_CANDY, CYANO, MEOWTH, MEGA_CHARIZARD_X, HIKARI],
          opponentTurnCount: 1,
          turn: 2,
          wentFirst: true,
        },
        (state, policy) => {
          policy.playTurn({ choices: policy, state });
          const events = listEventTexts(state);
          const placed = events.some((event) =>
            event.includes(`${MEOWTH} をベンチに出す`)
          );
          const fetched = events.some((event) =>
            event.includes(`${FIRE_BREATHER} を使う`)
          );
          return `ニャースex を${placed ? "出す" : "出さない"} / ひふきやろうを${fetched ? "使う" : "使わない"}`;
        }
      );
      expectEverySeed(outcomes, "ニャースex を出す / ひふきやろうを使う");
    },
    TIMEOUT_MS * 3
  );
});
