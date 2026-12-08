// cc-dashboard ローカルサーバー
// - 127.0.0.1 のみ / ポートは起動ごとにOSが割り当て
// - API は起動ごとのトークン(x-cc-token ヘッダー)必須、Host/Origin も検証
// - 画面をすべて閉じたら終了(作業中・許可待ちの会話があれば終わるまで待つ)。Ctrl+C でも止まる
import http from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { loadBoard } from "./lib/board.mjs";
import { ensureIndex, searchSessions, getSession, listCwds, daily, attachLive, sessionTarget, activeSessions, sessionProgress, deleteSession, setCustomTitles, listChanges, changeDetail } from "./lib/history.mjs";
import { auditMap } from "./lib/audit.mjs";
import { getSettings, saveSettings, PERMISSION_MODES, SEND_KEYS, CHROME_MODES, EDIT_RULES } from "./lib/settings.mjs";
import { claudeChromeDefault, claudeAskRules } from "./lib/claudeConfig.mjs";
import { DEFAULT_STOP_CMDS } from "./lib/autoAllow.mjs";
import { getCommands } from "./lib/commands.mjs";
import { openTerminal } from "./lib/terminal.mjs";
import { pickFolder } from "./lib/folderPicker.mjs";
import * as chat from "./lib/chat.mjs";
import { getUsage } from "./lib/usage.mjs";
import { listTodos, saveTodo, deleteTodo, setDone } from "./lib/todos.mjs";
import { attachState, setDismissed, hiddenSessions, setHidden, forgetSession, getLabels, setLabel, getTitles, setTitle } from "./lib/boardState.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(ROOT, "public");
const TOKEN = randomBytes(24).toString("base64url");
const ARGS = new Set(process.argv.slice(2));

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
};

const SECURITY_HEADERS = {
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; " +
    "connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
};

let port = 0;

function send(res, status, body, type = "text/plain; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, ...SECURITY_HEADERS });
  res.end(body);
}
const json = (res, status, obj) => send(res, status, JSON.stringify(obj), "application/json; charset=utf-8");

function tokenOk(req) {
  const t = req.headers["x-cc-token"];
  if (typeof t !== "string") return false;
  const a = Buffer.from(t);
  const b = Buffer.from(TOKEN);
  return a.length === b.length && timingSafeEqual(a, b);
}

function readJson(req, limit = 1_000_000) {
  return new Promise((resolve, reject) => {
    if (!String(req.headers["content-type"] || "").startsWith("application/json")) {
      return reject(Object.assign(new Error("content-type"), { status: 415 }));
    }
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(Object.assign(new Error("too large"), { status: 413 }));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch {
        reject(Object.assign(new Error("bad json"), { status: 400 }));
      }
    });
    req.on("error", reject);
  });
}

// チャットのイベントを流す(fetchで読むため EventSource 形式の data 行で送る)
function streamChat(req, res, id) {
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
  const write = (ev) => res.write(`data: ${JSON.stringify(ev)}\n\n`);
  let unsubscribe;
  try {
    unsubscribe = chat.subscribe(id, write);
  } catch (e) {
    write({ t: "error", message: e.message });
    return res.end();
  }
  const keep = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
  req.on("close", () => {
    clearInterval(keep);
    unsubscribe();
  });
}

// ---- 画面の見張り: 開いている画面ごとに1本つなぎっぱなしにし、全部切れたら止める ----
// 再読み込みでも一度切れるので、5秒待って再接続がなければ閉じたと判断する
const screens = new Set();
let closeTimer = null;
let busyNoted = false;
const busy = () => chat.listChats().some((c) => c.status === "running" || c.status === "waiting");
function presence(req, res) {
  res.writeHead(200, { ...SECURITY_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
  res.write(": hello\n\n");
  screens.add(res);
  clearTimeout(closeTimer);
  closeTimer = null;
  busyNoted = false;
  req.on("close", () => {
    screens.delete(res);
    if (!screens.size && !closeTimer) closeTimer = setTimeout(checkClosed, 5_000);
  });
}
function checkClosed() {
  closeTimer = null;
  if (screens.size) return;
  if (busy()) {
    // Claudeが作業中・許可待ちの会話がある間は止めない(終わったら止める)
    if (!busyNoted) {
      console.log(`画面が閉じられました。作業中・許可待ちの会話があるので、終わるまで動かし続けます。開き直す: http://127.0.0.1:${port}/?t=${TOKEN}`);
      busyNoted = true;
    }
    closeTimer = setTimeout(checkClosed, 5_000);
    return;
  }
  console.log("画面が閉じられたため終了します");
  process.exit(0);
}

async function handleChatApi(req, res, url) {
  const p = url.pathname;
  if (req.method === "GET" && p === "/api/chat/list") return json(res, 200, { chats: chat.listChats() });
  if (req.method === "GET" && p === "/api/chat/cwds") return json(res, 200, { cwds: await listCwds(), default: process.cwd() });
  if (req.method === "GET" && p === "/api/chat/stream") return streamChat(req, res, url.searchParams.get("id") || "");
  if (req.method !== "POST") return json(res, 404, { error: "not found" });
  const b = await readJson(req);
  try {
    if (p === "/api/chat/start") {
      return json(res, 200, {
        id: await chat.startChat({
          text: b.text,
          resume: b.resume,
          cwd: b.cwd,
          permissionMode: b.permissionMode || undefined,
          fromUi: b.source === "ui", // 画面から始めたチャットだけ案件ボードに出す
        }),
      });
    }
    if (p === "/api/chat/mode") return await chat.setChatMode(b.id, b.mode), json(res, 200, { ok: true });
    if (p === "/api/chat/send") return chat.sendMessage(b.id, b.text), json(res, 200, { ok: true });
    if (p === "/api/chat/permission") {
      chat.respondPermission(b.id, b.reqId, { allow: b.allow === true, always: b.always === true, message: b.message, answers: b.answers });
      return json(res, 200, { ok: true });
    }
    if (p === "/api/chat/interrupt") return await chat.interruptChat(b.id), json(res, 200, { ok: true });
    if (p === "/api/chat/close") return chat.closeChat(b.id), json(res, 200, { ok: true });
  } catch (e) {
    return json(res, 400, { error: e.message });
  }
  return json(res, 404, { error: "not found" });
}

async function handleApi(req, res, url) {
  const origin = req.headers.origin;
  if (origin && origin !== `http://127.0.0.1:${port}`) return json(res, 403, { error: "origin" });
  if (!tokenOk(req)) return json(res, 401, { error: "token" });

  if (req.method === "GET" && url.pathname === "/api/ping") return json(res, 200, { ok: true });
  if (req.method === "GET" && url.pathname === "/api/presence") return presence(req, res);
  if (url.pathname.startsWith("/api/chat/")) return handleChatApi(req, res, url);
  if (req.method === "GET" && url.pathname === "/api/settings") {
    return json(res, 200, {
      settings: await getSettings(),
      permissionModes: PERMISSION_MODES,
      sendKeys: SEND_KEYS,
      chromeModes: CHROME_MODES,
      editRules: EDIT_RULES,
      defaultStopCmds: DEFAULT_STOP_CMDS, // 「止めるコマンドを初期の一覧に戻す」用
      claude: { chromeDefault: await claudeChromeDefault(), askRules: await claudeAskRules() }, // 本体の今の値(表示用)
    });
  }
  if (req.method === "POST" && url.pathname === "/api/settings") return json(res, 200, { settings: await saveSettings(await readJson(req)) });
  if (req.method === "POST" && url.pathname === "/api/terminal/open") {
    const b = await readJson(req);
    // 続きから: セッションのIDと作業フォルダはサーバー側の記録から引く
    const target = b.sessionKey ? await sessionTarget(String(b.sessionKey)) : { cwd: b.cwd };
    if (!target) return json(res, 400, { error: "セッションが見つかりません" });
    await openTerminal(target);
    return json(res, 200, { ok: true });
  }
  // 作業フォルダをエクスプローラーの画面で選ぶ(キャンセルなら path: null)
  if (req.method === "POST" && url.pathname === "/api/pick-folder") {
    const b = await readJson(req);
    return json(res, 200, { path: await pickFolder({ initial: b.initial }) });
  }
  if (req.method === "GET" && url.pathname === "/api/todos") return json(res, 200, await listTodos());
  if (req.method === "POST" && url.pathname === "/api/todos/save") return json(res, 200, { item: await saveTodo(await readJson(req)) });
  if (req.method === "POST" && url.pathname === "/api/todos/delete") {
    const b = await readJson(req);
    return json(res, 200, { ok: await deleteTodo(String(b.id || "")) });
  }
  if (req.method === "POST" && url.pathname === "/api/todos/done") {
    const b = await readJson(req);
    return json(res, 200, { ok: await setDone(b.id, b.date, b.done === true) });
  }
  // 作業中のカードの途中経過だけ(?k=セッションキー を複数)
  if (req.method === "GET" && url.pathname === "/api/board/progress") {
    return json(res, 200, { progress: await sessionProgress(url.searchParams.getAll("k").slice(0, 30)) });
  }
  // 自分で付けた題名を、ボード・履歴の返すデータに載せる(毎回 board.json から読み直す)
  if (req.method === "GET" && ["/api/board", "/api/sessions", "/api/session", "/api/changes"].includes(url.pathname)) {
    setCustomTitles(await getTitles());
  }
  if (req.method === "GET" && url.pathname === "/api/board") {
    const data = await loadBoard();
    const chats = chat.listChats();
    await attachLive(data.items, chats);
    await attachState(data.items);
    data.activeSessions = await activeSessions(chats);
    // 閉じたもの・使っていない日数で自動で隠すもの(画面の「非表示」欄に回す)
    data.hidden = await hiddenSessions(data.activeSessions, (await getSettings()).autoHideDays);
    data.labels = await getLabels(); // セッションキー -> ラベル名
    return json(res, 200, data);
  }
  // セッションをボードから閉じる / 戻す(データは消さない)
  if (req.method === "POST" && url.pathname === "/api/board/hide") {
    const b = await readJson(req);
    await setHidden(b.keys, b.hidden === true);
    return json(res, 200, { ok: true });
  }
  // セッションに自分で題名を付ける / 外す
  if (req.method === "POST" && url.pathname === "/api/board/title") {
    const b = await readJson(req);
    await setTitle(b.key, b.title);
    return json(res, 200, { ok: true });
  }
  // セッションにラベルを付ける / 外す(「まとめ方: ラベル」で使う)
  if (req.method === "POST" && url.pathname === "/api/board/label") {
    const b = await readJson(req);
    await setLabel(b.key, b.label);
    return json(res, 200, { ok: true });
  }
  // セッションを完全に削除する(会話の記録と控え。元に戻せない)
  if (req.method === "POST" && url.pathname === "/api/board/delete") {
    const b = await readJson(req);
    const key = String(b.key || "");
    await deleteSession(key, chat.listChats());
    await forgetSession(key);
    return json(res, 200, { ok: true });
  }
  if (req.method === "POST" && url.pathname === "/api/board/dismiss") {
    const b = await readJson(req);
    await setDismissed(b.ids, b.dismissed === true);
    return json(res, 200, { ok: true });
  }
  if (req.method === "GET" && url.pathname === "/api/sessions") {
    return json(res, 200, await searchSessions(url.searchParams.get("q") || ""));
  }
  // 変更履歴: 全セッションのファイル編集・コマンド・MCP の書き込み系
  if (req.method === "GET" && url.pathname === "/api/changes") {
    const sp = url.searchParams;
    return json(
      res,
      200,
      await listChanges({
        days: Math.max(0, Math.min(3650, Number(sp.get("days") || 7) || 0)),
        kind: ["edit", "cmd", "mcp"].includes(sp.get("kind")) ? sp.get("kind") : "",
        q: (sp.get("q") || "").slice(0, 200),
        settingOnly: sp.get("setting") === "1",
        stopCmds: (await getSettings()).stopCmds,
        audit: await auditMap(),
      }),
    );
  }
  if (req.method === "GET" && url.pathname === "/api/change") {
    return json(res, 200, await changeDetail(url.searchParams.get("key") || "", url.searchParams.get("id") || ""));
  }
  // 入力欄の「/」の候補(その作業フォルダで使えるコマンドとスキル)
  if (req.method === "GET" && url.pathname === "/api/commands") {
    return json(res, 200, { commands: await getCommands(url.searchParams.get("cwd") || process.cwd()) });
  }
  if (req.method === "GET" && url.pathname === "/api/usage") {
    return json(res, 200, await getUsage({ force: url.searchParams.get("force") === "1" }));
  }
  if (req.method === "GET" && url.pathname === "/api/daily") {
    return json(res, 200, await daily(url.searchParams.get("date") || ""));
  }
  if (req.method === "GET" && url.pathname === "/api/session") {
    const s = await getSession(url.searchParams.get("key") || "");
    return s ? json(res, 200, s) : json(res, 404, { error: "not found" });
  }
  return json(res, 404, { error: "not found" });
}

async function handleStatic(req, res, url) {
  if (req.method !== "GET") return send(res, 405, "method not allowed");
  const rel = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const file = path.resolve(PUBLIC, rel);
  const type = MIME[path.extname(file)];
  if (!file.startsWith(PUBLIC + path.sep) || !type) return send(res, 404, "not found");
  const data = await readFile(file).catch(() => null);
  if (!data) return send(res, 404, "not found");
  send(res, 200, data, type);
}

const server = http.createServer(async (req, res) => {
  try {
    // DNSリバインディング対策: Host は 127.0.0.1:<port> のみ受け付ける
    if (req.headers.host !== `127.0.0.1:${port}`) return send(res, 403, "forbidden");
    const url = new URL(req.url, `http://127.0.0.1:${port}`);
    if (url.pathname.startsWith("/api/")) return await handleApi(req, res, url);
    return await handleStatic(req, res, url);
  } catch (e) {
    if (!e.status) console.error(e);
    if (!res.headersSent) json(res, e.status || 500, { error: e.status ? e.message : "internal" });
  }
});

process.on("exit", () => chat.closeAll());
process.on("SIGINT", () => process.exit(0));

function openBrowser(u) {
  const [cmd, args] =
    process.platform === "win32"
      ? ["cmd", ["/c", "start", "", u]]
      : process.platform === "darwin"
        ? ["open", [u]]
        : ["xdg-open", [u]];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).unref();
}

// ポート: 設定で固定にしていればその番号。使用中なら空いている番号で起動する
const startSettings = await getSettings();
const wantPort = startSettings.portMode === "fixed" ? startSettings.port : 0;
server.once("error", (e) => {
  if (e.code !== "EADDRINUSE" || !wantPort) throw e;
  console.log(`ポート ${wantPort} は使用中のため、空いている番号で起動します`);
  server.listen(0, "127.0.0.1");
});
server.listen(wantPort, "127.0.0.1");
server.on("listening", () => {
  port = server.address().port;
  const u = `http://127.0.0.1:${port}/?t=${TOKEN}`;
  console.log(`cc-dashboard: ${u}`);
  console.log("画面をすべて閉じると終了します（作業中・許可待ちの会話があれば終わるまで待ちます）。Ctrl+C でも止まります");
  if (!ARGS.has("--no-open")) openBrowser(u);
  // 履歴の索引は裏で先に作り始める
  const t0 = Date.now();
  ensureIndex()
    .then(() => console.log(`履歴の索引作成完了 (${((Date.now() - t0) / 1000).toFixed(1)}秒)`))
    .catch((e) => console.error("履歴の索引作成に失敗:", e));
  // 起動中は10分ごとに索引と控えを更新(履歴タブを開かなくても控えが残るように)
  setInterval(() => ensureIndex().catch(() => {}), 10 * 60_000);
});

