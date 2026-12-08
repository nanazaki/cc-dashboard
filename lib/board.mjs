// 案件ボード: ~/.claude/projects/*/memory/*.md を読み取り専用で読み、カード用データにする
import { readdir, readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function claudeDir() {
  return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude");
}

function unquote(v) {
  const s = v.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return s.slice(1, -1);
  }
  return s;
}

// 単純なfrontmatter(1段のネストまで)を読む。YAMLの全機能は不要
export function parseFrontmatter(text) {
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!m) return { meta: {}, body: text };
  const meta = {};
  let parent = null;
  for (const line of m[1].split(/\r?\n/)) {
    const mm = line.match(/^(\s*)([A-Za-z_][\w-]*):\s*(.*)$/);
    if (!mm) continue;
    const [, indent, key, value] = mm;
    if (indent.length === 0) {
      if (value === "") {
        meta[key] = {};
        parent = key;
      } else {
        meta[key] = unquote(value);
        parent = null;
      }
    } else if (parent && typeof meta[parent] === "object") {
      meta[parent][key] = unquote(value);
    }
  }
  return { meta, body: text.slice(m[0].length) };
}

// "C--Users-xxx-Documents-yyy" -> "Documents-yyy"
export function projectLabel(dirName) {
  return dirName.replace(/^[A-Za-z]--Users-[^-]+-/, "") || dirName;
}

export async function loadBoard() {
  const projectsDir = path.join(claudeDir(), "projects");
  const items = [];
  let projects = [];
  try {
    projects = await readdir(projectsDir, { withFileTypes: true });
  } catch {
    return { projectsDir, items };
  }

  for (const p of projects) {
    if (!p.isDirectory()) continue;
    const memDir = path.join(projectsDir, p.name, "memory");
    let files;
    try {
      files = await readdir(memDir);
    } catch {
      continue;
    }
    for (const f of files) {
      if (!f.endsWith(".md") || f === "MEMORY.md") continue;
      const full = path.join(memDir, f);
      try {
        const [text, st] = await Promise.all([readFile(full, "utf8"), stat(full)]);
        const { meta, body } = parseFrontmatter(text);
        items.push({
          id: `${p.name}/${f}`,
          path: full,
          project: p.name,
          projectLabel: projectLabel(p.name),
          file: f,
          name: meta.name || f.replace(/\.md$/, ""),
          description: meta.description || "",
          type: meta.type || meta.metadata?.type || "other",
          originSessionId: meta.originSessionId || meta.metadata?.originSessionId || "",
          mtime: st.mtimeMs,
          body: body.trim(),
        });
      } catch {
        // 読めないファイルは飛ばす
      }
    }
  }
  items.sort((a, b) => b.mtime - a.mtime);
  return { projectsDir, items };
}
