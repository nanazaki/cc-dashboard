// Claude Code 本体の設定を読むだけ(書き換えない)
// - ~/.claude.json の claudeInChromeDefaultEnabled: Claude in Chrome を既定でオンにするか
// - ~/.claude/settings.json の permissions.ask: 必ず確認するルール(表示用)
import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { claudeDir } from "./board.mjs";

async function readJson(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return null;
  }
}

// CLAUDE_CONFIG_DIR があればその中、なければホーム直下の .claude.json
function globalConfigFile() {
  return process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, ".claude.json")
    : path.join(os.homedir(), ".claude.json");
}

export async function claudeChromeDefault() {
  const j = await readJson(globalConfigFile());
  return typeof j?.claudeInChromeDefaultEnabled === "boolean" ? j.claudeInChromeDefaultEnabled : null;
}

export async function claudeAskRules() {
  const j = await readJson(path.join(claudeDir(), "settings.json"));
  const ask = j?.permissions?.ask;
  return Array.isArray(ask) ? ask.filter((x) => typeof x === "string").slice(0, 50) : [];
}
