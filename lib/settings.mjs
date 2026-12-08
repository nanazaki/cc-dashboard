// ダッシュボード全体の設定: ~/.cc-dashboard/settings.json
// permissionMode: サーバーで動かすClaudeの既定の確認方法(セッションごとの指定があればそちらを優先)
import { mkdir, readFile, writeFile, rename } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DEFAULT_STOP_CMDS } from "./autoAllow.mjs";

// bypassPermissions(すべて無確認)は危険なので選べないようにしている
export const PERMISSION_MODES = {
  default: "毎回確認する",
  acceptEdits: "ファイル編集は確認しない（コマンド等は確認）",
  auto: "自動判定（Claude Codeのautoモード）",
  dashboardAuto: "すべて許可（安全な範囲で自動・設定で範囲を決める）",
};
// Claude Code に渡すモード(dashboardAuto はダッシュボード側で判定するので、Claude Code には default で渡す)
export const sdkMode = (m) => (m === "dashboardAuto" ? "default" : m);
// サーバーで動かす Claude の Claude in Chrome
export const CHROME_MODES = {
  follow: "Claude Code 本体の設定に合わせる",
  on: "常に使う",
  off: "使わない",
};
// ファイル編集の確認と、本体の ask ルール(必ず確認する)の関係
export const EDIT_RULES = {
  dashboard: "ダッシュボードの確認方法を優先する（作業フォルダ内の編集は自動で許可）",
  claude: "Claude Code 本体のルールに従う（編集のたびに確認）",
};
// 入力欄の送信キー
export const SEND_KEYS = {
  enter: "Enter で送信（Ctrl+Enter で改行）",
  ctrlEnter: "Ctrl+Enter で送信（Enter で改行）",
};
// animate: 案件ボードでカードが並び替わるときに動かすか
// wide: 案件ボードを画面の横幅いっぱいに使うか(初期は今まで通りの幅)
// chromeMode: サーバーで動かす Claude で Claude in Chrome を使うか(使うときは起動時に --chrome を付ける)
// editRule: 「ファイル編集は確認しない」のとき、本体の ask ルールより作業フォルダ内の自動許可を優先するか
// portMode: "random"=起動ごとに空いている番号 / "fixed"=port の番号に固定(次の起動から効く)
const DEFAULTS = { permissionMode: "default", sendKey: "enter", animate: true, wide: false, chromeMode: "follow", editRule: "dashboard", autoHideDays: 0,
  // ctxWarn: コンテキストがこのトークン数を超えたらカードに注意を出す(0 = 出さない)
  ctxWarn: 150000,
  // 「すべて許可」モードで自動で進めてよい範囲
  autoCwd: true, autoGit: true, autoDirs: [], stopCmds: DEFAULT_STOP_CMDS, portMode: "random", port: 47800 };
// autoHideDays: この日数使っていないセッションを案件ボードで自動で隠す(0 = 隠さない)
// 文字列の一覧(フォルダ・コマンド): 200件まで、1件300文字まで
const okList = (a) => Array.isArray(a) && a.length <= 200 && a.every((x) => typeof x === "string" && x.length <= 300);
const cleanList = (a) => [...new Set(a.map((x) => x.trim()).filter(Boolean))];
const okCtx = (n) => Number.isInteger(n) && n >= 0 && n <= 2_000_000;
const okDays = (d) => Number.isInteger(d) && d >= 0 && d <= 365;
const okPort = (p) => Number.isInteger(p) && p >= 1024 && p <= 65535;

function dataFile() {
  const base = process.env.CC_DASHBOARD_DATA || path.join(os.homedir(), ".cc-dashboard");
  return path.join(base, "settings.json");
}

export async function getSettings() {
  try {
    const j = JSON.parse(await readFile(dataFile(), "utf8"));
    return {
      ...DEFAULTS,
      ...(PERMISSION_MODES[j.permissionMode] ? { permissionMode: j.permissionMode } : {}),
      ...(SEND_KEYS[j.sendKey] ? { sendKey: j.sendKey } : {}),
      ...(typeof j.animate === "boolean" ? { animate: j.animate } : {}),
      ...(typeof j.wide === "boolean" ? { wide: j.wide } : {}),
      ...(CHROME_MODES[j.chromeMode] ? { chromeMode: j.chromeMode } : {}),
      ...(EDIT_RULES[j.editRule] ? { editRule: j.editRule } : {}),
      ...(okDays(j.autoHideDays) ? { autoHideDays: j.autoHideDays } : {}),
      ...(okCtx(j.ctxWarn) ? { ctxWarn: j.ctxWarn } : {}),
      ...(typeof j.autoCwd === "boolean" ? { autoCwd: j.autoCwd } : {}),
      ...(typeof j.autoGit === "boolean" ? { autoGit: j.autoGit } : {}),
      ...(okList(j.autoDirs) ? { autoDirs: j.autoDirs } : {}),
      ...(okList(j.stopCmds) ? { stopCmds: j.stopCmds } : {}),
      ...(j.portMode === "random" || j.portMode === "fixed" ? { portMode: j.portMode } : {}),
      ...(okPort(j.port) ? { port: j.port } : {}),
    };
  } catch {
    return { ...DEFAULTS };
  }
}

export async function saveSettings(input) {
  const s = await getSettings();
  if (input?.permissionMode !== undefined) {
    if (!PERMISSION_MODES[input.permissionMode]) throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.permissionMode = input.permissionMode;
  }
  if (input?.sendKey !== undefined) {
    if (!SEND_KEYS[input.sendKey]) throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.sendKey = input.sendKey;
  }
  if (input?.animate !== undefined) {
    if (typeof input.animate !== "boolean") throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.animate = input.animate;
  }
  if (input?.wide !== undefined) {
    if (typeof input.wide !== "boolean") throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.wide = input.wide;
  }
  if (input?.chromeMode !== undefined) {
    if (!CHROME_MODES[input.chromeMode]) throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.chromeMode = input.chromeMode;
  }
  if (input?.editRule !== undefined) {
    if (!EDIT_RULES[input.editRule]) throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.editRule = input.editRule;
  }
  for (const k of ["autoCwd", "autoGit"]) {
    if (input?.[k] === undefined) continue;
    if (typeof input[k] !== "boolean") throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s[k] = input[k];
  }
  for (const k of ["autoDirs", "stopCmds"]) {
    if (input?.[k] === undefined) continue;
    if (!okList(input[k])) throw Object.assign(new Error("一覧は200件まで、1件300文字までです"), { status: 400 });
    s[k] = cleanList(input[k]);
  }
  if (input?.autoDirs?.length && !s.autoDirs.every((d) => path.isAbsolute(d))) {
    throw Object.assign(new Error("自動で進めてよいフォルダは、C:\\… のような絶対パスで書いてください"), { status: 400 });
  }
  if (input?.ctxWarn !== undefined) {
    if (!okCtx(input.ctxWarn)) throw Object.assign(new Error("コンテキストの目安は 0〜2000000 で指定してください（0 で出さない）"), { status: 400 });
    s.ctxWarn = input.ctxWarn;
  }
  if (input?.autoHideDays !== undefined) {
    if (!okDays(input.autoHideDays)) throw Object.assign(new Error("日数は 0〜365 で指定してください（0 で自動では隠しません）"), { status: 400 });
    s.autoHideDays = input.autoHideDays;
  }
  if (input?.portMode !== undefined) {
    if (input.portMode !== "random" && input.portMode !== "fixed") throw Object.assign(new Error("不正な設定です"), { status: 400 });
    s.portMode = input.portMode;
  }
  if (input?.port !== undefined) {
    if (!okPort(input.port)) throw Object.assign(new Error("ポート番号は 1024〜65535 で指定してください"), { status: 400 });
    s.port = input.port;
  }
  const file = dataFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(`${file}.tmp`, JSON.stringify(s, null, 1), "utf8");
  await rename(`${file}.tmp`, file);
  return s;
}
