# cc-dashboard 配布準備メモ

配布に向けて、使う人の環境・インストール・個別設定にかかわる内容を整理したもの（2026-12-07 時点のコードから調べた内容）。

## 1. 使う人の側に必要なもの

| 必要なもの | 理由 | 備考 |
|---|---|---|
| Node.js 20 以上 | サーバーを動かす | `package.json` の engines は `>=20`。動作確認は Node 24 のみ |
| Claude Code にログイン済み | 会話・使用量の取得に、その人の Claude Code のログイン情報を使う | API キー（`ANTHROPIC_API_KEY`）でも動くが、その場合は使用量（5時間・週枠）は出ない |
| `claude` コマンドが使える状態 | 「ターミナルで開く」で `claude --resume` を起動する | サーバー内の会話は SDK 同梱の Claude を使うので、こちらは不要 |
| Windows | 「ターミナルで開く」は Windows 専用（`cmd.exe` で起動、`lib/terminal.mjs`） | それ以外の機能は Mac・Linux でもおそらく動くが未確認 |
| Claude in Chrome 拡張（任意） | Chrome を使う会話をしたい場合 | |

## 2. インストール時に配るもの・配らないもの

- 配るもの：`server.mjs`・`lib/`・`public/`・`scripts/`・`package.json`・`package-lock.json`
- 配らないもの：`node_modules/`（`npm install` で入る。同梱の Claude 本体が OS ごとに違うため）
- 入れ方：`npm install` → `npm start`
  - 初回は SDK と、それに同梱の Claude 本体（約250MB）をダウンロードする
- 今のフォルダには Git もパッケージの仕組みもない。配り方（zip・社内 Git・npm パッケージなど）は未定

## 3. 使う人ごとに分かれるデータ・設定

コードに個人のユーザー名やフォルダのパスを直接書いた箇所はない。すべて実行した人のホームフォルダから決まる。

| 置き場所 | 中身 | 変える方法 |
|---|---|---|
| `~/.cc-dashboard/` | 設定（`settings.json`）、閉じた・ラベル・題名（`board.json`）、Todo、画面から始めた会話の記録（`ui-sessions.json`）、会話の控え（`archive/`） | 環境変数 `CC_DASHBOARD_DATA` |
| `~/.claude/` | Claude Code の会話記録・メモリー・本体の設定（読むだけ。削除操作のときだけ会話記録を消す） | 環境変数 `CLAUDE_CONFIG_DIR` |
| `~/.claude.json` | Claude in Chrome の既定オン/オフ（読むだけ） | 同上 |
| ブラウザの localStorage | 列数・まとめ方・畳んだ見出しなど | — |

### 初期値の見直しが必要そうな設定（`lib/settings.mjs` の DEFAULTS）

- 確認方法の既定 `permissionMode: "acceptEdits"`（ファイル編集は確認しない）
  - 作者向けの値。配布するなら `default`（毎回確認する）が無難
- 「すべて許可」モードの止めるコマンド一覧 `stopCmds`（`lib/autoAllow.mjs` の `DEFAULT_STOP_CMDS`）
  - Windows 向けの内容。Mac・Linux 向けのコマンドは入っていない
- そのほかはそのままで問題なさそう
  - ポート：起動ごとに変える
  - Claude in Chrome：本体の設定に合わせる
  - コンテキストの注意の目安：15万トークン
  - 自動で非表示：しない

## 4. 配る前に決める・直すこと

1. 説明書
   - 入れ方・必要なもの・安全面（127.0.0.1 だけで待ち受け、起動ごとの鍵、Host/Origin の確認）の説明が要る
2. 案件ボードの「案件メモリー」
   - Claude Code の自動メモリー（`~/.claude/projects/*/memory/*.md`）が前提
   - 使っていない人には、メモリーのカードが出ないだけで、ほかは動く
3. 画面の言葉
   - 日本語のみ
4. SDK の実験的な機能に頼っている部分
   - 使用量の取得（`usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET`、`lib/usage.mjs`）は SDK の更新で使えなくなる可能性がある
   - その場合は「取得できません」と出るだけで、ほかは動く
5. `scripts/check-sdk.mjs`
   - 初期の動作確認用の残り。配布物に含めるか決める
6. 残務
   - 使われていないチャットタブの見た目の指定（`public/style.css` の `.chat` など）を消す
7. ライセンス・名前
   - 社内で配るのか外に出すのかで扱いが変わる
