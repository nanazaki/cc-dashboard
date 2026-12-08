// 履歴: ~/.claude/projects/*/*.jsonl を読み取り専用で走査し、会話本文と集計値を索引化する
// - ファイルは追記型なので、前回読んだバイト位置から差分だけ読む
// - 巨大な行(api-request-blob 等)は先頭だけ見て読み飛ばす
// - 集計(トークン・作業時間・モデル・ブランチ・編集ファイル)は jsonl の記録を数えるだけで、APIは呼ばない
import { createReadStream } from "node:fs";
import { readdir, stat, rm } from "node:fs/promises";
import path from "node:path";
import { claudeDir, projectLabel } from "./board.mjs";
import { loadArchive, saveArchive, archiveFile } from "./archive.mjs";
import { uiSessionIds } from "./uiSessions.mjs";
import { READ_VERBS, stopHit } from "./autoAllow.mjs";
import { createInterface } from "node:readline";

const IDLE_GAP_MS = 15 * 60_000; // これ以上間が空いたら作業時間に数えない
const STALL_MS = 3 * 60_000; // Claudeの番なのにこれ以上動きがなければ「止まっている」
const REQUEST_MS = 30 * 60_000; // Claudeへ依頼を送って返答待ち中(返答を書いている最中)は、ここまで「作業中」とみなす
const DORMANT_MS = 2 * 60 * 60_000; // 最後の動きからこれ以上たてば「休止中」
const MEMORY_PATH = /projects[\\/]([^\\/]+)[\\/]memory[\\/]([^\\/]+\.md)$/;
const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

const sessions = new Map(); // key: `${project}/${id}`
let indexing = null;
const TURN_MAX = 200; // カードに出す「このやり取りの流れ」の上限(件)
let archiveLoaded = false;

function newSession(project, id, file) {
  return {
    key: `${project}/${id}`,
    project,
    projectLabel: projectLabel(project),
    id,
    file,
    offset: 0,
    size: 0,
    title: "",
    cwd: "",
    start: 0,
    end: 0,
    messages: [],
    hay: null,
    archived: false, // true: jsonl が無く控えからの表示
    dirty: false, // true: 控えへの保存が必要
    // 集計
    lastTs: 0,
    segments: [], // 作業区間 [開始ms, 終了ms](間が IDLE_GAP_MS 未満なら同じ区間)
    usage: new Map(), // APIレスポンスID -> { day, i, cw, cr, o } (同じIDの重複記録を1回に数える)
    tokensByDay: {}, // "YYYY-MM-DD" -> { i, cw, cr, o }
    models: {},
    branch: "",
    files: {}, // 編集したファイル -> 回数
    ops: [], // 変更履歴タブ用: ファイル編集・コマンド・MCP の書き込み系(いつ・何に。中身は持たない)
    opIds: new Set(), // 同じ操作を二重に数えないため(控えには入れない)
    commits: 0,
    entry: "", // 起動元: "cli"(ターミナル) / "sdk-cli"(プログラムから) など。最初の記録で決める
    skills: [], // 使ったスキル(新しいものが末尾、重複なし)
    context: 0, // 直近の応答時のコンテキスト量(入力+キャッシュ)
    contextTs: 0,
    // 稼働状態
    turn: "", // "claude": Claudeの番 / "user": 自分の番
    // Claudeの番の中の段階: "request"(返答を書いている最中) / "tool"(ツール実行中か許可待ち) / "next"(次の依頼を送る直前)
    phase: "",
    lastEventTs: 0,
    memoryFiles: new Set(), // 編集した案件メモリー "<project>/<file>.md"
  };
}

function fromArchive(rec) {
  const s = newSession(rec.project, rec.id, null);
  Object.assign(s, {
    title: rec.title || "",
    cwd: rec.cwd || "",
    start: rec.start || 0,
    end: rec.end || 0,
    messages: rec.messages,
    segments: rec.stats?.segments || [],
    tokensByDay: rec.stats?.tokensByDay || {},
    models: rec.stats?.models || {},
    branch: rec.stats?.branch || "",
    files: rec.stats?.files || {},
    commits: rec.stats?.commits || 0,
    memoryFiles: new Set(rec.stats?.memoryFiles || []),
    entry: rec.stats?.entry || "",
    skills: rec.stats?.skills || [],
    context: rec.stats?.context || 0,
    ops: rec.stats?.ops || [],
  });
  s.archived = true;
  return s;
}

export function statsForArchive(s) {
  return {
    segments: s.segments,
    tokensByDay: s.tokensByDay,
    models: s.models,
    branch: s.branch,
    files: s.files,
    commits: s.commits,
    memoryFiles: [...s.memoryFiles],
    entry: s.entry,
    skills: s.skills,
    context: s.context,
    ops: s.ops, // 会話の記録が消えた後も、変更履歴を追えるように
  };
}

// 案件ボードに出してよいセッションか: ターミナル起動、または画面から始めたもの
// (テストやスクリプトなど、こちらの指示なしにSDKで起動したものは出さない)
function boardVisible(s, uiIds) {
  // SDK から起動した会話(sdk-cli / sdk-ts など)は、画面から始めたものだけ出す。ターミナル(cli)は常に出す
  return !String(s.entry || "").startsWith("sdk-") || uiIds.has(s.id);
}

function event(s, ts, turn, phase = "") {
  if (ts && ts >= s.lastEventTs) {
    s.lastEventTs = ts;
    if (turn) {
      s.turn = turn;
      s.phase = phase;
    }
  } else if (!ts && turn) {
    s.turn = turn;
    s.phase = phase;
  }
}

export function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function userText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  if (content.some((b) => b?.type === "tool_result")) return "";
  return content
    .filter((b) => b?.type === "text" && typeof b.text === "string")
    .map((b) => b.text)
    .join("\n");
}

function cleanUserText(t) {
  const cmd = t.match(/<command-name>([^<]*)<\/command-name>/);
  if (cmd) {
    const args = t.match(/<command-args>([^<]*)<\/command-args>/)?.[1]?.trim();
    return `[コマンド] ${cmd[1].trim()}${args ? " " + args : ""}`;
  }
  if (/^\s*<local-command-(stdout|stderr|caveat)>/.test(t)) return "";
  return t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, "").trim();
}

// 活動時刻を記録し、作業区間と開始・終了時刻を更新する
function touch(s, ts) {
  if (!ts) return;
  if (!s.start || ts < s.start) s.start = ts;
  if (ts > s.end) s.end = ts;
  if (ts <= s.lastTs) return;
  const last = s.segments[s.segments.length - 1];
  if (last && ts - s.lastTs < IDLE_GAP_MS) last[1] = ts;
  else s.segments.push([ts, ts]);
  s.lastTs = ts;
}

function addTokens(s, day, u, sign) {
  const t = (s.tokensByDay[day] ||= { i: 0, cw: 0, cr: 0, o: 0 });
  t.i += sign * u.i;
  t.cw += sign * u.cw;
  t.cr += sign * u.cr;
  t.o += sign * u.o;
}

function accountAssistant(s, j, ts) {
  const m = j.message || {};
  const id = m.id;
  const u = m.usage;
  if (id && u && m.model !== "<synthetic>") {
    const rec = {
      day: dayKey(ts || Date.now()),
      i: u.input_tokens || 0,
      cw: u.cache_creation_input_tokens || 0,
      cr: u.cache_read_input_tokens || 0,
      o: u.output_tokens || 0,
    };
    const prev = s.usage.get(id);
    if (prev) addTokens(s, prev.day, prev, -1);
    else s.models[m.model] = (s.models[m.model] || 0) + 1;
    s.usage.set(id, rec);
    addTokens(s, rec.day, rec, 1);
    if (ts >= s.contextTs) {
      s.context = rec.i + rec.cw + rec.cr;
      s.contextTs = ts;
    }
  }
  for (const b of Array.isArray(m.content) ? m.content : []) {
    if (b?.type !== "tool_use") continue;
    if (b.name === "Skill" && typeof b.input?.skill === "string") {
      s.skills = s.skills.filter((x) => x !== b.input.skill).concat(b.input.skill).slice(-10);
    }
    if (EDIT_TOOLS.has(b.name)) {
      const f = b.input?.file_path || b.input?.notebook_path;
      if (f) s.files[f] = (s.files[f] || 0) + 1;
      const mm = typeof f === "string" && f.match(MEMORY_PATH);
      if (mm) s.memoryFiles.add(`${mm[1]}/${mm[2]}`);
    } else if ((b.name === "Bash" || b.name === "PowerShell") && /\bgit\s+commit\b/.test(b.input?.command || "")) {
      s.commits++;
    }
  }
}

function processLine(s, buf) {
  const head = buf.subarray(0, 400).toString("latin1");
  if (head.startsWith('{"type":"ai-title"')) {
    try {
      const j = JSON.parse(buf.toString("utf8"));
      if (j.aiTitle && j.aiTitle !== s.title) {
        s.title = j.aiTitle;
        s.dirty = true;
      }
    } catch {}
    return;
  }
  // Claudeへの依頼の送信(本体のスレッドのみ) → 返答を書いている最中
  if (head.startsWith('{"type":"api-request","')) {
    if (!/"querySource":"(repl_main_thread|sdk)"/.test(head)) return;
    const m = head.match(/"timestamp":"([^"]+)"/);
    const ts = m ? Date.parse(m[1]) || 0 : 0;
    touch(s, ts);
    event(s, ts, "claude", "request");
    return;
  }
  if (!head.startsWith('{"parentUuid"')) return;
  if (head.includes('"isSidechain":true')) return;
  // ターン終了の記録 → 自分の番
  if (head.includes('"subtype":"turn_duration"')) {
    try {
      const j = JSON.parse(buf.toString("utf8"));
      const ts = Date.parse(j.timestamp) || 0;
      touch(s, ts);
      event(s, ts, "user");
    } catch {}
    return;
  }
  const isUser = head.includes('"type":"user"');
  // assistant行は "type" が message の後ろに来るため role で判定する
  const isAsst = !isUser && head.includes('"role":"assistant"');
  if (!isUser && !isAsst) return;
  if (isUser && head.includes('"tool_result"')) {
    // ツール結果(大きいことが多い)は本文を読まず、末尾の時刻だけ拾う → まだClaudeの番
    const tail = buf.subarray(Math.max(0, buf.length - 800)).toString("latin1");
    const m = tail.match(/"timestamp":"([^"]+)"/);
    const ts = m ? Date.parse(m[1]) || 0 : 0;
    touch(s, ts);
    event(s, ts, "claude", "next");
    return;
  }

  let j;
  try {
    j = JSON.parse(buf.toString("utf8"));
  } catch {
    return;
  }
  if (j.isSidechain) return;
  if (!s.entry && j.entrypoint) s.entry = j.entrypoint;
  const ts = Date.parse(j.timestamp) || 0;
  touch(s, ts);
  if (j.gitBranch && j.gitBranch !== "HEAD") s.branch = j.gitBranch;
  s.dirty = true;

  if (j.type === "assistant") {
    accountAssistant(s, j, ts);
    const stop = j.message?.stop_reason;
    if (stop === "end_turn") event(s, ts, "user");
    else event(s, ts, "claude", stop === "tool_use" ? "tool" : "next");
  }
  if (j.isMeta) return;

  if (j.type === "user") {
    const raw = userText(j.message?.content);
    if (/^\[Request interrupted/.test(raw)) event(s, ts, "user"); // 中断 → 自分の番
    // 人が送った依頼だけを残す(通知・自動継続・引き継ぎ要約・中断マーカーは除く)
    if (j.origin && j.origin.kind !== "human") return;
    const text = cleanUserText(raw);
    if (!text) return;
    if (!j.origin && /^(This session is being continued|\[Request interrupted)/.test(text)) return;
    if (!text.startsWith("[コマンド]")) event(s, ts, "claude", "next"); // 依頼を送った → Claudeの番
    if (!s.cwd && j.cwd) s.cwd = j.cwd;
    s.messages.push({ role: "user", ts, text, tools: {} });
    s.flow = []; // 新しい依頼 → このやり取りの流れを数え直す
    s.hay = null;
  } else if (j.type === "assistant") {
    const blocks = Array.isArray(j.message?.content) ? j.message.content : [];
    const texts = [];
    const tools = {};
    // このやり取りの流れ(文章とツールを起きた順に。メモリ上だけ・直近 TURN_MAX 件)
    const turn = s.flow || (s.flow = []);
    for (const b of blocks) {
      if (b?.type === "text" && b.text) {
        texts.push(b.text);
        const t = b.text.trim();
        if (t) turn.push({ ts, k: "text", text: t.length > 3000 ? "…" + t.slice(-3000) : t });
      } else if (b?.type === "tool_use" && b.name) {
        tools[b.name] = (tools[b.name] || 0) + 1;
        turn.push({ ts, k: "tool", ...describeAct(b.name, b.input), ...flowEdit(b.name, b.input) });
        const op = opOf(b.name, b.input, ts, b.id);
        if (op && !s.opIds.has(op.id)) {
          s.opIds.add(op.id);
          s.ops.push(op);
        }
      }
    }
    if (turn.length > TURN_MAX) turn.splice(0, turn.length - TURN_MAX);
    if (!texts.length && !Object.keys(tools).length) return;
    const last = s.messages[s.messages.length - 1];
    if (last && last.role === "assistant") {
      // 連続するassistant記録は1つの吹き出しにまとめる
      if (texts.length) last.text = last.text ? `${last.text}\n\n${texts.join("\n\n")}` : texts.join("\n\n");
      for (const [k, v] of Object.entries(tools)) last.tools[k] = (last.tools[k] || 0) + v;
      last.ts = ts || last.ts;
    } else {
      s.messages.push({ role: "assistant", ts, text: texts.join("\n\n"), tools });
    }
    s.hay = null;
  }
}

// offset から末尾の完全な行までを読む。途中で切れている最終行は次回に回す
function readFrom(s) {
  return new Promise((resolve, reject) => {
    let rest = Buffer.alloc(0);
    let offset = s.offset;
    const stream = createReadStream(s.file, { start: s.offset });
    stream.on("data", (chunk) => {
      const buf = rest.length ? Buffer.concat([rest, chunk]) : chunk;
      let pos = 0;
      let nl;
      while ((nl = buf.indexOf(0x0a, pos)) !== -1) {
        if (nl > pos) processLine(s, buf.subarray(pos, nl));
        offset += nl - pos + 1;
        pos = nl + 1;
      }
      rest = buf.subarray(pos);
    });
    stream.on("end", () => {
      s.offset = offset;
      resolve();
    });
    stream.on("error", reject);
  });
}

async function doIndex() {
  if (!archiveLoaded) {
    archiveLoaded = true;
    for (const rec of await loadArchive()) sessions.set(`${rec.project}/${rec.id}`, fromArchive(rec));
  }
  await scanJsonl();
  // 変化したセッションの控えを保存
  for (const s of sessions.values()) {
    if (!s.dirty || !s.messages.length) continue;
    try {
      await saveArchive(s, statsForArchive(s));
      s.dirty = false;
    } catch (e) {
      console.error(`控えの保存に失敗: ${s.key}`, e.message);
    }
  }
}

async function scanJsonl() {
  const root = path.join(claudeDir(), "projects");
  let dirs = [];
  try {
    dirs = await readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const alive = new Set();
  for (const d of dirs) {
    if (!d.isDirectory()) continue;
    let files = [];
    try {
      files = await readdir(path.join(root, d.name));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".jsonl")) continue;
      const id = f.slice(0, -6);
      const file = path.join(root, d.name, f);
      const key = `${d.name}/${id}`;
      alive.add(key);
      let st;
      try {
        st = await stat(file);
      } catch {
        continue;
      }
      let s = sessions.get(key);
      // 控えから読んだものは jsonl があればそちらで作り直す
      if (!s || s.archived || st.size < s.offset) {
        s = newSession(d.name, id, file);
        sessions.set(key, s);
      }
      if (st.size === s.size) continue;
      try {
        await readFrom(s);
        s.size = st.size;
      } catch {
        // 読めないファイルは次回に再挑戦
      }
    }
  }
  // jsonl が消えたセッションは削除せず控え扱いにする
  for (const [k, s] of sessions) {
    if (!alive.has(k) && !s.archived) {
      s.archived = true;
      s.file = null;
    }
  }
}

export function ensureIndex() {
  if (!indexing) indexing = doIndex().finally(() => (indexing = null));
  return indexing;
}

function titleOf(s) {
  if (s.title) return s.title;
  const first = s.messages.find((m) => m.role === "user");
  return first ? first.text.split("\n")[0].slice(0, 80) : "(本文なし)";
}

function snippet(s, terms) {
  for (const m of s.messages) {
    const low = m.text.toLowerCase();
    const i = low.indexOf(terms[0]);
    if (i !== -1) {
      const from = Math.max(0, i - 40);
      return (from > 0 ? "…" : "") + m.text.slice(from, i + terms[0].length + 60).replace(/\s+/g, " ") + "…";
    }
  }
  return "";
}

function sumTokens(days) {
  const t = { i: 0, cw: 0, cr: 0, o: 0 };
  for (const d of days) {
    if (!d) continue;
    t.i += d.i;
    t.cw += d.cw;
    t.cr += d.cr;
    t.o += d.o;
  }
  t.total = t.i + t.cw + t.cr + t.o;
  return t;
}

function workMs(segments, from = -Infinity, to = Infinity) {
  let ms = 0;
  for (const [a, b] of segments) ms += Math.max(0, Math.min(b, to) - Math.max(a, from));
  return ms;
}

function topModel(models) {
  return Object.entries(models).sort((a, b) => b[1] - a[1])[0]?.[0] || "";
}

// 自分で付けた題名(サーバーが board.json から読んで渡す)。Claude の題名(title)とは別に返す
let customTitles = {};
export function setCustomTitles(map) {
  customTitles = map && typeof map === "object" ? map : {};
}

function summary(s, terms) {
  const first = s.messages.find((m) => m.role === "user");
  return {
    key: s.key,
    id: s.id,
    project: s.project,
    projectLabel: s.projectLabel,
    title: titleOf(s),
    customTitle: customTitles[s.key] || "",
    firstPrompt: first ? first.text.slice(0, 160) : "",
    cwd: s.cwd,
    start: s.start,
    end: s.end,
    userCount: s.messages.filter((m) => m.role === "user").length,
    assistantCount: s.messages.filter((m) => m.role === "assistant").length,
    archived: s.archived,
    tokens: sumTokens(Object.values(s.tokensByDay)),
    workMs: workMs(s.segments),
    model: topModel(s.models),
    branch: s.branch,
    fileCount: Object.keys(s.files).length,
    commits: s.commits,
    snippet: terms.length ? snippet(s, terms) : "",
  };
}

export async function searchSessions(q = "", limit = 300) {
  await ensureIndex();
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const out = [];
  for (const s of sessions.values()) {
    if (!s.messages.length) continue;
    if (terms.length) {
      if (!s.hay) s.hay = (s.title + "\n" + s.messages.map((m) => m.text).join("\n")).toLowerCase();
      const own = (customTitles[s.key] || "").toLowerCase(); // 自分で付けた題名でも引っかかるように
      if (!terms.every((t) => s.hay.includes(t) || own.includes(t))) continue;
    }
    out.push(summary(s, terms));
  }
  out.sort((a, b) => b.end - a.end);
  return { total: out.length, items: out.slice(0, limit) };
}

// チャットの作業フォルダ候補: 履歴に出てくる cwd を新しい順に
export async function listCwds() {
  await ensureIndex();
  const latest = new Map();
  for (const s of sessions.values()) {
    if (s.cwd && (latest.get(s.cwd) || 0) < s.end) latest.set(s.cwd, s.end);
  }
  return [...latest.entries()].sort((a, b) => b[1] - a[1]).map(([cwd]) => cwd);
}

// ターミナル起動用: セッションのIDと作業フォルダ
export async function sessionTarget(key) {
  await ensureIndex();
  const s = sessions.get(key);
  return s && !s.archived ? { sessionId: s.id, cwd: s.cwd } : null;
}

export async function getSession(key) {
  await ensureIndex();
  const s = sessions.get(key);
  if (!s) return null;
  return {
    ...summary(s, []),
    models: s.models,
    files: Object.entries(s.files)
      .sort((a, b) => b[1] - a[1])
      .map(([file, count]) => ({ file, count })),
    messages: s.messages,
  };
}

// 稼働状態: working(作業中) / stalled(止まっている) / waiting(返事待ち) / dormant(休止中) / none(記録なし)
function liveState(s, now) {
  if (s.archived || !s.lastEventTs) return "none";
  const age = now - s.lastEventTs;
  if (age > DORMANT_MS) return "dormant";
  if (s.turn === "claude") return age < (s.phase === "request" ? REQUEST_MS : STALL_MS) ? "working" : "stalled";
  return "waiting";
}

// 「止まっている」「作業中」の中身の説明
function phaseNote(s, state) {
  if (state === "stalled") {
    if (s.phase === "tool") return "許可待ちか、時間のかかるコマンドを実行中";
    if (s.phase === "request") return "Claudeの返答が30分以上ありません";
    return "3分以上記録がありません";
  }
  if (state === "working") {
    if (s.phase === "request") return "返答を書いています";
    if (s.phase === "tool") return "ツールを実行しています";
  }
  return "";
}

const CHAT_STATE = { running: "working", waiting: "permission", idle: "waiting" };

// セッションカード用の詳細(記事のダッシュボードのカードに相当)
function sessionDetail(s) {
  const users = s.messages.filter((m) => m.role === "user");
  return {
    start: s.start,
    workMs: workMs(s.segments),
    tokens: sumTokens(Object.values(s.tokensByDay)).total,
    context: s.context,
    model: topModel(s.models),
    branch: s.branch,
    skills: s.skills.slice(-3).reverse(),
    fileCount: Object.keys(s.files).length,
    commits: s.commits,
    requests: users.length,
    recent: users.slice(-4).map((m) => ({ ts: m.ts, text: m.text.split("\n")[0].slice(0, 90) })),
  };
}

// 最後のやり取り: 最後の依頼の冒頭、Claudeの最後の返答の末尾、末尾にある質問文
// (要約ではなく記録の切り出しなので、APIは呼ばない)
// ツールの使用を短い一行にする(例: "Bash" / "npm test")
function describeAct(name, input = {}) {
  const mcp = name.match(/^mcp__([^_]+(?:_[^_]+)*?)__(.+)$/);
  const tool = mcp ? `${mcp[1]}: ${mcp[2]}` : name;
  const raw =
    input.command ?? input.file_path ?? input.notebook_path ?? input.pattern ?? input.url ?? input.query ?? input.description ?? input.prompt ??
    Object.values(input || {}).find((v) => typeof v === "string") ?? ""; // MCPツールなどは最初の文字列の引数
  const what = String(typeof raw === "string" ? raw : JSON.stringify(raw)).replace(/\s+/g, " ").trim();
  return { tool, what: what.length > 100 ? what.slice(0, 100) + "…" : what };
}

// ---- 変更履歴タブ ----
// 変更にかかわる操作だけを拾う: ファイル編集・コマンド・MCP の書き込み系(読むだけのものは除く)
function opOf(name, input = {}, ts, id) {
  if (!id) return null;
  if (EDIT_TOOLS.has(name)) return { ts, id, tool: name, kind: "edit", target: String(input.file_path || input.notebook_path || "") };
  if (name === "Bash" || name === "PowerShell") return { ts, id, tool: name, kind: "cmd", target: String(input.command || "").slice(0, 500) };
  const mcp = name.match(/^mcp__(.+?)__(.+)$/);
  if (mcp && !READ_VERBS.test(mcp[2])) return { ts, id, tool: name, kind: "mcp", target: describeAct(name, input).what };
  return null;
}

// 設定にかかわる変更か: 作業フォルダの外のファイル・設定ファイル・止めるコマンドに当たるコマンド
const SETTING_PATH = /([\\/])(\.claude|\.ssh|\.aws|\.config|\.vscode|AppData|Windows|Program Files( \(x86\))?|ProgramData)([\\/]|$)|(settings(\.local)?\.json|\.gitconfig|\.npmrc|\.env(\.[\w-]+)?|hosts|\.bashrc|\.zshrc|\.profile|profile\.ps1|\.claude\.json)$/i;
const SETTING_CMD = /\bgit\s+config\s+(--global|--system)|\bnpm\s+config\s+set\b|\[Environment\]::SetEnvironmentVariable/i;
function settingWhy(op, cwd, stopCmds) {
  if (op.kind === "edit") {
    const abs = cwd ? path.resolve(cwd, op.target) : op.target;
    if (SETTING_PATH.test(abs)) return "設定ファイル";
    if (cwd) {
      const rel = path.relative(cwd, abs);
      if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return "作業フォルダの外";
    }
    return "";
  }
  if (op.kind === "cmd") {
    const hit = stopHit(op.target, stopCmds);
    if (hit) return `止めるコマンド（${hit}）`;
    if (SETTING_CMD.test(op.target)) return "設定を変えるコマンド";
  }
  return "";
}

// 全セッションの変更を新しい順に。how: 許可の記録(toolUseId -> 記録)、uiIds: 画面から始めた会話
export async function listChanges({ days = 7, kind = "", q = "", settingOnly = false, stopCmds = [], audit = new Map() } = {}) {
  await ensureIndex();
  const uiIds = await uiSessionIds();
  const since = days > 0 ? Date.now() - days * 86_400_000 : 0;
  const terms = String(q).toLowerCase().split(/\s+/).filter(Boolean);
  const items = [];
  for (const s of sessions.values()) {
    if (!s.ops?.length || !boardVisible(s, uiIds)) continue;
    const title = customTitles[s.key] || titleOf(s);
    for (const op of s.ops) {
      if (op.ts < since || (kind && op.kind !== kind)) continue;
      const setting = settingWhy(op, s.cwd, stopCmds);
      if (settingOnly && !setting) continue;
      if (terms.length) {
        const hay = `${op.target}\n${op.tool}\n${title}\n${s.cwd}`.toLowerCase();
        if (!terms.every((t) => hay.includes(t))) continue;
      }
      const a = audit.get(op.id);
      const how = a ? a.how : uiIds.has(s.id) ? "確認なしで実行（確認方法の設定で許可）" : "ターミナル（許可の記録なし）";
      items.push({ ...op, key: s.key, title, cwd: s.cwd, archived: s.archived, setting, how });
    }
  }
  items.sort((a, b) => b.ts - a.ts);
  // ファイル別のまとめ(編集だけ)
  const files = new Map();
  for (const it of items) {
    if (it.kind !== "edit") continue;
    const k = path.resolve(it.cwd || "", it.target).toLowerCase();
    if (!files.has(k)) files.set(k, { file: path.resolve(it.cwd || "", it.target), count: 0, last: 0, sessions: new Set(), setting: "" });
    const f = files.get(k);
    f.count++;
    f.last = Math.max(f.last, it.ts);
    f.sessions.add(it.title);
    if (it.setting) f.setting = it.setting;
  }
  return {
    total: items.length,
    items: items.slice(0, 3000),
    files: [...files.values()].sort((a, b) => b.last - a.last).map((f) => ({ ...f, sessions: [...f.sessions] })),
  };
}

// 1件の中身(差分・コマンド全文)。会話の記録を読み直して探す(記録が消えていれば出せない)
export async function changeDetail(key, id) {
  await ensureIndex();
  const s = sessions.get(key);
  if (!s || typeof id !== "string" || !/^[\w-]{1,100}$/.test(id)) throw Object.assign(new Error("見つかりません"), { status: 404 });
  if (!s.file) return { gone: true };
  const rl = createInterface({ input: createReadStream(s.file, { encoding: "utf8" }), crlfDelay: Infinity });
  const cut = (v, n = 20000) => (typeof v === "string" ? v.slice(0, n) : v === undefined ? "" : JSON.stringify(v, null, 1).slice(0, n));
  for await (const line of rl) {
    if (!line.includes(id) || !line.includes('"tool_use"')) continue;
    try {
      const b = (JSON.parse(line).message?.content || []).find((x) => x?.type === "tool_use" && x.id === id);
      if (!b) continue;
      rl.close();
      const i = b.input || {};
      if (b.name === "Edit") return { tool: b.name, pairs: [{ old: cut(i.old_string), new: cut(i.new_string) }] };
      if (b.name === "MultiEdit") return { tool: b.name, pairs: (i.edits || []).slice(0, 50).map((e) => ({ old: cut(e.old_string), new: cut(e.new_string) })) };
      if (b.name === "Write") return { tool: b.name, write: cut(i.content) };
      if (b.name === "Bash" || b.name === "PowerShell") return { tool: b.name, text: cut(i.command) };
      return { tool: b.name, text: cut(i) };
    } catch {}
  }
  return { gone: true };
}

// 流れの欄で差分(＋行・−行)を出すための編集前後の文字列(長すぎる分は切る)
// Write は全文を持たず行数だけにする
function flowEdit(name, input = {}) {
  const cut = (v) => (typeof v === "string" ? v.slice(0, 1500) : "");
  if (name === "Edit") return { pairs: [{ old: cut(input.old_string), new: cut(input.new_string) }] };
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    return { pairs: input.edits.slice(0, 5).map((e) => ({ old: cut(e?.old_string), new: cut(e?.new_string) })) };
  }
  if (name === "Write" && typeof input.content === "string") return { lines: input.content.split("\n").length };
  return {};
}
const itemSize = (x) =>
  (x.text || x.what || "").length + 20 + (x.pairs || []).reduce((n, p) => n + p.old.length + p.new.length, 0);

// 最後の依頼の後に Claude が返し始めていれば、その流れ(なければ空)
// ボードのデータが膨らまないよう、末尾から合計 16000 文字ほどまでに絞る(差分も含む)
function turnLog(s) {
  if (s.messages[s.messages.length - 1]?.role !== "assistant") return [];
  const all = s.flow || [];
  let size = 0;
  let i = all.length;
  while (i > 0 && size < 16000) size += itemSize(all[--i]);
  return all.slice(i);
}

// 案件ボード用: 作業中のカードの流れだけを読み直して返す(3秒ごとに呼ばれる)
// 索引作成と同時に同じファイルを読まないよう、indexing を鍵として使う
export async function sessionProgress(keys) {
  if (indexing) await indexing;
  if (!indexing) indexing = refreshSessions(keys).finally(() => (indexing = null));
  await indexing;
  const out = {};
  for (const k of keys) {
    const s = sessions.get(k);
    if (s) out[k] = { log: turnLog(s) };
  }
  return out;
}
async function refreshSessions(keys) {
  for (const k of keys) {
    const s = sessions.get(k);
    if (!s || s.archived || !s.file) continue;
    let st;
    try {
      st = await stat(s.file);
    } catch {
      continue;
    }
    if (st.size === s.size || st.size < s.offset) continue; // 縮んだファイルは通常の索引作成に任せる
    try {
      await readFrom(s);
      s.size = st.size;
    } catch {}
  }
}

function lastExchange(s) {
  const msgs = s.messages;
  const lastUser = [...msgs].reverse().find((m) => m.role === "user");
  const lastIdx = msgs.length - 1;
  const lastAsst = msgs[lastIdx]?.role === "assistant" && msgs[lastIdx].text ? msgs[lastIdx] : null; // 依頼の後に返答があるときだけ
  const out = { user: "", reply: "", question: "", replyTs: 0, log: turnLog(s) };
  if (lastUser) out.user = lastUser.text.replace(/\s+/g, " ").slice(0, 160);
  if (lastAsst) {
    const lines = lastAsst.text
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l && !/^(\|?[-:| ]+\|?|```.*)$/.test(l)); // 表の区切り行・コード囲みは除く
    // カードでスクロールして読めるよう全文を渡す(長すぎる分は先頭を省く)
    const full = lines.join("\n");
    out.reply = full.length > 6000 ? "…" + full.slice(-6000) : full;
    out.replyTs = lastAsst.ts;
    // 末尾の数行から「？」で終わる文を質問として拾う
    for (const l of lines.slice(-8).reverse()) {
      const plain = l.replace(/[*_`#>]/g, "").replace(/^[-・\d.)\s]+/, "").trim();
      const m = plain.match(/[^。！!？?]*[？?]\s*$/);
      if (m && m[0].trim().length > 3) {
        out.question = m[0].trim().slice(-200);
        break;
      }
    }
  }
  return out;
}

// 案件ボード用: 各メモリーに「最後に触ったセッション」とその稼働状態を付ける
// 候補 = メモリーを作ったセッション(originSessionId) + メモリーを編集したセッション
export async function attachLive(items, chats = []) {
  await ensureIndex();
  const uiIds = await uiSessionIds();
  const now = Date.now();
  const byId = new Map();
  const byMemory = new Map();
  for (const s of sessions.values()) {
    if (!boardVisible(s, uiIds)) continue;
    byId.set(s.id, s);
    for (const m of s.memoryFiles) {
      if (!byMemory.has(m)) byMemory.set(m, []);
      byMemory.get(m).push(s);
    }
  }
  const chatBySession = new Map(chats.filter((c) => c.sessionId).map((c) => [c.sessionId, c]));
  // プロジェクトフォルダごとの最新の作業フォルダ(新しいセッションを始めるときの既定)
  const projectCwd = new Map();
  for (const s of sessions.values()) {
    if (!s.cwd) continue;
    const cur = projectCwd.get(s.project);
    if (!cur || cur.end < s.end) projectCwd.set(s.project, { cwd: s.cwd, end: s.end });
  }
  for (const it of items) {
    it.projectCwd = projectCwd.get(it.project)?.cwd || "";
    const cands = new Set(byMemory.get(it.id) || []);
    const origin = it.originSessionId && byId.get(it.originSessionId);
    if (origin) cands.add(origin);
    if (!cands.size) {
      it.live = { state: "none" };
      continue;
    }
    const last = (s) => s.lastEventTs || s.end;
    const s = [...cands].sort((a, b) => last(b) - last(a))[0];
    let state = liveState(s, now);
    const c = chatBySession.get(s.id);
    if (c && CHAT_STATE[c.status]) state = CHAT_STATE[c.status]; // ダッシュボードのチャットは正確な状態を優先
    else if (c && state !== "none") state = "dormant"; // ダッシュボードで終了したチャット
    it.live = {
      state,
      sessionKey: s.key,
      sessionId: s.id,
      cwd: s.cwd,
      archived: s.archived,
      chatId: c && CHAT_STATE[c.status] ? c.id : null,
      pending: (c && c.status === "waiting" && c.pending) || [],
      suggestion: (c && c.status === "idle" && c.suggestion) || "", // 返信欄に薄く出す候補
      title: titleOf(s),
      customTitle: customTitles[s.key] || "",
      lastTs: last(s),
      sessions: cands.size,
      note: c && CHAT_STATE[c.status] ? "" : phaseNote(s, state),
      exchange: lastExchange(s),
      detail: sessionDetail(s),
    };
  }
}

// 案件ボード用: ボードに出すセッション(自分で閉じない限り、休止中や記録が消えたものも出す)
// 返答が1件もないもの・テストで動かした SDK の会話は出さない。閉じる/自動で隠すは画面側で振り分ける
export async function activeSessions(chats = []) {
  await ensureIndex();
  const uiIds = await uiSessionIds();
  const now = Date.now();
  const chatBySession = new Map(chats.filter((c) => c.sessionId).map((c) => [c.sessionId, c]));
  const out = [];
  for (const s of sessions.values()) {
    if (!boardVisible(s, uiIds)) continue;
    if (!s.messages.some((m) => m.role === "assistant")) continue;
    let state = liveState(s, now);
    const c = chatBySession.get(s.id);
    if (c && CHAT_STATE[c.status]) state = CHAT_STATE[c.status];
    else if (c && state !== "none") state = "dormant"; // ダッシュボードで終了した会話
    out.push({
      state,
      sessionKey: s.key,
      sessionId: s.id,
      project: s.project,
      cwd: s.cwd,
      archived: s.archived, // true: 会話の記録が消えて控えだけ(再開できない)
      chatId: c && CHAT_STATE[c.status] ? c.id : null,
      pending: (c && c.status === "waiting" && c.pending) || [],
      suggestion: (c && c.status === "idle" && c.suggestion) || "", // 返信欄に薄く出す候補
      title: titleOf(s),
      customTitle: customTitles[s.key] || "",
      lastTs: s.lastEventTs || s.end,
      note: c && CHAT_STATE[c.status] ? "" : phaseNote(s, state),
      exchange: lastExchange(s),
      detail: sessionDetail(s),
    });
  }
  return out;
}

// 案件ボードの「完全に削除」: 会話の記録(jsonl とその付属フォルダ)と控えを消す。元に戻せない
// 消す場所は入力ではなく索引のセッションから決め、Claude の projects フォルダの外は触らない
export async function deleteSession(key, chats = []) {
  await ensureIndex();
  const s = sessions.get(key);
  if (!s) throw Object.assign(new Error("セッションが見つかりません"), { status: 404 });
  if (chats.some((c) => c.sessionId === s.id && c.status !== "ended" && c.status !== "error")) {
    throw Object.assign(new Error("ダッシュボードで動いている会話は消せません。先にパネルの「終了」で終えてください"), { status: 409 });
  }
  const root = path.resolve(claudeDir(), "projects") + path.sep;
  if (s.file) {
    const file = path.resolve(s.file);
    if (!file.startsWith(root) || !file.endsWith(".jsonl")) throw Object.assign(new Error("消せない場所です"), { status: 400 });
    await rm(file, { force: true });
    await rm(file.slice(0, -".jsonl".length), { recursive: true, force: true }); // サブエージェント等の付属フォルダ
  }
  const arc = archiveFile(s.project, s.id);
  if (arc) await rm(arc, { force: true });
  sessions.delete(key);
}

// 作業履歴: 指定日の作業区間・作業時間・トークンをセッション別に集計
export async function daily(date) {
  await ensureIndex();
  const days = new Set();
  for (const s of sessions.values()) {
    for (const d of Object.keys(s.tokensByDay)) days.add(d);
    for (const [a, b] of s.segments) {
      days.add(dayKey(a));
      days.add(dayKey(b));
    }
  }
  const dayList = [...days].sort().reverse();
  const day = /^\d{4}-\d{2}-\d{2}$/.test(date || "") ? date : dayList[0] || dayKey(Date.now());
  const [y, m, d] = day.split("-").map(Number);
  const from = new Date(y, m - 1, d).getTime();
  const to = new Date(y, m - 1, d + 1).getTime();

  const rows = [];
  for (const s of sessions.values()) {
    const segs = s.segments
      .filter(([a, b]) => b >= from && a < to)
      .map(([a, b]) => [Math.max(a, from), Math.min(b, to)]);
    const tokens = sumTokens([s.tokensByDay[day]]);
    if (!segs.length && !tokens.total) continue;
    rows.push({
      key: s.key,
      title: titleOf(s),
      customTitle: customTitles[s.key] || "",
      projectLabel: s.projectLabel,
      archived: s.archived,
      segments: segs,
      workMs: workMs(segs),
      tokens,
    });
  }
  rows.sort((a, b) => b.workMs - a.workMs || b.tokens.total - a.tokens.total);

  // 全体の実作業時間は、複数セッションが重なった時間を二重に数えない
  const merged = rows.flatMap((r) => r.segments).sort((a, b) => a[0] - b[0]);
  const union = [];
  for (const [a, b] of merged) {
    const last = union[union.length - 1];
    if (last && a <= last[1]) last[1] = Math.max(last[1], b);
    else union.push([a, b]);
  }
  return {
    day,
    from,
    to,
    days: dayList,
    idleGapMin: IDLE_GAP_MS / 60_000,
    totalWorkMs: workMs(union),
    totalTokens: sumTokens(rows.map((r) => r.tokens)),
    rows,
  };
}
