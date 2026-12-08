// Todo: ~/.cc-dashboard/todos.json に保存する
// items: 予定の定義(1回/毎日/毎週/毎月)、done: "<id>@<YYYY-MM-DD>" -> true(その日の分を済ませた)
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import os from "node:os";
import path from "node:path";

const KINDS = new Set(["once", "daily", "weekly", "monthly"]);
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function dataFile() {
  const base = process.env.CC_DASHBOARD_DATA || path.join(os.homedir(), ".cc-dashboard");
  return path.join(base, "todos.json");
}

let queue = Promise.resolve(); // 書き込みを直列化する

async function load() {
  try {
    const j = JSON.parse(await readFile(dataFile(), "utf8"));
    return { items: Array.isArray(j.items) ? j.items : [], done: j.done && typeof j.done === "object" ? j.done : {} };
  } catch {
    return { items: [], done: {} };
  }
}

async function save(data) {
  const file = dataFile();
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 1), "utf8");
  await rename(tmp, file);
}

function mutate(fn) {
  const run = queue.then(async () => {
    const data = await load();
    const result = fn(data);
    await save(data);
    return result;
  });
  queue = run.catch(() => {});
  return run;
}

function bad(msg) {
  return Object.assign(new Error(msg), { status: 400 });
}

function str(v, max, name, required = false) {
  if (v == null || v === "") {
    if (required) throw bad(`${name}を入力してください`);
    return "";
  }
  if (typeof v !== "string") throw bad(`${name}が不正です`);
  const s = v.trim();
  if (required && !s) throw bad(`${name}を入力してください`);
  if (s.length > max) throw bad(`${name}は${max}文字以内にしてください`);
  return s;
}

function validate(input) {
  const kind = input.kind;
  if (!KINDS.has(kind)) throw bad("種類が不正です");
  const item = {
    id: typeof input.id === "string" && /^[\w-]{1,64}$/.test(input.id) ? input.id : randomUUID(),
    title: str(input.title, 200, "作業名", true),
    note: str(input.note, 4000, "メモ"),
    kind,
    startDate: DATE.test(input.startDate || "") ? input.startDate : "",
  };
  if (kind === "once") {
    if (!DATE.test(input.date || "")) throw bad("日付を指定してください");
    item.date = input.date;
  } else if (kind === "daily") {
    item.weekdaysOnly = input.weekdaysOnly === true;
  } else if (kind === "weekly") {
    const w = Array.isArray(input.weekdays) ? [...new Set(input.weekdays.map(Number))].filter((n) => n >= 0 && n <= 6) : [];
    if (!w.length) throw bad("曜日を1つ以上選んでください");
    item.weekdays = w.sort();
  } else if (kind === "monthly") {
    const d = Number(input.dayOfMonth);
    if (!Number.isInteger(d) || d < 1 || d > 31) throw bad("日にちは1〜31で指定してください");
    item.dayOfMonth = d;
  }
  return item;
}

export function listTodos() {
  return queue.then(load);
}

export function saveTodo(input) {
  const item = validate(input || {});
  return mutate((data) => {
    const i = data.items.findIndex((x) => x.id === item.id);
    if (i >= 0) data.items[i] = item;
    else data.items.push(item);
    return item;
  });
}

export function deleteTodo(id) {
  return mutate((data) => {
    data.items = data.items.filter((x) => x.id !== id);
    for (const k of Object.keys(data.done)) if (k.startsWith(`${id}@`)) delete data.done[k];
    return true;
  });
}

export function setDone(id, date, done) {
  if (typeof id !== "string" || !DATE.test(date || "")) throw bad("指定が不正です");
  return mutate((data) => {
    if (!data.items.some((x) => x.id === id)) throw bad("予定が見つかりません");
    const k = `${id}@${date}`;
    if (done) data.done[k] = true;
    else delete data.done[k];
    return true;
  });
}
