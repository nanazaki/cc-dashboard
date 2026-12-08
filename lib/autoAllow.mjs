// 確認方法「すべて許可（安全な範囲で自動）」の判定
// - 自動で進めてよい場所(作業フォルダ・Git 管理下・指定フォルダ)の中のファイル編集は許可
// - コマンドは、OS・ネットワークの設定にかかわる「止めるコマンド」を含まなければ許可
// - MCP は読むだけのツールだけ許可
// - 本体の ask ルールで止まった操作は、ファイル編集以外は止める(確認を出す)
// コマンドの判定は文字列を見るだけなので、完全な安全装置ではない
import { existsSync } from "node:fs";
import path from "node:path";

// 止めるコマンドの初期の一覧(設定で足し引きできる)
// 空白を含まないものは「コマンドの語」として一致したとき、空白を含むものは文字列として含まれたときに止める
export const DEFAULT_STOP_CMDS = [
  // OS の設定
  "reg",
  "regedit",
  "Set-ItemProperty HKLM:",
  "New-ItemProperty HKLM:",
  "Remove-ItemProperty HKLM:",
  "bcdedit",
  "sc",
  "Set-Service",
  "Stop-Service",
  "schtasks",
  "Register-ScheduledTask",
  "setx",
  "Set-ExecutionPolicy",
  "shutdown",
  "Restart-Computer",
  "Stop-Computer",
  "diskpart",
  "format",
  "Enable-WindowsOptionalFeature",
  "dism",
  // ネットワーク
  "netsh",
  "route",
  "Set-NetIPAddress",
  "New-NetIPAddress",
  "Set-NetFirewallRule",
  "New-NetFirewallRule",
  "Set-DnsClientServerAddress",
  "drivers\\etc\\hosts",
  // 全体へのインストール
  "winget",
  "choco",
  "npm install -g",
  "npm i -g",
  "pip install",
  // 管理者権限での実行
  "runas",
  "-Verb RunAs",
];

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
// 中を書き換えると影響が大きいフォルダ(場所の中にあっても止める)
const PROTECTED_DIRS = new Set([".git", ".claude", ".ssh", ".aws", ".config"]);
// MCP の読むだけのツール名の先頭
export const READ_VERBS = /^(get|list|read|search|find|query|fetch|view|describe|show|health|whoami|verify|tabs_context|read_page|get_page_text|discover)/i;

const inside = (child, parent) => {
  const rel = path.relative(parent, child);
  return rel === "" || (!!rel && !rel.startsWith("..") && !path.isAbsolute(rel));
};

// .git があるフォルダの中か(上へたどる)
function inGitRepo(file) {
  let dir = path.dirname(file);
  for (let i = 0; i < 40; i++) {
    if (existsSync(path.join(dir, ".git"))) return true;
    const up = path.dirname(dir);
    if (up === dir) return false;
    dir = up;
  }
  return false;
}

// ファイルが自動で進めてよい場所の中か。理由も返す(画面の記録用)
export function zoneOf(cwd, file, opts) {
  if (typeof file !== "string" || !file) return null;
  const abs = path.resolve(cwd, file);
  const segs = abs.split(/[\\/]/).map((s) => s.toLowerCase());
  if (segs.some((s) => PROTECTED_DIRS.has(s))) return null;
  if (opts.autoCwd && inside(abs, path.resolve(cwd))) return "作業フォルダ";
  for (const d of opts.autoDirs || []) if (d && inside(abs, path.resolve(d))) return "指定フォルダ";
  if (opts.autoGit && inGitRepo(abs)) return "Git 管理下";
  return null;
}

// コマンドに止めるコマンドが含まれていれば、その名前を返す
export function stopHit(command, stopCmds) {
  const cmd = String(command || "");
  const low = cmd.toLowerCase();
  // 語に分ける(引用符・括弧・区切り記号を外し、パスはファイル名だけにする)
  const words = new Set(
    cmd
      .split(/[\s;&|()<>`"']+/)
      .filter(Boolean)
      .map((w) => w.split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, "")),
  );
  for (const raw of stopCmds || []) {
    const s = String(raw).trim();
    if (!s) continue;
    if (/\s/.test(s) || /[\\/]/.test(s)) {
      if (low.includes(s.toLowerCase())) return s;
    } else if (words.has(s.toLowerCase())) return s;
  }
  return null;
}

// 判定: { allow: true, why } なら自動で許可、{ allow: false } なら確認を出す
export function decide(toolName, input, cwd, opts, permOpts = {}) {
  if (toolName === "AskUserQuestion") return { allow: false };
  if (EDIT_TOOLS.has(toolName)) {
    const zone = zoneOf(cwd, input?.file_path || input?.notebook_path, opts);
    return zone ? { allow: true, why: zone } : { allow: false };
  }
  // ファイル編集以外で本体の ask ルールに当たったものは止める(git commit / push / rm など)
  if (permOpts.matchedAskRule) return { allow: false };
  if (SHELL_TOOLS.has(toolName)) {
    return stopHit(input?.command, opts.stopCmds) ? { allow: false } : { allow: true, why: "止めるコマンドを含まない" };
  }
  const mcp = toolName.match(/^mcp__.+?__(.+)$/);
  if (mcp) return READ_VERBS.test(mcp[1]) ? { allow: true, why: "読むだけのツール" } : { allow: false };
  return { allow: true, why: "その他のツール" };
}
