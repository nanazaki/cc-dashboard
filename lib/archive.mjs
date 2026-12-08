// 会話本文の控え: ~/.cc-dashboard/archive/<project>/<sessionId>.json.gz
// Claude Code の会話記録(jsonl)は既定30日で自動削除されるため、表示に必要な本文だけを残す
import { mkdir, readdir, readFile, writeFile, rename } from "node:fs/promises";
import { gzip, gunzip } from "node:zlib";
import { promisify } from "node:util";
import os from "node:os";
import path from "node:path";

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);
const SAFE = /^[\w.-]+$/;

export function archiveDir() {
  const base = process.env.CC_DASHBOARD_DATA || path.join(os.homedir(), ".cc-dashboard");
  return path.join(base, "archive");
}

// 1セッション分の控えの場所(名前が安全なときだけ)
export function archiveFile(project, id) {
  if (!SAFE.test(project) || !SAFE.test(id)) return null;
  return path.join(archiveDir(), project, `${id}.json.gz`);
}

export async function loadArchive() {
  const root = archiveDir();
  const out = [];
  let projects = [];
  try {
    projects = await readdir(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const p of projects) {
    if (!p.isDirectory() || !SAFE.test(p.name)) continue;
    let files = [];
    try {
      files = await readdir(path.join(root, p.name));
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".json.gz")) continue;
      try {
        const rec = JSON.parse((await gunzipAsync(await readFile(path.join(root, p.name, f)))).toString("utf8"));
        if (rec?.v === 1 && rec.project === p.name && SAFE.test(rec.id) && Array.isArray(rec.messages)) out.push(rec);
      } catch {
        // 壊れた控えは読み飛ばす(消さない)
      }
    }
  }
  return out;
}

export async function saveArchive(s, stats = {}) {
  if (!SAFE.test(s.project) || !SAFE.test(s.id)) return;
  const dir = path.join(archiveDir(), s.project);
  await mkdir(dir, { recursive: true });
  const rec = {
    v: 1,
    project: s.project,
    id: s.id,
    title: s.title,
    cwd: s.cwd,
    start: s.start,
    end: s.end,
    messages: s.messages,
    stats,
    savedAt: Date.now(),
  };
  const file = path.join(dir, `${s.id}.json.gz`);
  const tmp = `${file}.tmp`;
  await writeFile(tmp, await gzipAsync(Buffer.from(JSON.stringify(rec), "utf8")));
  await rename(tmp, file); // 書きかけの控えを残さない
}
