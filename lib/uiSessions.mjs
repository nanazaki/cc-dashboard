// ダッシュボードの画面から始めたセッションの記録: ~/.cc-dashboard/ui-sessions.json
// SDKから起動したセッションのうち、画面から始めたものだけを案件ボードに出すために使う
// (テストやスクリプトで起動したセッションは記録しない)
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

let ids = null;
let queue = Promise.resolve();

function dataFile() {
  const base = process.env.CC_DASHBOARD_DATA || path.join(os.homedir(), ".cc-dashboard");
  return path.join(base, "ui-sessions.json");
}

export async function uiSessionIds() {
  if (!ids) {
    try {
      const j = JSON.parse(await readFile(dataFile(), "utf8"));
      ids = new Set(Array.isArray(j.ids) ? j.ids.filter((x) => typeof x === "string") : []);
    } catch {
      ids = new Set();
    }
  }
  return ids;
}

export function addUiSession(id) {
  if (typeof id !== "string" || !/^[\w-]{1,80}$/.test(id)) return Promise.resolve();
  queue = queue
    .then(async () => {
      const set = await uiSessionIds();
      if (set.has(id)) return;
      set.add(id);
      const file = dataFile();
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(`${file}.tmp`, JSON.stringify({ ids: [...set] }, null, 1), "utf8");
      await rename(`${file}.tmp`, file);
    })
    .catch((e) => console.error("画面起動セッションの記録に失敗:", e.message));
  return queue;
}
