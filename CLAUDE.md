# cc-dashboard 開発メモ（Claude Code などで編集する人向け）

Claude Code のセッションを1画面で見張って操作する、ローカル専用のダッシュボード。使い方は README.md を参照。ここには、コードを直すときに知っておくと迷わないことだけを書く。

## 構成

- Node.js（ESM・`.mjs`）＋素の HTML/CSS/JS。ビルド工程なし、フレームワークなし
- 依存は `@anthropic-ai/claude-agent-sdk` だけ。増やすときは相談する
- 起動：`npm start`（`node server.mjs`）。画面は `public/` を配るだけ

| ファイル | 役割 |
|---|---|
| `server.mjs` | HTTP サーバー。API の入口（ルートはここに全部ある）、トークン・Host/Origin の確認、画面の見張り（全部閉じたら終了） |
| `lib/history.mjs` | `~/.claude/projects/**/*.jsonl` を差分読みして索引を作る。状態判定・カード用データ・履歴検索・作業履歴・変更履歴・削除 |
| `lib/chat.mjs` | サーバーで動かす会話（SDK の `query()`）。許可の確認（canUseTool）・自動許可・イベントの配信 |
| `lib/board.mjs` | 案件メモリー（`~/.claude/projects/*/memory/*.md`）を読む |
| `lib/boardState.mjs` | ボードの手動の印（対応不要・閉じた・ラベル・題名）。`~/.cc-dashboard/board.json` |
| `lib/settings.mjs` | ダッシュボードの設定。`~/.cc-dashboard/settings.json`。既定値は `DEFAULTS` |
| `lib/autoAllow.mjs` | 確認方法「すべて許可（安全な範囲で自動）」の判定と、止めるコマンドの初期一覧 |
| `lib/audit.mjs` | 許可の記録（`~/.cc-dashboard/audit.jsonl`）。変更履歴タブの「許可のされ方」 |
| `lib/archive.mjs` | 会話の控え（`~/.cc-dashboard/archive/`）。jsonl が30日で消えた後も表示するため |
| `lib/usage.mjs` | 使用量（5時間・週枠）。SDK の実験的 API を使う |
| `lib/commands.mjs` | 入力欄の「/」の候補（`supportedCommands()`） |
| `lib/claudeConfig.mjs` | Claude Code 本体の設定を読むだけ（Chrome の既定・ask ルール） |
| `lib/terminal.mjs` | 「ターミナルで開く」（Windows 専用） |
| `lib/folderPicker.mjs` | 作業フォルダの「フォルダを選ぶ…」（Windows 専用）。PowerShell をスクリプトファイルなしの `-EncodedCommand` で起動し、エクスプローラー風の選択画面（IFileOpenDialog）を開く。開けないときはツリー形式（FolderBrowserDialog）で代わりに開く。最初に開くフォルダは環境変数 `CC_PICK_INITIAL` で渡し、コマンドの文字列に混ぜない。同時に開けるのは1つだけ |
| `lib/todos.mjs`・`lib/uiSessions.mjs` | Todo と、画面から始めた会話の記録 |
| `public/app.js` | 画面のすべて（1ファイル。タブごとに `// ---- 見出し ----` で区切ってある） |

## 守ること（安全面）

- 待ち受けは `127.0.0.1` だけ。外から届くようにしない
- API はすべて起動ごとのトークン（`x-cc-token` ヘッダー）を確認し、Host/Origin も見る。新しい API も `handleApi` の中に足す
- CSP は `default-src 'self'`。インラインの `<script>`・`style="..."` 属性は使えない。見た目は `style.css` に書き、JS から `el.style.x = ...` で変えるのは可
- 画面に出す文字列は必ず `esc()` を通す（会話の中身やファイル名をそのまま innerHTML に入れない）
- `~/.claude/` は読むだけ。例外は「完全に削除」（`deleteSession`）だけで、消す場所は入力からではなく索引のセッションから決める
- Claude Code 本体の設定ファイル（`settings.json` など）は書き換えない
- 確認方法で `bypassPermissions`（すべて無確認）は選べないようにしている。外さない

## 作りの約束

- コメント・画面の文言は日本語
- 入力欄は日本語入力（IME）中の Enter を拾わない（`e.isComposing || e.keyCode === 229`）
- ボードは数秒ごとに描き直す。入力中の文字・カーソル・スクロール位置が消えないよう、`captureFocus`/`restoreFocus`・`drafts` などで保っている。入力欄を足したら、ここにも足す
- 設定項目を足すときは、`lib/settings.mjs` の `DEFAULTS`・読み込み時の検証・保存時の検証の3か所と、`public/index.html` の設定タブ・`public/app.js` の `fillSettings` と保存処理をそろえる
- jsonl の行を読む処理（`processLine`）は差分読みなので、同じ行を二度読まない前提。セッションの状態に足すフィールドは `newSession` で初期化する
  - `s.turn` は「誰の番か」に使っている。別の用途で同じ名前を使わない（以前ぶつかった）
- Windows のパスを扱う正規表現は `\` と `/` の両方を考える

## 動作確認のしかた

- 自分のデータを汚さずに試すには、環境変数 `CC_DASHBOARD_DATA` に一時フォルダを指定してサーバーを起動する（ダッシュボード側のデータだけが分かれる。`~/.claude` は読む）
  - 例：`CC_DASHBOARD_DATA=<一時フォルダ> node server.mjs --no-open` で起動し、出力の URL から `?t=` を取って `x-cc-token` ヘッダーで API を叩く
  - `/api/presence` に接続しておかないと、画面が閉じられたと見なされない代わりに、つないで切ると5秒で止まる
- Claude を実際に動かすテスト（`/api/chat/start`）はトークンを使う。一時フォルダを作業フォルダにして、終わったら `~/.claude/projects/` にできたテスト用の会話を消す
- 構文チェック：`node --check <ファイル>`

## 気をつけること

- `lib/usage.mjs` の `usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET` は SDK の更新で消える可能性がある。失敗しても「取得できません」と出すだけにしてある
- SDK から起動した会話は、記録の `entrypoint` が `sdk-*` になる。画面から始めたもの（`ui-sessions.json`）以外はボードに出さない（テストの会話を出さないため）
- Claude in Chrome は設定ファイルでなく起動時の `--chrome` で有効になる。SDK では `extraArgs: { chrome: null }` で付けている
- 確認方法 `dashboardAuto` は Claude Code には `default` として渡し、判定はダッシュボード側（`autoAllow.mjs`）でする
- 「すべて許可」の止めるコマンドの判定は、コマンドの文字列を見るだけ。完全な安全装置ではないことを、画面と README にも書いてある
