// 新しいコンソールウィンドウで claude を起動する
// 起動するのは claude だけ。セッションIDは英数字とハイフンのみ、作業フォルダは実在を確認してから使う
// ユーザーが入力した文章はコマンドに渡さない(記号の解釈による誤動作を避ける。画面側でクリップボードにコピーする)
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

export async function openTerminal({ sessionId, cwd }) {
  if (process.platform !== "win32") throw Object.assign(new Error("Windows以外は未対応です"), { status: 400 });
  if (sessionId && !/^[\w-]{1,80}$/.test(sessionId)) throw Object.assign(new Error("不正なセッションIDです"), { status: 400 });
  if (typeof cwd !== "string" || !cwd || /["\r\n]/.test(cwd)) throw Object.assign(new Error("不正な作業フォルダです"), { status: 400 });
  const st = await stat(cwd).catch(() => null);
  if (!st?.isDirectory()) throw Object.assign(new Error("作業フォルダが存在しません"), { status: 400 });

  const args = ["/c", "start", "", "/D", cwd, "claude"];
  if (sessionId) args.push("--resume", sessionId);
  const child = spawn("cmd.exe", args, { detached: true, stdio: "ignore", windowsHide: true });
  child.unref();
}
