// 許可の記録: ~/.cc-dashboard/audit.jsonl (1件1行で書き足す)
// ダッシュボードで動かした会話で、操作が「どう許可されたか」を残す(変更履歴タブで使う)
// 会話の記録(jsonl)には許可のやり取りが残らないため、ここで持つ
import { appendFile, mkdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let queue = Promise.resolve();
let cache = { mtime: -1, map: new Map() };

function dataFile() {
  const base = process.env.CC_DASHBOARD_DATA || path.join(os.homedir(), ".cc-dashboard");
  return path.join(base, "audit.jsonl");
}

// rec: { toolUseId, sessionId, tool, target, how }。how は画面にそのまま出す言葉
export function appendAudit(rec) {
  if (!rec?.toolUseId) return Promise.resolve();
  const line = JSON.stringify({ ts: Date.now(), ...rec, target: String(rec.target || "").slice(0, 500) }) + "\n";
  queue = queue
    .then(async () => {
      const file = dataFile();
      await mkdir(path.dirname(file), { recursive: true });
      await appendFile(file, line, "utf8");
    })
    .catch((e) => console.error("許可の記録に失敗:", e.message));
  return queue;
}

// toolUseId -> 記録(同じ操作に複数あれば最後のもの)。ファイルが変わったときだけ読み直す
export async function auditMap() {
  await queue;
  const file = dataFile();
  const st = await stat(file).catch(() => null);
  if (!st) return new Map();
  if (st.mtimeMs === cache.mtime) return cache.map;
  const map = new Map();
  for (const line of (await readFile(file, "utf8")).split("\n")) {
    if (!line) continue;
    try {
      const r = JSON.parse(line);
      if (r.toolUseId) map.set(r.toolUseId, r);
    } catch {}
  }
  cache = { mtime: st.mtimeMs, map };
  return map;
}
