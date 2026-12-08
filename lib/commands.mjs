// 入力欄の「/」の候補: その作業フォルダで使えるスラッシュコマンドとスキルの一覧
// 指示を送らずに SDK のセッションを開き、一覧だけ取って閉じる(モデルは呼ばない・会話の記録も残さない)
// フォルダによって使えるスキルが違うので、フォルダごとに10分覚えておく
import { query } from "@anthropic-ai/claude-agent-sdk";
import { stat } from "node:fs/promises";

const CACHE_MS = 10 * 60_000;
const TIMEOUT_MS = 20_000;
const cache = new Map(); // cwd(小文字) -> { at, list }
const inflight = new Map();
const never = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };

// ターミナルの画面のためのコマンド(ダッシュボードから送っても効果が見えない)
const TERMINAL_ONLY = new Set(["color", "focus", "heapdump", "statusline", "exit", "quit", "vim", "theme", "terminal-setup", "ide", "keybindings"]);

function usable(c) {
  if (!c?.name || c.name.startsWith("__") || TERMINAL_ONLY.has(c.name)) return false;
  return !/^\((removed)\)|^Renamed to /i.test(String(c.description || ""));
}

async function fetchCommands(cwd) {
  const q = query({ prompt: never, options: { cwd, persistSession: false } });
  let timer;
  try {
    const list = await Promise.race([
      q.supportedCommands(),
      new Promise((_, rej) => (timer = setTimeout(() => rej(new Error("timeout")), TIMEOUT_MS))),
    ]);
    return (Array.isArray(list) ? list : []).filter(usable).map((c) => ({
      name: c.name,
      hint: c.argumentHint || "",
      desc: String(c.description || "").slice(0, 200),
      builtin: !!c.builtin,
    }));
  } finally {
    clearTimeout(timer);
    try {
      q.close();
    } catch {}
  }
}

export async function getCommands(cwd) {
  const st = await stat(cwd).catch(() => null);
  if (!st?.isDirectory()) throw Object.assign(new Error("作業フォルダが存在しません"), { status: 400 });
  const key = cwd.toLowerCase();
  const hit = cache.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.list;
  if (!inflight.has(key)) {
    inflight.set(
      key,
      fetchCommands(cwd)
        .then((list) => (cache.set(key, { at: Date.now(), list }), list))
        .finally(() => inflight.delete(key)),
    );
  }
  return inflight.get(key);
}
