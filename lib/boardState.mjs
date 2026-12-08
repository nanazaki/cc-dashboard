// 案件ボードの手動の印: ~/.cc-dashboard/board.json
// dismissed: メモリーID -> { at: 印を付けた時刻 }。印の後でメモリーが更新されたら自動で外す
// hidden: セッションキー -> { at: 閉じた時刻 }。閉じた後にそのセッションが動いたら自動でボードに戻す
// labels: セッションキー -> ラベル名(手で付ける「似た案件」のまとめ用)
// titles: セッションキー -> 自分で付けた題名(Claude の自動の題名とは別に持つ)
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const ID = /^[^\\/]{1,200}\/[^\\/]{1,200}\.md$/;
const KEY = /^[\w-][\w.-]{0,199}\/[\w-][\w.-]{0,199}$/; // セッションキー: <プロジェクト>/<セッションID>(先頭の . は不可)
const CTRL = /[\u0000-\u001f\u007f]/; // 制御文字
let queue = Promise.resolve();

function dataFile() {
  const base = process.env.CC_DASHBOARD_DATA || path.join(os.homedir(), ".cc-dashboard");
  return path.join(base, "board.json");
}

async function load() {
  try {
    const j = JSON.parse(await readFile(dataFile(), "utf8"));
    return {
      dismissed: j.dismissed && typeof j.dismissed === "object" ? j.dismissed : {},
      hidden: j.hidden && typeof j.hidden === "object" ? j.hidden : {},
      labels: j.labels && typeof j.labels === "object" ? j.labels : {},
      titles: j.titles && typeof j.titles === "object" ? j.titles : {},
    };
  } catch {
    return { dismissed: {}, hidden: {}, labels: {}, titles: {} };
  }
}

async function save(data) {
  const file = dataFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(data, null, 1), "utf8");
  await rename(`${file}.tmp`, file);
}

function mutate(fn) {
  const run = queue.then(async () => {
    const data = await load();
    const changed = fn(data);
    if (changed !== false) await save(data);
  });
  queue = run.catch(() => {});
  return run;
}

// 各メモリーに dismissed(対応不要) を付ける。印の後に更新されたものは印を外す
export async function attachState(items) {
  await queue;
  const data = await load();
  const expired = [];
  for (const it of items) {
    const d = data.dismissed[it.id];
    if (!d) continue;
    if (it.mtime > d.at) expired.push(it.id);
    else it.dismissed = d.at;
  }
  if (expired.length) {
    await mutate((data) => {
      for (const id of expired) delete data.dismissed[id];
    });
  }
}

export function setDismissed(ids, dismissed) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 500 || !ids.every((x) => typeof x === "string" && ID.test(x))) {
    throw Object.assign(new Error("指定が不正です"), { status: 400 });
  }
  return mutate((data) => {
    const at = Date.now();
    for (const id of ids) {
      if (dismissed) data.dismissed[id] = { at };
      else delete data.dismissed[id];
    }
  });
}

// ボードに出すセッションのうち、閉じたもの(manual)と、使っていない日数で自動で隠すもの(auto)を返す
// sessions: [{ sessionKey, state, lastTs }] / autoHideDays: 0 なら自動では隠さない
export async function hiddenSessions(sessions, autoHideDays = 0) {
  await queue;
  const data = await load();
  const now = Date.now();
  const out = {};
  const reopened = [];
  for (const s of sessions) {
    const h = data.hidden[s.sessionKey];
    if (h && (s.lastTs || 0) > h.at) reopened.push(s.sessionKey); // 閉じた後に動いた → ボードに戻す
    else if (h) out[s.sessionKey] = "manual";
    else if (autoHideDays > 0 && (s.state === "dormant" || s.state === "none") && now - (s.lastTs || 0) > autoHideDays * 86_400_000) {
      out[s.sessionKey] = "auto";
    }
  }
  if (reopened.length) {
    await mutate((data) => {
      for (const k of reopened) delete data.hidden[k];
    });
  }
  return out;
}

export function setHidden(keys, hidden) {
  if (!Array.isArray(keys) || !keys.length || keys.length > 500 || !keys.every((x) => typeof x === "string" && KEY.test(x))) {
    throw Object.assign(new Error("指定が不正です"), { status: 400 });
  }
  return mutate((data) => {
    const at = Date.now();
    for (const k of keys) {
      if (hidden) data.hidden[k] = { at };
      else delete data.hidden[k];
    }
  });
}

// 完全に削除したセッションの印(閉じた・ラベル)を消す
export function forgetSession(key) {
  return mutate((data) => {
    if (!data.hidden[key] && !data.labels[key] && !data.titles[key]) return false;
    delete data.hidden[key];
    delete data.labels[key];
    delete data.titles[key];
  });
}

export async function getLabels() {
  await queue;
  return (await load()).labels;
}

// ラベルを付ける(空なら外す)。名前は40文字まで、改行などの制御文字は不可
export function setLabel(key, label) {
  const name = typeof label === "string" ? label.trim() : "";
  if (typeof key !== "string" || !KEY.test(key) || name.length > 40 || /[\u0000-\u001f\u007f]/.test(name)) {
    throw Object.assign(new Error("ラベルの指定が不正です（40文字まで）"), { status: 400 });
  }
  return mutate((data) => {
    if (name) data.labels[key] = name;
    else delete data.labels[key];
  });
}

export async function getTitles() {
  await queue;
  return (await load()).titles;
}

// 自分で付ける題名(空なら外して Claude の題名に戻す)。80文字まで、改行などの制御文字は不可
export function setTitle(key, title) {
  const name = typeof title === "string" ? title.trim() : "";
  if (typeof key !== "string" || !KEY.test(key) || name.length > 80 || CTRL.test(name)) {
    throw Object.assign(new Error("題名の指定が不正です（80文字まで）"), { status: 400 });
  }
  return mutate((data) => {
    if (name) data.titles[key] = name;
    else delete data.titles[key];
  });
}
