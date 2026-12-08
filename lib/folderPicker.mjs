// 作業フォルダをエクスプローラーの画面で選ぶ(Windows 専用)
// PowerShell でフォルダ選択画面を開き、選ばれたパスを返す。キャンセルなら null
// - 画面はエクスプローラーと同じ見た目のもの(IFileOpenDialog)。開けないときは昔ながらのツリー形式で代わりに開く
// - スクリプトは -EncodedCommand で渡す(スクリプトファイルを使わないので、実行ポリシーで止められない)
// - 最初に開くフォルダは環境変数で渡す(入力をコマンドの文字列に混ぜない)
import { spawn } from "node:child_process";
import { stat } from "node:fs/promises";

const TIMEOUT_MS = 10 * 60_000; // 開きっぱなしで放置されたら閉じる

const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
$init = $env:CC_PICK_INITIAL
if ($init -and -not (Test-Path -LiteralPath $init -PathType Container)) { $init = '' }
$title = '作業フォルダを選ぶ'

# ブラウザの裏に隠れないよう、最前面の見えない窓を親にする
$owner = New-Object System.Windows.Forms.Form
$owner.TopMost = $true
$owner.ShowInTaskbar = $false
$owner.Opacity = 0
$owner.FormBorderStyle = 'None'
$owner.StartPosition = 'CenterScreen'
$owner.Size = New-Object System.Drawing.Size(1, 1)
$owner.Show()
$owner.Activate()

$cs = @'
using System;
using System.Runtime.InteropServices;
public static class CcFolderPicker {
  [ComImport, Guid("DC1C5A9C-E88A-4dde-A5A1-60F82A20AEF7")] class FileOpenDialogRcw {}
  [ComImport, Guid("42f85136-db7e-439c-85f1-e4075d135fc8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IFileOpenDialog {
    [PreserveSig] int Show(IntPtr parent);
    void SetFileTypes();
    void SetFileTypeIndex();
    void GetFileTypeIndex();
    void Advise();
    void Unadvise();
    void SetOptions(uint fos);
    void GetOptions(out uint fos);
    void SetDefaultFolder(IShellItem psi);
    void SetFolder(IShellItem psi);
    void GetFolder();
    void GetCurrentSelection();
    void SetFileName();
    void GetFileName();
    void SetTitle([MarshalAs(UnmanagedType.LPWStr)] string title);
    void SetOkButtonLabel();
    void SetFileNameLabel();
    void GetResult(out IShellItem item);
  }
  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler();
    void GetParent();
    void GetDisplayName(uint sigdn, [MarshalAs(UnmanagedType.LPWStr)] out string name);
    void GetAttributes();
    void Compare();
  }
  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string path, IntPtr pbc, [MarshalAs(UnmanagedType.LPStruct)] Guid riid, out IShellItem item);

  public static string Pick(IntPtr owner, string initial, string title) {
    IFileOpenDialog dlg = (IFileOpenDialog)new FileOpenDialogRcw();
    try {
      uint opts;
      dlg.GetOptions(out opts);
      dlg.SetOptions(opts | 0x20 | 0x40 | 0x8); // フォルダを選ぶ・実在のフォルダだけ・カレントを変えない
      dlg.SetTitle(title);
      if (!String.IsNullOrEmpty(initial)) {
        try {
          IShellItem folder;
          SHCreateItemFromParsingName(initial, IntPtr.Zero, typeof(IShellItem).GUID, out folder);
          dlg.SetFolder(folder);
        } catch { }
      }
      int hr = dlg.Show(owner);
      if (hr == unchecked((int)0x800704C7)) return null; // キャンセル
      if (hr != 0) Marshal.ThrowExceptionForHR(hr);
      IShellItem item;
      dlg.GetResult(out item);
      string path;
      item.GetDisplayName(0x80058000, out path); // ファイルシステムのパス
      return path;
    } finally {
      Marshal.ReleaseComObject(dlg);
    }
  }
}
'@

$picked = $null
try {
  Add-Type -TypeDefinition $cs
  $picked = [CcFolderPicker]::Pick($owner.Handle, $init, $title)
} catch {
  $d = New-Object System.Windows.Forms.FolderBrowserDialog
  $d.Description = $title
  $d.ShowNewFolderButton = $true
  if ($init) { $d.SelectedPath = $init }
  if ($d.ShowDialog($owner) -eq [System.Windows.Forms.DialogResult]::OK) { $picked = $d.SelectedPath }
}
$owner.Close()
if ($picked) { [Console]::Out.Write('OK:' + $picked) } else { [Console]::Out.Write('CANCEL') }
`;

const fail = (message, status) => Object.assign(new Error(message), { status });
let busy = false;

export async function pickFolder({ initial } = {}) {
  if (process.platform !== "win32") throw fail("Windows以外は未対応です", 400);
  if (busy) throw fail("フォルダの選択画面がすでに開いています", 409);
  let init = "";
  if (typeof initial === "string" && initial && !/[\r\n\0]/.test(initial)) {
    const st = await stat(initial).catch(() => null);
    if (st?.isDirectory()) init = initial;
  }
  busy = true;
  try {
    const out = (await runPicker(init)).trim();
    if (out === "CANCEL") return null;
    if (!out.startsWith("OK:")) throw fail("フォルダの選択画面を開けませんでした", 500);
    const picked = out.slice(3);
    const st = await stat(picked).catch(() => null);
    if (!st?.isDirectory()) throw fail("選んだフォルダが見つかりません", 400);
    return picked;
  } finally {
    busy = false;
  }
}

function runPicker(init) {
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(SCRIPT, "utf16le").toString("base64");
    const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-EncodedCommand", encoded], {
      env: { ...process.env, CC_PICK_INITIAL: init },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    let out = "";
    let errText = "";
    child.stdout.setEncoding("utf8").on("data", (d) => (out += d));
    child.stderr.setEncoding("utf8").on("data", (d) => (errText += d));
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.on("error", (e) => {
      clearTimeout(timer);
      reject(fail(`フォルダの選択画面を開けませんでした: ${e.message}`, 500));
    });
    child.on("close", () => {
      clearTimeout(timer);
      if (!out && errText) console.error("folderPicker:", errText.trim());
      resolve(out);
    });
  });
}
