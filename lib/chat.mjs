// チャット: Agent SDK の query() をストリーミング入力モードで動かす
// - ツール実行の許可は canUseTool で保留し、画面のボタンで決める
// - 画面への通知はイベント列(chat.events)に積み、接続中のリスナーへ流す
import { query } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import path from "node:path";
import { getSettings, PERMISSION_MODES, sdkMode } from "./settings.mjs";
import { decide } from "./autoAllow.mjs";
import { appendAudit } from "./audit.mjs";

// 許可の記録(変更履歴タブで「どう許可されたか」を出す)
function audit(chat, toolName, input, opts, how) {
  const target = input?.command ?? input?.file_path ?? input?.notebook_path ?? input?.url ?? "";
  appendAudit({ toolUseId: opts?.toolUseID, sessionId: chat.sessionId, tool: toolName, target, how });
}
import { claudeChromeDefault } from "./claudeConfig.mjs";
import { addUiSession } from "./uiSessions.mjs";

const chats = new Map();
const MAX_FIELD = 4000;

// 後から push できる AsyncIterable(SDKへの入力キュー)
class Inbox {
  constructor() {
    this.q = [];
    this.wait = null;
    this.closed = false;
  }
  push(v) {
    if (this.closed) return;
    if (this.wait) {
      const w = this.wait;
      this.wait = null;
      w({ value: v, done: false });
    } else this.q.push(v);
  }
  close() {
    this.closed = true;
    if (this.wait) {
      this.wait({ value: undefined, done: true });
      this.wait = null;
    }
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.q.length) return Promise.resolve({ value: this.q.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((r) => (this.wait = r));
      },
    };
  }
}

// 画面表示用に長い文字列を切り詰める(実際の実行内容は変えない)
function briefInput(input) {
  const out = {};
  for (const [k, v] of Object.entries(input || {})) {
    if (typeof v === "string") out[k] = v.length > MAX_FIELD ? v.slice(0, MAX_FIELD) + `\n…(${v.length}文字中${MAX_FIELD}文字を表示)` : v;
    else {
      const s = JSON.stringify(v);
      out[k] = s && s.length > MAX_FIELD ? s.slice(0, MAX_FIELD) + "…" : v;
    }
  }
  return out;
}

// ファイル編集の許可では、画面で差分(＋行・−行)を出せるよう編集前後の文字列を渡す
const EDIT_MAX = 20000;
const cut = (v) => (typeof v === "string" ? (v.length > EDIT_MAX ? v.slice(0, EDIT_MAX) : v) : "");
function editInfo(toolName, input = {}) {
  const file = input.file_path || input.notebook_path || "";
  if (toolName === "Edit") return { file, pairs: [{ old: cut(input.old_string), new: cut(input.new_string) }] };
  if (toolName === "MultiEdit" && Array.isArray(input.edits)) {
    return { file, pairs: input.edits.slice(0, 50).map((e) => ({ old: cut(e?.old_string), new: cut(e?.new_string) })) };
  }
  if (toolName === "Write") return { file, write: cut(input.content) };
  return null;
}

function toolBrief(name, input = {}) {
  const v = input.command ?? input.file_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? "";
  return String(v).split("\n")[0].slice(0, 160);
}

function emit(chat, ev, { store = true } = {}) {
  ev.at = Date.now();
  if (store) chat.events.push(ev);
  for (const l of chat.listeners) l(ev);
}

function setStatus(chat, status, extra = {}) {
  chat.status = status;
  emit(chat, { t: "status", status, sessionId: chat.sessionId, ...extra });
}

function userMessage(text) {
  return { type: "user", message: { role: "user", content: text }, parent_tool_use_id: null };
}

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const PROTECTED_DIRS = new Set([".claude", ".git", ".vscode", ".idea", "node_modules"]);

// 作業フォルダ内(保護フォルダを除く)のファイルか
export function isEditableInCwd(cwd, file) {
  if (typeof file !== "string" || !file) return false;
  const rel = path.relative(path.resolve(cwd), path.resolve(cwd, file));
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return false;
  return !rel.split(/[\\/]/).some((seg) => PROTECTED_DIRS.has(seg.toLowerCase()));
}

// 「このセッション中は許可」用: Claude Code が出したルール案のうち安全なものだけを、
// 保存先をこのセッションに限定して使う(設定ファイルには書かない)
function sessionSuggestions(list) {
  return (Array.isArray(list) ? list : [])
    .filter(
      (s) =>
        (s?.type === "addRules" && s.behavior === "allow" && Array.isArray(s.rules) && s.rules.length) ||
        (s?.type === "setMode" && PERMISSION_MODES[s.mode]) || // すべて無確認(bypassPermissions)は使わない
        (s?.type === "addDirectories" && Array.isArray(s.directories) && s.directories.length),
    )
    .map((s) => ({ ...s, destination: "session" }));
}
function describeSuggestion(s) {
  if (s.type === "addRules") return s.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)).join("、") + " を許可";
  if (s.type === "setMode") return `確認方法を「${PERMISSION_MODES[s.mode]}」にする`;
  return `フォルダ ${s.directories.join("、")} への操作を許可`;
}

// Claude Code がルール案を出さないときに使う、ダッシュボード側の許可範囲
// Bash はまったく同じコマンドだけ、それ以外はそのツールすべて
function ownRule(toolName, input) {
  if (toolName === "Bash") return typeof input?.command === "string" ? { toolName, ruleContent: input.command } : null;
  return { toolName };
}
function describeOwnRule(r) {
  if (r.toolName === "Bash") {
    const c = r.ruleContent.length > 120 ? r.ruleContent.slice(0, 120) + "…" : r.ruleContent;
    return `コマンド「${c}」を許可（まったく同じコマンドだけ）`;
  }
  if (EDIT_TOOLS.has(r.toolName)) return `${r.toolName} でのファイル編集をすべて許可`;
  return `${r.toolName} をすべて許可`;
}
const ruleMatches = (r, toolName, input) =>
  r.toolName === toolName && (r.ruleContent === undefined || (toolName === "Bash" && input?.command === r.ruleContent));

function askPermission(chat, toolName, input, opts) {
  // 「このセッション中は許可」したものは、ask ルールがあっても聞かずに許可する
  const allowed = chat.sessionAllow.find((r) => ruleMatches(r, toolName, input));
  if (allowed) {
    const what = String(input?.command || input?.file_path || input?.notebook_path || input?.url || "").slice(0, 120);
    emit(chat, { t: "info", message: `自動で許可（このセッション中は許可済み）: ${toolName} ${what}` });
    audit(chat, toolName, input, opts, "自動で許可（このセッション中は許可済み）");
    return Promise.resolve({ behavior: "allow", updatedInput: input });
  }
  // 「すべて許可（安全な範囲で自動）」: 範囲の判定はそのときの設定で行う(設定を変えたらすぐ効く)
  if (chat.permissionMode === "dashboardAuto") {
    return getSettings().then((st) => {
      const d = decide(toolName, input, chat.cwd, st, opts);
      if (!d.allow) return askUser(chat, toolName, input, opts);
      const what = String(input?.command || input?.file_path || input?.notebook_path || input?.url || "").replace(/\s+/g, " ").slice(0, 120);
      emit(chat, { t: "info", message: `自動で許可（${d.why}）: ${toolName} ${what}` });
      audit(chat, toolName, input, opts, `自動で許可（${d.why}）`);
      return { behavior: "allow", updatedInput: input };
    });
  }
  // 「ファイル編集は確認しない」の間は、Claude Code の ask ルールがあっても作業フォルダ内の編集は自動で許可する
  // (設定で「本体のルールに従う」にしていれば、ここでは許可せず確認を出す)
  if (chat.permissionMode === "acceptEdits" && chat.editRule !== "claude" && EDIT_TOOLS.has(toolName)) {
    const file = input?.file_path || input?.notebook_path;
    if (isEditableInCwd(chat.cwd, file)) {
      emit(chat, { t: "info", message: `自動で許可: ${toolName} ${path.relative(chat.cwd, path.resolve(chat.cwd, file))}` });
      audit(chat, toolName, input, opts, "自動で許可（ファイル編集は確認しない）");
      return Promise.resolve({ behavior: "allow", updatedInput: input });
    }
  }
  return askUser(chat, toolName, input, opts);
}

// 画面(カード・パネル)に確認を出して、答えを待つ
function askUser(chat, toolName, input, opts) {
  return new Promise((resolve) => {
    const reqId = randomUUID();
    // 「今後聞かない」を出してはいけない確認(suppressAlwaysAllowRule)では出さない
    const canAlways = toolName !== "AskUserQuestion" && !opts?.suppressAlwaysAllowRule;
    const suggestions = canAlways ? sessionSuggestions(opts?.suggestions) : [];
    const rule = canAlways ? ownRule(toolName, input) : null;
    // info は案件ボードにも出す(まだ答えていない確認の中身)
    const info =
      toolName === "AskUserQuestion"
        ? { kind: "question", questions: input.questions || [] }
        : {
            kind: "permission",
            tool: toolName,
            title: opts?.title || "",
            description: opts?.description || "",
            reason: opts?.decisionReason || "",
            input: briefInput(input),
            edit: editInfo(toolName, input),
            // 空なら「このセッション中は許可」は出さない
            always: suggestions.length ? suggestions.map(describeSuggestion) : rule ? [describeOwnRule(rule)] : [],
          };
    chat.pending.set(reqId, { resolve, toolName, input, info, suggestions, rule, opts });
    if (info.kind === "question") {
      emit(chat, { t: "question", reqId, questions: info.questions });
    } else {
      const { kind, ...rest } = info;
      emit(chat, { t: "permission", reqId, ...rest });
    }
    setStatus(chat, "waiting");
    opts?.signal?.addEventListener(
      "abort",
      () => {
        if (!chat.pending.delete(reqId)) return;
        emit(chat, { t: "permission_done", reqId, result: "cancelled" });
        resolve({ behavior: "deny", message: "キャンセルされました" });
      },
      { once: true },
    );
  });
}

function handleSdkMessage(chat, msg) {
  if (msg.parent_tool_use_id) return; // サブエージェント内部の出力は表示しない
  switch (msg.type) {
    case "prompt_suggestion":
      // 次に送りそうな文の候補(ターミナルの入力欄に薄く出るもの)。返信欄に出す
      if (typeof msg.suggestion === "string") chat.suggestion = msg.suggestion.slice(0, 500);
      break;
    case "system":
      if (msg.subtype === "init") {
        chat.sessionId = msg.session_id;
        if (chat.fromUi) addUiSession(msg.session_id);
        chat.model = msg.model;
        setStatus(chat, chat.status, { model: msg.model });
      }
      break;
    case "stream_event": {
      const e = msg.event;
      if (e?.type === "content_block_delta" && e.delta?.type === "text_delta") {
        emit(chat, { t: "delta", text: e.delta.text }, { store: false });
      }
      break;
    }
    case "assistant": {
      const blocks = Array.isArray(msg.message?.content) ? msg.message.content : [];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("\n\n");
      const tools = blocks.filter((b) => b.type === "tool_use").map((b) => ({ name: b.name, brief: toolBrief(b.name, b.input) }));
      if (text || tools.length) emit(chat, { t: "assistant", text, tools });
      break;
    }
    case "result":
      // total_cost_usd はセッション累計の見積もり(足し合わせない)
      if (typeof msg.total_cost_usd === "number") chat.costUsd = msg.total_cost_usd;
      if (msg.subtype !== "success") emit(chat, { t: "error", message: `ターン終了: ${msg.subtype}` });
      setStatus(chat, "idle", { costUsd: chat.costUsd });
      break;
  }
}

async function pump(chat) {
  try {
    for await (const msg of chat.q) handleSdkMessage(chat, msg);
    setStatus(chat, "ended");
  } catch (e) {
    emit(chat, { t: "error", message: String(e?.message || e) });
    setStatus(chat, "error");
  } finally {
    denyAllPending(chat, "セッションが終了しました");
  }
}

function denyAllPending(chat, message) {
  for (const [reqId, p] of chat.pending) {
    p.resolve({ behavior: "deny", message });
    emit(chat, { t: "permission_done", reqId, result: "cancelled" });
  }
  chat.pending.clear();
}

export async function startChat({ text, resume, cwd, permissionMode, fromUi = false }) {
  if (!text || typeof text !== "string") throw new Error("本文が空です");
  if (permissionMode && !PERMISSION_MODES[permissionMode]) throw new Error("不正な確認モードです");
  // セッションごとの指定 > ダッシュボード全体の設定
  const settings = await getSettings();
  const useChrome = settings.chromeMode === "on" || (settings.chromeMode === "follow" && (await claudeChromeDefault()) === true);
  const mode = permissionMode || settings.permissionMode;
  if (typeof cwd !== "string" || !cwd) throw new Error("作業フォルダを指定してください");
  const st = await stat(cwd).catch(() => null);
  if (!st?.isDirectory()) throw new Error("作業フォルダが存在しません");
  if (resume && !/^[\w-]+$/.test(resume)) throw new Error("不正なセッションIDです");

  const id = randomUUID();
  const chat = {
    id,
    cwd,
    resume: resume || null,
    sessionId: resume || null,
    title: text.split("\n")[0].slice(0, 60),
    status: "running",
    events: [],
    listeners: new Set(),
    pending: new Map(),
    suggestion: "", // 次に送りそうな文の候補
    sessionAllow: [], // 「このセッション中は許可」したルール(会話の間だけ)
    inbox: new Inbox(),
    q: null,
    createdAt: Date.now(),
    costUsd: 0,
    permissionMode: mode,
    modeOverride: !!permissionMode,
    editRule: settings.editRule,
    fromUi: fromUi === true,
  };
  chats.set(id, chat);
  chat.q = query({
    prompt: chat.inbox,
    options: {
      cwd,
      resume: resume || undefined,
      permissionMode: sdkMode(mode),
      includePartialMessages: true,
      promptSuggestions: true, // 返答のたびに「次に送りそうな文」の候補を受け取る
      // Claude in Chrome は設定ファイルでなく起動時の --chrome で有効になるので、ここで付ける
      ...(useChrome ? { extraArgs: { chrome: null } } : {}),
      canUseTool: (name, input, opts) => askPermission(chat, name, input, opts),
    },
  });
  emit(chat, { t: "user", text });
  setStatus(chat, "running");
  chat.inbox.push(userMessage(text));
  pump(chat);
  return id;
}

function get(id) {
  const c = chats.get(id);
  if (!c) throw new Error("チャットが見つかりません");
  return c;
}

export function sendMessage(id, text) {
  const chat = get(id);
  if (!text || typeof text !== "string") throw new Error("本文が空です");
  if (chat.status === "ended" || chat.status === "error") throw new Error("このチャットは終了しています");
  chat.suggestion = ""; // 送ったら候補は使い終わり
  emit(chat, { t: "user", text });
  setStatus(chat, "running");
  chat.inbox.push(userMessage(text));
}

export function respondPermission(id, reqId, { allow, always, message, answers }) {
  const chat = get(id);
  const p = chat.pending.get(reqId);
  if (!p) throw new Error("この確認はすでに処理済みです");
  chat.pending.delete(reqId);
  if (p.toolName === "AskUserQuestion") {
    p.resolve({ behavior: "allow", updatedInput: { questions: p.input.questions, answers: answers || {} } });
    emit(chat, { t: "permission_done", reqId, result: "answered", answers: answers || {} });
  } else if (allow && always && (p.suggestions?.length || p.rule)) {
    // ルール案があれば Claude Code にも渡す。Bash の完全一致は書式が崩れうるのでダッシュボード側だけで覚える
    const updates = p.suggestions?.length
      ? p.suggestions
      : p.rule.toolName !== "Bash"
        ? [{ type: "addRules", rules: [p.rule], behavior: "allow", destination: "session" }]
        : [];
    p.resolve({ behavior: "allow", updatedInput: p.input, ...(updates.length ? { updatedPermissions: updates } : {}) });
    if (p.rule) chat.sessionAllow.push(p.rule);
    const mode = p.suggestions?.find((s) => s.type === "setMode")?.mode;
    if (mode) chat.permissionMode = mode; // 画面の表示と自動許可の判定を合わせる
    emit(chat, { t: "permission_done", reqId, result: "allowedAlways", rules: p.info.always });
    audit(chat, p.toolName, p.input, p.opts, "あなたが許可（このセッション中は許可）");
  } else if (allow) {
    p.resolve({ behavior: "allow", updatedInput: p.input });
    emit(chat, { t: "permission_done", reqId, result: "allowed" });
    audit(chat, p.toolName, p.input, p.opts, "あなたが許可");
  } else {
    const m = (typeof message === "string" && message.trim()) || "ユーザーが拒否しました";
    p.resolve({ behavior: "deny", message: m });
    emit(chat, { t: "permission_done", reqId, result: "denied", message: m });
    audit(chat, p.toolName, p.input, p.opts, "あなたが拒否");
  }
  if (!chat.pending.size) setStatus(chat, "running");
}

// 実行中のセッションの確認モードを変える(このセッションだけの上書き)
export async function setChatMode(id, mode) {
  const chat = get(id);
  if (!PERMISSION_MODES[mode]) throw new Error("不正な確認モードです");
  await chat.q.setPermissionMode(sdkMode(mode));
  chat.permissionMode = mode;
  chat.modeOverride = true;
  // 状態(status)は変わらないので status イベントは出さない(出すと「返事待ち」通知が誤って鳴る)
  emit(chat, { t: "info", message: `確認モードを「${PERMISSION_MODES[mode]}」に変更しました` });
}

export async function interruptChat(id) {
  const chat = get(id);
  denyAllPending(chat, "ユーザーが中断しました");
  await chat.q.interrupt().catch(() => {});
  emit(chat, { t: "info", message: "中断しました" });
}

export function closeChat(id) {
  const chat = get(id);
  denyAllPending(chat, "チャットを終了しました");
  chat.inbox.close();
  try {
    chat.q.close();
  } catch {}
  setStatus(chat, "ended");
}

export function listChats() {
  return [...chats.values()]
    .map((c) => ({
      id: c.id,
      title: c.title,
      status: c.status,
      sessionId: c.sessionId,
      cwd: c.cwd,
      resume: c.resume,
      createdAt: c.createdAt,
      costUsd: c.costUsd,
      permissionMode: c.permissionMode,
      modeOverride: c.modeOverride,
      pending: [...c.pending].map(([reqId, p]) => ({ reqId, ...p.info })),
      suggestion: c.status === "idle" ? c.suggestion : "",
      replies: c.events.filter((e) => e.t === "assistant").length, // 増えたら画面がボードを読み直す
    }))
    .sort((a, b) => b.createdAt - a.createdAt);
}

export function subscribe(id, listener) {
  const chat = get(id);
  for (const ev of chat.events) listener(ev);
  chat.listeners.add(listener);
  return () => chat.listeners.delete(listener);
}

export function closeAll() {
  for (const c of chats.values()) {
    try {
      c.inbox.close();
      c.q.close();
    } catch {}
  }
}
