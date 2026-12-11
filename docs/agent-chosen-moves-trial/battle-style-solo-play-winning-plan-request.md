# 対戦風の一人回しの勝ち方の文章を書く依頼

メガリザードンYex デッキ(デッキコード `DxKGxx-6pqCKy-xxJ8Yc`)について、対戦風の一人回しの勝ち方の文章(GLOSSARY.md)を書く作業をお願いします。この文章は、別のエージェントが同じデッキで対戦風の一人回しを 1 手ずつ進めるときに、手の良し悪しを比べる拠り所にします。

## 読むもの

- リポジトリの最上位の `AGENTS.md`
- `GLOSSARY.md` と `docs/pokemon-tcg/glossary.md`
- `docs/pokemon-tcg/basic-rules.md`
- `docs/solo-play-simulator-design.md` のうち、「対戦風の一人回し(Issue 69)」の節と「効果の記法と裁定のデータ(Issue 27 の順 5)」の節
- デッキの 60 枚と理想の盤面。`packages/solo-play-simulator` で次のコマンドが返します

  `bun run print:agent-chosen-moves-deck -- --deck DxKGxx-6pqCKy-xxJ8Yc`

- コマンドが返す一覧にある、デッキのすべてのカードの記録のファイル

## 読まないもの

「読むもの」に無いリポジトリのファイルは、読まない前提です(この依頼文は除きます)。読んだ内容が文章に入ると、この試しで確かめたいことが確かめられなくなるためです。とくに、次のものは開きません。

- `packages/solo-play-simulator/src/` の `ideal-board-playout.ts`、`ideal-board-guide.ts`、`search-policy.ts`、`playing-policy-scenes.test.ts`
- `docs/playing-policy-improvement-log.md`
- `docs/solo-play-simulator-design.md` の「プレイングの判断基準の調査(Issue 70)」の節、「プレイングの判断基準の改善(Issue 77)」の節、「手を選ぶエージェントの試し(Issue 85)」の節
- `docs/agent-chosen-moves-trial/` にある選んだ手の並び(`.jsonl`)と履歴
- `tmp/`
- GitHub の Issue と Pull Request
- Web のページ(プレイヤーの記事、環境情報サイトを含みます)
- 作業環境に保存されたエージェントの記憶のファイル(記憶の見出しの一覧は自動で読み込まれますが、見出しの先のファイルは開きません)

## 守ること

- 対戦を進めない前提です。`advance:agent-chosen-moves-game` は呼びません
- カードの効果、数値、ルールに触れる文には、カードの記録のカード ID か、`docs/pokemon-tcg/basic-rules.md` の行を添えていただけると助かります。添えられない文は書かない前提です(`AGENTS.md`「ポケモンカードの情報の扱い」)

## 書く内容

`AGENTS.md`「対戦風の一人回しの手の質」の 2 つ目の項目にある内容を、カードの記録のカード ID を添えて書きます。

- 立ち上がり
- 序盤の攻撃
- 本命の攻撃役の立て方とエネルギーの集め方
- 相手の攻撃の受け方
- サイドに落ちたカードの確かめ方

## 書く場所

`docs/agent-chosen-moves-trial/DxKGxx-6pqCKy-xxJ8Yc-battle-style-solo-play-winning-plan.md` に書きます。ほかのファイルは書き換えない前提です。最後の返答では、書いたファイルの場所だけを知らせていただければ十分です。
