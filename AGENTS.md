# AGENTS.md

## このリポジトリについて

ポケモンカードのデッキ構築とデッキ診断を支援する AI エージェントを作るプロジェクト。目的、対象ユーザー、情報源の方針は [README.md](README.md) にある。

## ドキュメントの役割分担

- **AGENTS.md** — エージェント向けの指示。指示を追加・修正するときはこのファイルを編集する。
- **CLAUDE.md** — `@AGENTS.md` を読み込むだけのファイルとして維持し、内容を書かない。
- **README.md** — 人間が読むためのドキュメント。プロジェクトの目的と情報源の方針はここが正。
- **GLOSSARY.md** — 文書で使う用語の定義(ユビキタス言語)。用語の正はここ。手順と知識は docs/pokemon-tcg/ に置き、GLOSSARY.md には書かない。
- **docs/** — 手順書などの作業文書。ポケモンカードのドメイン文書は `docs/pokemon-tcg/` に置き、開発に関する文書と区別する。
- **packages/** — 複数の場所から使う TypeScript の共有ライブラリ(Bun の workspaces)。`packages/solo-play-simulator` は対戦風の一人回しを進める計算の骨組み(カードの記録を含む。勝率を最大にするプレイングの判断基準と集計は作り直している途中)。Issue 22 の Python の試作(`setup_rate/`)は Issue 27 で置き換えて削除した(README「提供形態」)。Bun の版は `mise.toml` で固定する。依存の版は範囲指定(`^` など)を書かず、パッチまで書いた版で固定する。最上位の `bunfig.toml` で、版を指定しない `bun add` は固定の版を書くが、範囲を明示した `bun add` と手書きは止まらないため、`bun run verify:exact-dependency-versions` がすべての `package.json` を検証する。最上位の `verifiers/` には、この検証のような「規約に照らして合否を出し、破られていれば落ちるスクリプト」とそのテストだけを置き、生成・変換・計算の入口は置かない(`package.json` を持たず、workspaces に入れない)。TypeScript の設定は、最上位の `tsconfig.json`(共通の `compilerOptions` だけを持つ土台)を範囲ごと(`packages/solo-play-simulator/`、`verifiers/`)の `tsconfig.json` が継承し、範囲を足すときはその範囲の `tsconfig.json` と CI のジョブも足す。テストは最上位で `bun run test`、型検査は `bun run typecheck`、整形と lint の検査は `bun run lint`(修正は `bun run lint:fix`)、未使用のコードなどの解析は `bun run analyze`、依存の版の検証は `bun run verify:exact-dependency-versions`。局面のテスト(`packages/solo-play-simulator/src/playing-policy-scenes.test.ts`)は、探索で手を選ぶため時間がかかるので、Pull Request の検査と最上位の `bun run test` から外してある(最上位の `bunfig.toml` の `[test]` の `pathIgnorePatterns`)。回すときは、パッケージのディレクトリで `bun run test:playing-policy-scenes`。Pull Request では GitHub Actions(`.github/workflows/ci.yml`)で同じ検査が範囲(`packages/`、`verifiers/`)ごとに走り、依存の版の検証も走り、合格しないとマージできない。ファイル名、ジョブ名、scripts の名前は「何をするか」と「どの範囲か」が読めるように付け、`check` のような何をするか曖昧な名前は使わない。コードを書くときの規約は [docs/coding-rules.md](docs/coding-rules.md) に従う。環境の詳しい内容は [docs/solo-play-simulator-design.md](docs/solo-play-simulator-design.md)「TypeScript の環境」にある。カードの記録(効果の翻訳を含む)は `packages/solo-play-simulator/src/card-records/` に 1 記録 1 ファイルの JSON で置き、書式は同じ設計文書の「効果の記法と裁定のデータ」、書く手順は `pokemon-tcg-translate-card-effects` スキルにある。記録を足したり記法のスキーマを変えたりしたら、パッケージのディレクトリで `bun run generate:card-record-files` を実行して入口と JSON Schema を生成し直す(最新かはテストが検査する)。

## 文書の用語

文書を書く・直すときは [GLOSSARY.md](GLOSSARY.md) の用語を使い、各用語の _Avoid_ に挙げた表記を使わない。公式用語は公式サイトで確認した名称、プロジェクト定義用語はこのプロジェクトが付けた名前で、GLOSSARY.md がその区別を示す。新しい概念に名前を付けるときや、用語の揺れに気づいたときは、GLOSSARY.md を先に直してから文書を直す。プレイヤーの俗語(逃げエネ、手張りなど)の意味は [docs/pokemon-tcg/glossary.md](docs/pokemon-tcg/glossary.md) で確認し、GLOSSARY.md の用語へ対応付けて扱う。ユーザーとの会話でどの俗語を使ってよいかも、同じ文書の「エージェントの使い方」に従う。

## 文書に書く版

- 今使っている道具や依存の版(Bun、TypeScript、Biome など)を文書に書き写さない。版の正は `mise.toml`(Bun)と各 `package.json`(依存)で、書き写すと版を上げるたびに直す必要があり、直し忘れると食い違う。文書には、版をどこで固定しているかだけを書く
- 版を上げた理由や経緯は文書に書かず、コミットメッセージと Pull Request に書く
- 版を書くのは、確認や計測の結果に「その版で確かめた」という条件を添えるときだけにする(例:「2026-10-08 に Bun 1.4.2 で確認」)。版を外すと、結果がどの環境で得たものか分からなくなるため。版を上げてもこの版は書き換えない。書き換えると、新しい版で確かめていない結果を確かめたように見せることになる

## ポケモンカードの情報の扱い

カード、ルール、レギュレーションについて書くときは、README の「情報源の方針」に従う。具体的な確認手順は docs/pokemon-tcg/ の手順書にある。公式サイトを参照する前に [docs/pokemon-tcg/site-usage-notes.md](docs/pokemon-tcg/site-usage-notes.md) を読み、カードの確認は [docs/pokemon-tcg/card-lookup.md](docs/pokemon-tcg/card-lookup.md)、対戦の基本ルールは [docs/pokemon-tcg/basic-rules.md](docs/pokemon-tcg/basic-rules.md)、公式 Q&A の検索は [docs/pokemon-tcg/faq-lookup.md](docs/pokemon-tcg/faq-lookup.md)、デッキコードの読み取りとデッキ登録は [docs/pokemon-tcg/deck-tool.md](docs/pokemon-tcg/deck-tool.md)、環境(どの環境デッキが使われているか)の確認と通称の解決は [docs/pokemon-tcg/metagame-lookup.md](docs/pokemon-tcg/metagame-lookup.md) に従い、既存デッキの診断で避ける誤りの類型は [docs/pokemon-tcg/deck-diagnosis-pitfalls.md](docs/pokemon-tcg/deck-diagnosis-pitfalls.md) にあり、利用者の実戦の勝敗や勝率について話すときは [docs/pokemon-tcg/win-rate-interpretation.md](docs/pokemon-tcg/win-rate-interpretation.md) に従う。エージェントとしての要点は次の通り。

- カードの効果、数値、使用可否を記憶で断定しない。公式カード検索の詳細ページを開いて確認してから書く。カードの記録(`packages/solo-play-simulator/src/card-records/`)があるカードは、記録を読んでカード ID を添えてもよい(記録には公式ページを確認した日が入っている)
- 対戦の基本ルール(にげる、進化、番に 1 回の制限など)に触れる文は、[docs/pokemon-tcg/basic-rules.md](docs/pokemon-tcg/basic-rules.md) の該当する行を読んでから書く。記憶で書かない
- **出典を添えられない文は書かない。** 答えの本体だけでなく、会話の中の説明、理由を添えるついでの一文、局面の正しい手の設計、テストの前提、コードコメントも同じ。出典は、basic-rules.md の行、カードの記録のカード ID、公式ページの URL と確認日、公式 Q&A の検索結果 URL と確認日のいずれかにする。出典を添えられなければ書かないか、「未確認」と明記する。返答を送る前に、ルールやカードに触れる文に出典があるかを見直す
- ルール上の事実(何ができて何ができないか)と実戦の判断(定石、どちらの手が正しいか)を、文の上で分けて書く。デッキの相談で実戦の判断が必要なときは、デッキの持ち主か開発責任者に確認する。対戦風の一人回しの改善では、デッキの一覧とカードの記録から見立てを立てる。改善の記録に限り、[Issue 77「見立ての手がかりにプレイヤーの記事を使う」](https://github.com/mokosystem/pokemon-tcg-buddy/issues/77)の手順で、プレイヤーの公開記事を手がかりにできる
- 計算の骨組み(`packages/solo-play-simulator`)では、ルールの判定(にげられるか、進化できるか、エネルギーを払えるか、サポートを使えるか)を骨組みの関数から借りる。探索の評価や手順の中にルールの数値や条件を書き直さない。ルールの誤りが入り込む場所を骨組みの 1 か所に限るため
- 同じ名前のカードが複数並んでいても、詳細ページを見比べる前に「印刷違い」と書かない。見比べていなければ「印刷違いか別のカードかは未確認」と書く。人気のポケモンは同じ名前でワザや特性の違うカードが多い(card-lookup.md 手順 8)
- 現行レギュレーションの内容(使用できるレギュレーションマークなど)をドキュメントやコードに固定値として書かない。公式レギュレーションページを都度参照する
- 公式サイトのページ内容やカード画像をリポジトリに転載しない
- 環境に関する言及は、[docs/pokemon-tcg/metagame-snapshot.md](docs/pokemon-tcg/metagame-snapshot.md) と環境情報サイトで確認できる範囲に限る。Tier 表や順位表の内容を転載せず、デッキの内容はデッキコード経由で都度読む
- 確認した事実には、確認日と参照 URL を残す

## 対戦風の一人回しの手の質

対戦風の一人回し(`packages/solo-play-simulator`)のプレイングの判断基準を変えるときと、その履歴を開発責任者に渡すときの決まり。例外を設けない。2026-12-02 に、手の質を確かめないまま履歴を渡し、1 対戦の中に理由の立たない手が複数見つかったために定めた。

- 履歴を開発責任者に渡す前に、負けた対戦の履歴を自分で 1 手ずつ読み、カードの記録に照らして理由の立たない手が残っていないことを確かめる。勝ち数とテストの合否だけでは、手の質は分からない
- 手の良し悪しを書く前に、そのデッキのすべてのカードの記録を読み、そのデッキの対戦風の一人回しでの勝ち方(立ち上がり、序盤の攻撃、本命の攻撃役の立て方とエネルギーの集め方、相手の攻撃の受け方、サイドに落ちたカードの確かめ方)を、カードの記録の ID を添えて書き出す。手は「勝ち方のどこを進め、どこを止めるか」で判断する。1〜2 枚の効果だけで正しい手を決めない
- 判断基準に、カードの種類や枚数だけで決まる一律の決まり(「場に足りているポケモンは加えない」「進化していくポケモンは前に出さない」など)を足さない。その場で失うものと得るもの(これから作る攻撃役の数に対して進化の系統が何匹残るか、取られるサイドの枚数、次の相手の攻撃で残るか)を数えて比べる形にする。同じ手が、場によって正しくも誤りにもなるため
- 手を選ぶときと、手の良し悪しを書くときに、いま場にも手札にも無いカードを「この対戦では使えないカード」として扱わない。見えていないカードは、山札かサイドにある。「この対戦では使えない」と書いてよいのは、そのカードのすべての枚数がサイドかトラッシュにあると確かめたときだけにする(サイドの中身は、山札を見る効果を使った後の場面か、対戦をなぞり直して確かめる)。確かめていなければ、山札とサイドに残っている枚数を数え、後の番に手に入る見込みとして比べに入れる。2026-12-09 に、負けた対戦を読むエージェントが、オドリドリex(048358)が場にも手札にも無いことだけを根拠に「この対戦はエキサイトターボを使えない」と書き、ヒトカゲ(048351)にエネルギーをつけて特性「みがる」を働かなくする手を、理由の立たない手から外したために定めた(実際には、オドリドリex は山札に 1 枚あった)
- 開発責任者が指摘した手は、その局面を組んで判断基準に手を選ばせるテストにし、複数の種で正しい手を選ぶことを確かめる。直したことは、局面ごとの正しい手の回数で示す
- 判断基準を変えたら、前の計測で履歴を書いた対戦を同じ種で回し直し、勝っていた対戦が負けに変わっていないかを確かめる。変わっていれば、その対戦の履歴を読んで原因を直す。1 つの手を直す変更が、別の正しい手を止めることがあるため
- 実戦の判断を開発責任者に確かめるときは、カードの記録から自分の答えを組み立てたうえで、はい・いいえで答えられる形にする。正しい手そのものを尋ねない

手を選ぶエージェントの試し([Issue 85](https://github.com/mokosystem/pokemon-tcg-buddy/issues/85)。`docs/agent-chosen-moves-trial/`)では、理由の立たない手があるかどうかが確かめる対象である。取りまとめるエージェントは、負けた対戦の履歴を 1 手ずつ読み、カードの記録に照らして理由の立たない手を見つけたら、直さずに、対戦と番と手を、カードの記録のカード ID を添えた理由とともに [docs/solo-play-simulator-design.md](docs/solo-play-simulator-design.md)「手を選ぶエージェントの試し(Issue 85)」に書く。1 つ目の項目の「残っていないことを確かめる」は、この試しでは、見つけた手を書き出すことで満たすものとする。手を見て対戦風の一人回しの勝ち方の文章や依頼文を直して回し直すことはしない(回すのは 1 回だけ)。

## 作業を終える条件

検証できることは実行してから完了とする。実行していない検証を実行済みとして報告しない。カードやレギュレーションに触れる記述は、公式サイトでの確認をもって検証とみなす。

## エージェントスキルの置き場所

このリポジトリは Claude Code と Cursor で作業することを想定する(他のコーディングエージェントも妨げない)。スキルは次の構成で置く。

- 実体を `.claude/skills/<スキル名>/SKILL.md` に置く
- `.agents/skills` を `.claude/skills` へのシンボリックリンクとして作り、Cursor などのリンクを辿れるエージェントには `.agents/skills` を読ませる

```bash
mkdir -p .agents
ln -s ../.claude/skills .agents/skills
```

実体を `.claude/skills/` 側に置くのは、Claude Code にシンボリックリンクされたスキルを一覧に出せない不具合があるため([anthropics/claude-code#14836](https://github.com/anthropics/claude-code/issues/14836)。2026-08-21 時点で未解決)。リンクを辿る側を Cursor などに寄せ、Claude Code には実ファイルを読ませる。この不具合が解決したら構成を見直してよい。

スキルの名前には規約がある。ポケモンカードのドメイン知識を扱うスキルには接頭辞 `pokemon-tcg-` を必ず付け、開発作業の規約スキル(`create-git-commit` など)と名前だけで区別できるようにする。文書がディレクトリ(`docs/pokemon-tcg/`)で区別するのと方式が違うのは、スキルが名前だけの一覧に並ぶフラットな名前空間で、名前以外に区別の手段が無いためである。

Git コミット、GitHub Issue、Pull Request の規約は、`.claude/skills/` の `create-git-commit`、`create-github-issue`、`create-github-pull-request` に、ルールや裁定の質問に答える手順は `pokemon-tcg-answer-rules-question`、デッキを新しく組む相談は `pokemon-tcg-build-deck`、既存デッキの診断と改良の相談は `pokemon-tcg-diagnose-deck`(設計の理由は [docs/deck-diagnosis-design.md](docs/deck-diagnosis-design.md))、カードの記録(効果の翻訳を含む)を書く手順は `pokemon-tcg-translate-card-effects` にある。該当する作業ではそのスキルに従う。計算の骨組み `packages/solo-play-simulator` の設計の理由は [docs/solo-play-simulator-design.md](docs/solo-play-simulator-design.md) にある。

## 文章の言語

README、コミットメッセージ、Issue、ドキュメントは日本語で書く。標準的な技術文書の文体とする。
