# 対戦風の一人回しの 1 対戦を、1 手ずつ選んで進める依頼

メガリザードンYex デッキ(デッキコード `DxKGxx-6pqCKy-xxJ8Yc`)で、対戦風の一人回し(GLOSSARY.md)の 1 対戦を、勝つことを目指して 1 手ずつ選んで、勝敗が決まるまで進める作業をお願いします。どの対戦を回すか(先攻・後攻と、試行の番号)は、この依頼文と一緒に伝えます。

## 読むもの

- リポジトリの最上位の `AGENTS.md`
- `GLOSSARY.md` と `docs/pokemon-tcg/glossary.md`
- `docs/pokemon-tcg/basic-rules.md`
- `docs/solo-play-simulator-design.md` のうち、「対戦風の一人回し(Issue 69)」の節と「効果の記法と裁定のデータ(Issue 27 の順 5)」の節
- 対戦風の一人回しの勝ち方の文章 `docs/agent-chosen-moves-trial/DxKGxx-6pqCKy-xxJ8Yc-battle-style-solo-play-winning-plan.md`
- デッキの 60 枚と理想の盤面(下の手順 1 のコマンドが返します)と、その一覧にあるデッキのすべてのカードの記録のファイル
- 自分の対戦の場面(下の手順 2、3 のコマンドが返します)

## 読まないもの

「読むもの」に無いリポジトリのファイルは、読まない前提です(この依頼文は除きます)。`packages/solo-play-simulator` のコード(`src/` のうちカードの記録を除いたものと、`scripts/`)も読みません。とくに、次のものは開きません。

- `packages/solo-play-simulator/src/` の `ideal-board-playout.ts`、`ideal-board-guide.ts`、`search-policy.ts`、`playing-policy-scenes.test.ts`
- `docs/playing-policy-improvement-log.md`
- `docs/solo-play-simulator-design.md` の「プレイングの判断基準の調査(Issue 70)」の節、「プレイングの判断基準の改善(Issue 77)」の節、「手を選ぶエージェントの試し(Issue 85)」の節
- 自分の対戦のほかの、選んだ手の並び(`.jsonl`)と履歴
- `tmp/`
- GitHub の Issue と Pull Request
- Web のページ(プレイヤーの記事、環境情報サイトを含みます)
- 作業環境に保存されたエージェントの記憶のファイル(記憶の見出しの一覧は自動で読み込まれますが、見出しの先のファイルは開きません)

## 守ること

- 対戦の状況は、コマンドが返す場面だけから読む前提です。山札の並びや、サイドの中身を、ほかの方法で調べません
- コマンドは、自分の対戦の選んだ手の並びのファイルにだけ使います。ファイルの写しを作って先の場面を見ること、ほかの対戦や判定用の種の対戦を進めることはしません
- 選んだ手の並びのファイルを、直接書き換えません。手を足すのはコマンドだけです。取り消しはできません
- 対戦風の一人回しの勝ち方の文章を含め、リポジトリのほかのファイルは書き換えない前提です

## 手順

コマンドは `packages/solo-play-simulator` で実行します。`<先攻・後攻>` は、先攻なら `first`、後攻なら `second` です。選んだ手の並びのファイルは、リポジトリの最上位から見て `docs/agent-chosen-moves-trial/<first か second>-trial-<試行の番号>-chosen-moves.jsonl` です(パッケージのディレクトリからは `../../docs/agent-chosen-moves-trial/…`)。伝えられたファイルの名前が別にあるときは、そちらを使います。

1. デッキの 60 枚と理想の盤面を読みます

   `bun run print:agent-chosen-moves-deck -- --deck DxKGxx-6pqCKy-xxJ8Yc`

2. 最初の場面を読みます(手を足さずに呼ぶと、今の場面と、対戦の最初からの履歴が返ります。途中から続けるときも、まずこれを呼びます)

   `bun run advance:agent-chosen-moves-game -- --deck DxKGxx-6pqCKy-xxJ8Yc --turn-order <先攻・後攻> --trial <試行の番号> --moves <選んだ手の並びのファイル>`

3. 場面の「選べる手」から手を選び、番号と理由を足して呼びます。次の場面が返ります(履歴は、前の場面より後に増えた分だけが返ります)

   `bun run advance:agent-chosen-moves-game -- --deck DxKGxx-6pqCKy-xxJ8Yc --turn-order <先攻・後攻> --trial <試行の番号> --moves <選んだ手の並びのファイル> --choose <番号> --reason "<理由>"`

   - 複数を選ぶ場面では、番号を `1,3` のようにつなぎます。「同じ番号を 2 回まで選べる」のように回数が書かれた手は、その回数まで、`1,1` のように同じ番号を繰り返せます。1 つも選ばないときは `--choose none` です
   - 理由は 1〜2 文で、1 行に、標準的な技術文書の文体で書きます(`AGENTS.md`「文章の言語」)。カードの効果や数値に触れるときは、カードの記録のカード ID を添えます。理由には `"`、`` ` ``、`$` を書かない前提です(コマンドの引数が壊れるため)
   - 「手を足せない」と返ったら、理由を読んで選び直します(選んだ手の並びは変わっていません)

4. 「勝敗が決まった」と返るまで、3 を繰り返します

## 困ったとき

コマンドが動かない、場面の内容がルールやカードの記録と合わない、この手順のとおりに進められない、のどれかに当たったら、自分で直したり回り道をしたりせずに、そこで止めて、何が起きたかを最後の返答に書いていただけると助かります。

## 最後の返答

勝敗、選んだ手の数、途中で止めたときはその理由を、短く書いていただければ十分です。
