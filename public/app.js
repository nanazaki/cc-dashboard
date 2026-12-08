"use strict";

// ---- トークン: 初回URLの ?t= を sessionStorage に移し、URLからは消す ----
const TOKEN = (() => {
  const fromUrl = new URLSearchParams(location.search).get("t");
  let t = fromUrl;
  try {
    if (fromUrl) sessionStorage.setItem("cct", fromUrl);
    t = t || sessionStorage.getItem("cct");
  } catch {}
  if (fromUrl) history.replaceState(null, "", "/");
  return t || "";
})();

async function api(path) {
  const r = await fetch(path, { headers: { "x-cc-token": TOKEN } });
  if (r.status === 401) throw new Error("auth");
  if (!r.ok) throw new Error(String(r.status));
  return r.json();
}

// ---- サーバーが止まっていないかの確認(止まっていたら右上に表示) ----
setInterval(() => api("/api/ping").catch(() => setStatus("サーバー停止", "bad")), 20_000);

// ---- 画面の見張り: 開いている間はつなぎっぱなしにする(全部の画面が閉じるとサーバーが止まる) ----
async function keepPresence() {
  for (;;) {
    try {
      const r = await fetch("/api/presence", { headers: { "x-cc-token": TOKEN } });
      if (r.ok && r.body) {
        const rd = r.body.getReader();
        while (!(await rd.read()).done);
      }
    } catch {}
    await new Promise((res) => setTimeout(res, 3_000)); // 切れたらつなぎ直す(サーバーの判定は5秒待ち)
  }
}
keepPresence();

const $ = (id) => document.getElementById(id);
const TYPES = [
  ["project", "案件"],
  ["feedback", "作業ルール"],
  ["reference", "参照"],
  ["user", "ユーザー"],
  ["all", "すべて"],
];
const TYPE_LABEL = Object.fromEntries(TYPES);

const state = { items: [], activeSessions: [], type: "project", project: "", q: "", live: "all" };

// 稼働状態(並び順もこの順: 対応が必要なものを先に)
const LIVE = [
  ["permission", "許可待ち"],
  ["stalled", "止まっている"],
  ["working", "作業中"],
  ["waiting", "返事待ち"],
  ["dormant", "休止中"],
  ["none", "記録なし"],
];
const LIVE_LABEL = Object.fromEntries(LIVE);
const LIVE_ORDER = Object.fromEntries(LIVE.map(([k], i) => [k, i]));

function agoShort(ms) {
  const m = Math.floor((Date.now() - ms) / 60_000);
  if (m < 1) return "たった今";
  if (m < 60) return `${m}分前`;
  if (m < 24 * 60) return `${Math.floor(m / 60)}時間前`;
  return ago(ms);
}

function setStatus(text, kind = "") {
  const el = $("status");
  el.textContent = text;
  el.className = "status " + kind;
}

function esc(s) {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
}

function ago(ms) {
  const d = Math.floor((Date.now() - ms) / 86_400_000);
  if (d <= 0) return "今日";
  if (d === 1) return "昨日";
  if (d < 30) return `${d}日前`;
  return new Date(ms).toLocaleDateString("ja-JP");
}

// 最小限のMarkdown表示: エスケープ後に **太字** `code` [[リンク]] だけ変換
function renderBody(text) {
  return esc(text)
    .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
    .replace(/`([^`\n]+)`/g, "<code>$1</code>")
    .replace(/\[\[([^\]\n]+)\]\]/g, (_, n) => `<a href="#" class="mlink" data-name="${n}">${n}</a>`);
}

function filtered() {
  const q = state.q.toLowerCase();
  return state.items
    .filter(
      (it) =>
        (state.type === "all" || it.type === state.type) &&
        (!state.project || it.project === state.project) &&
        (state.live === "all" || it.live?.state === state.live) &&
        (!q || `${it.name}\n${it.description}\n${it.body}`.toLowerCase().includes(q)),
    )
    .sort((a, b) => {
      // 稼働中(作業中・返事待ちなど)を先に、同じ状態なら更新が新しい順
      const active = (x) => (LIVE_ORDER[x.live?.state] ?? 9) <= LIVE_ORDER.waiting;
      if (active(a) !== active(b)) return active(a) ? -1 : 1;
      if (active(a)) return LIVE_ORDER[a.live.state] - LIVE_ORDER[b.live.state] || b.mtime - a.mtime;
      return b.mtime - a.mtime;
    });
}

function renderLiveChips() {
  const counts = { all: 0 };
  for (const it of state.items) {
    if (state.project && it.project !== state.project) continue;
    if (state.type !== "all" && it.type !== state.type) continue;
    const k = it.live?.state || "none";
    counts[k] = (counts[k] || 0) + 1;
    counts.all++;
  }
  $("liveChips").innerHTML = [["all", "全状態"], ...LIVE]
    .filter(([k]) => k === "all" || counts[k] || state.live === k)
    .map(
      ([k, label]) =>
        `<button class="chip live-chip${state.live === k ? " on" : ""} ls-${k}" data-live="${k}"><i class="dot"></i>${label}<span>${counts[k] || 0}</span></button>`,
    )
    .join("");
}

function liveLine(it) {
  const l = it.live;
  if (!l || l.state === "none") return `<div class="card-live ls-none"><i class="dot"></i>記録なし</div>`;
  return `<div class="card-live ls-${l.state}">
    <i class="dot"></i><strong>${LIVE_LABEL[l.state] || l.state}</strong>
    <span class="sub">${agoShort(l.lastTs)}</span>
    <span class="card-sess" data-session="${esc(l.sessionKey)}" title="履歴でこのセッションを開く">${esc(l.title || "")}${l.sessions > 1 ? ` ほか${l.sessions - 1}` : ""}</span>
  </div>`;
}

// ---- 設定(確認方法) ----
const SETTINGS = { settings: { permissionMode: "acceptEdits", sendKey: "enter", animate: true, wide: false }, permissionModes: {}, sendKeys: {} };

// ---- 送信キー(設定で Enter / Ctrl+Enter を切り替え) ----
const enterSends = () => SETTINGS.settings.sendKey !== "ctrlEnter";
const sendHint = () => (enterSends() ? "Enter で送信・Ctrl+Enter で改行" : "Ctrl+Enter で送信");
// 入力欄の keydown で使う。送信したら true
function handleSendKey(e, send) {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return false; // 日本語変換の確定は送信しない
  const mod = e.ctrlKey || e.metaKey;
  if (enterSends()) {
    if (mod) {
      // Ctrl+Enter は改行を入れる(textarea は Ctrl+Enter で改行しないため)
      e.preventDefault();
      const t = e.target;
      t.setRangeText("\n", t.selectionStart, t.selectionEnd, "end");
      t.dispatchEvent(new Event("input", { bubbles: true }));
      return false;
    }
    if (e.shiftKey || e.altKey) return false; // Shift+Enter は通常の改行
  } else if (!mod) return false;
  e.preventDefault();
  send();
  return true;
}
function applySendHints() {
  for (const t of document.querySelectorAll(".sc-input")) t.placeholder = replyHint(t.dataset.suggest);
  const r = $("runText");
  if (r) r.placeholder = r.dataset.suggest ? suggestHint(r.dataset.suggest) : `指示を入力（${sendHint()}でサーバーで実行）`;
}
// Claude が出した「次に送りそうな文」の候補: 入力欄が空のとき薄く出し、Tab で入れる(ターミナルと同じ)
const suggestHint = (s) => `${s}　（Tab で入力）`;
const replyHint = (s) => (s ? suggestHint(s) : `ここに返信（${sendHint()}）`);
function acceptSuggestion(e) {
  const t = e.target;
  if (e.key !== "Tab" || e.shiftKey || e.isComposing || t.value !== "" || !t.dataset.suggest) return false;
  e.preventDefault();
  t.value = t.dataset.suggest;
  t.setSelectionRange(t.value.length, t.value.length);
  t.dispatchEvent(new Event("input", { bubbles: true })); // 書きかけとして覚えさせる
  return true;
}

function modeOptions(selected = "", withDefault = true) {
  const modes = SETTINGS.permissionModes;
  return (
    (withDefault ? `<option value="">設定に従う（${esc(modes[SETTINGS.settings.permissionMode] || "")}）</option>` : "") +
    Object.entries(modes)
      .map(([k, v]) => `<option value="${k}"${k === selected ? " selected" : ""}>${esc(v)}</option>`)
      .join("")
  );
}

async function loadSettings() {
  try {
    const d = await api("/api/settings");
    SETTINGS.settings = d.settings;
    SETTINGS.permissionModes = d.permissionModes;
    SETTINGS.sendKeys = d.sendKeys || {};
    SETTINGS.chromeModes = d.chromeModes || {};
    SETTINGS.editRules = d.editRules || {};
    SETTINGS.claude = d.claude || {};
    SETTINGS.defaultStopCmds = d.defaultStopCmds || [];
  } catch {}
  applySendHints();
  applyWide();
}
const applyWide = () => document.body.classList.toggle("wide", SETTINGS.settings.wide === true);

// 設定タブの中身を今の設定で埋める(保存しないで離れた変更は、次に開いたとき元に戻る)
function fillSettings() {
  $("setMode").innerHTML = modeOptions(SETTINGS.settings.permissionMode, false);
  $("setSendKey").innerHTML = Object.entries(SETTINGS.sendKeys)
    .map(([k, v]) => `<option value="${k}"${k === SETTINGS.settings.sendKey ? " selected" : ""}>${esc(v)}</option>`)
    .join("");
  $("setAnimate").checked = SETTINGS.settings.animate !== false;
  $("setWide").checked = SETTINGS.settings.wide === true;
  const opts = (map, cur) => Object.entries(map || {}).map(([k, v]) => `<option value="${k}"${k === cur ? " selected" : ""}>${esc(v)}</option>`).join("");
  $("setChromeMode").innerHTML = opts(SETTINGS.chromeModes, SETTINGS.settings.chromeMode);
  $("setEditRule").innerHTML = opts(SETTINGS.editRules, SETTINGS.settings.editRule);
  const cd = SETTINGS.claude?.chromeDefault;
  $("setChromeNote").textContent = `Claude Code 本体の設定：${cd === true ? "既定でオン" : cd === false ? "既定でオフ" : "読み取れませんでした"}`;
  // ファイル編集に関係するルールだけを出す(Bash などのルールはこの設定と関係しない)
  const ask = (SETTINGS.claude?.askRules || []).filter((r) => /^(Edit|Write|MultiEdit|NotebookEdit)/.test(r));
  $("setEditNote").textContent = ask.length
    ? `Claude Code 本体で「必ず確認する」になっているファイル編集：${ask.join("、")}`
    : "Claude Code 本体に、ファイル編集を必ず確認するルールはありません（どちらを選んでも同じ動きです）";
  $("setAutoHide").value = SETTINGS.settings.autoHideDays || 0;
  $("setCtxWarn").value = SETTINGS.settings.ctxWarn ?? 150000;
  $("setAutoCwd").checked = SETTINGS.settings.autoCwd !== false;
  $("setAutoGit").checked = SETTINGS.settings.autoGit !== false;
  $("setAutoDirs").value = (SETTINGS.settings.autoDirs || []).join("\n");
  $("setStopCmds").value = (SETTINGS.settings.stopCmds || []).join("\n");
  $("setPortMode").value = SETTINGS.settings.portMode === "fixed" ? "fixed" : "random";
  $("setPort").value = SETTINGS.settings.port || 47800;
  $("setPort").disabled = $("setPortMode").value !== "fixed";
  $("setError").textContent = "";
  $("setSaved").textContent = "";
}
$("settingsBtn").addEventListener("click", () => showTab("settings"));
const lines = (t) => t.split(/\r?\n/).map((x) => x.trim()).filter(Boolean);
$("setStopReset").addEventListener("click", () => ($("setStopCmds").value = (SETTINGS.defaultStopCmds || []).join("\n")));
// 「すべて許可」を選ぶときは、必ず一度確かめる(取り消したら元の選択に戻す)
document.addEventListener("focusin", (e) => {
  if (e.target.tagName === "SELECT") e.target.dataset.prev = e.target.value;
});
document.addEventListener(
  "change",
  (e) => {
    const t = e.target;
    if (t.tagName !== "SELECT" || t.value !== "dashboardAuto" || t.dataset.prev === "dashboardAuto") return;
    const ok = confirm(
      "確認方法を「すべて許可（安全な範囲で自動）」にします。\n\n設定タブで決めた範囲の中の操作は、確認を出さずに進めます。範囲の外の操作・止めるコマンド・本体の「必ず確認」ルールに当たる操作では止まります。\n\nよろしいですか？",
    );
    if (ok) return (t.dataset.prev = t.value);
    t.value = t.dataset.prev || "";
    e.stopImmediatePropagation();
  },
  true,
);
$("setCancel").addEventListener("click", fillSettings);
$("setPortMode").addEventListener("change", (e) => ($("setPort").disabled = e.target.value !== "fixed"));
$("settingsForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  try {
    const d = await post("/api/settings", {
      permissionMode: $("setMode").value,
      sendKey: $("setSendKey").value || undefined,
      animate: $("setAnimate").checked,
      wide: $("setWide").checked,
      chromeMode: $("setChromeMode").value,
      editRule: $("setEditRule").value,
      autoHideDays: Number($("setAutoHide").value || 0),
      ctxWarn: Number($("setCtxWarn").value || 0),
      autoCwd: $("setAutoCwd").checked,
      autoGit: $("setAutoGit").checked,
      autoDirs: lines($("setAutoDirs").value),
      stopCmds: lines($("setStopCmds").value),
      portMode: $("setPortMode").value,
      port: Number($("setPort").value),
    });
    SETTINGS.settings = d.settings;
    applySendHints();
    applyWide();
    load({ quiet: true }); // 自動で隠す日数を変えたらボードに反映
    $("setError").textContent = "";
    $("setSaved").textContent = `保存しました（${new Date().toLocaleTimeString("ja-JP")}）`;
  } catch (err) {
    $("setSaved").textContent = "";
    $("setError").textContent = err.message;
  }
});

// ---- 案件カードから実行 ----
// 新しいセッションの既定の作業フォルダ(最近使ったフォルダ)
const cwdState = { list: [], def: "" };
async function loadCwds() {
  try {
    const { cwds, default: def } = await api("/api/chat/cwds");
    cwdState.list = cwds;
    cwdState.def = cwds[0] || def;
    $("cwdList").innerHTML = cwds.map((c) => `<option value="${esc(c)}">`).join("");
  } catch {}
}

function newSessionPrompt(it, text) {
  if (!it.path) return text; // 案件メモリーのない新しいセッション
  return `案件メモリー「${it.name}」（${it.path}）を読んで内容を把握してから、次の依頼に対応してください。\n\n${text}`.trim();
}

// 「＋ 新しいセッション」: 右パネルで作業フォルダ・確認方法・指示を入れて始める
function openNewSessionPanel({ text = "" } = {}) {
  showTab("board");
  panelDisconnect();
  $("panelMeta").textContent = "サーバーで新しいセッションを始めます";
  $("panelTitle").textContent = "新しいセッション";
  $("panelDesc").textContent = "";
  $("panelLive").innerHTML = "";
  $("panel").dataset.id = "";
  $("panel").dataset.project = "";
  $("panelBody").innerHTML = `<p class="sub">指示を送ると、このセッションのカードが案件ボードに出ます。返答はこのパネルにも表示されます。</p>`;
  renderPanelRun({ name: "新しいセッション", path: "", live: {}, projectCwd: cwdState.def }, { newOnly: true });
  $("runText").value = text;
  $("panel").hidden = false;
  $("runText").focus();
}

// パネルの会話がダッシュボードで動いているときだけ、中断・終了・確認方法の変更を出す
function setPanelChat(id) {
  $("panelRun").dataset.chat = id || "";
  for (const b of ["runInterrupt", "runClose"]) if ($(b)) $(b).hidden = !id;
}

function renderPanelRun(it, { sessionOnly = false, newOnly = false } = {}) {
  const l = it.live || {};
  const canResume = !newOnly && !!(l.sessionId && !l.archived && l.state !== "none");
  const recent = canResume && !l.chatId && l.lastTs && Date.now() - l.lastTs < 15 * 60_000;
  $("panelRun").innerHTML = `
    <div class="run-target"${newOnly ? " hidden" : ""}>
      <label class="inline"><input type="radio" name="runTarget" value="resume" ${canResume ? "checked" : "disabled"}>
        ${sessionOnly ? "このセッションに返信" : "続きから"}：${canResume ? `${esc(l.title)} <span class="sub">（${LIVE_LABEL[l.state]}・${agoShort(l.lastTs)}）</span>` : `<span class="sub">結び付いたセッションの記録がありません</span>`}</label>
      ${
        sessionOnly
          ? ""
          : `<label class="inline"><input type="radio" name="runTarget" value="new" ${canResume ? "" : "checked"}>
        新しいセッション <span class="sub">（この案件メモリーを読ませてから始める）</span></label>`
      }
    </div>
    ${l.chatId ? `<div class="warn">このセッションはダッシュボードで実行中です。続きからの指示は、その会話に追加で送ります。</div>` : ""}
    ${recent ? `<div class="warn">このセッションは${agoShort(l.lastTs)}まで動いていました。ターミナルで開いたままなら、閉じてから「続きから」を使ってください（同時に使うと記録が壊れるおそれがあります）。</div>` : ""}
    <div class="run-cwd">
      <label for="runCwd">作業フォルダ</label>
      <input id="runCwd" list="cwdList" spellcheck="false">
      <select id="runCwdRecent" title="最近使ったフォルダから選ぶ"><option value="">最近のフォルダ</option>${cwdState.list
        .map((c) => `<option value="${esc(c)}">${esc(c)}</option>`)
        .join("")}</select>
      <button class="btn small" id="runCwdPick" type="button" title="エクスプローラーの画面でフォルダを選ぶ">フォルダを選ぶ…</button>
    </div>
    <textarea id="runText" rows="3" data-suggest="${esc(newOnly ? "" : l.suggestion || "")}" placeholder="${esc(!newOnly && l.suggestion ? suggestHint(l.suggestion) : `指示を入力（${sendHint()}でサーバーで実行）`)}"></textarea>
    <div class="run-actions">
      <select id="runMode" title="確認方法">${modeOptions("")}</select>
      <span class="spacer"></span>
      <button class="btn" id="runInterrupt" hidden>中断</button>
      <button class="btn" id="runClose" hidden>終了</button>
      <button class="btn" id="runTerminal">ターミナルで開く</button>
      <button class="btn primary" id="runServer">サーバーで実行 ▶</button>
    </div>
    <div class="run-result" id="runResult"></div>`;
  setPanelChat(l.chatId || "");
  const syncCwd = () => {
    const resume = $("panelRun").querySelector('input[name="runTarget"]:checked')?.value === "resume";
    // 続きからはそのセッションの作業フォルダでしか再開できない
    $("runCwd").value = resume ? l.cwd || "" : it.projectCwd || cwdState.def || "";
    $("runCwd").readOnly = resume;
    $("runCwdRecent").disabled = resume;
    $("runCwdPick").disabled = resume;
  };
  syncCwd();
  for (const r of $("panelRun").querySelectorAll('input[name="runTarget"]')) r.addEventListener("change", syncCwd);
  // 作業フォルダの選び方: 自由入力・最近のフォルダ・エクスプローラーの画面
  $("runCwdRecent").addEventListener("change", (e) => {
    if (e.target.value) $("runCwd").value = e.target.value;
    e.target.value = ""; // 同じフォルダをもう一度選べるよう、見出しに戻す
  });
  $("runCwdPick").addEventListener("click", async () => {
    const btn = $("runCwdPick");
    btn.disabled = true;
    btn.textContent = "選択中…";
    try {
      const { path } = await post("/api/pick-folder", { initial: $("runCwd").value.trim() });
      if (path) $("runCwd").value = path;
    } catch (err) {
      $("runResult").textContent = `フォルダを選べませんでした: ${err.message}`;
    } finally {
      btn.textContent = "フォルダを選ぶ…";
      btn.disabled = $("runCwd").readOnly;
    }
  });
  $("runServer").addEventListener("click", () => runFromPanel(it));
  $("runTerminal").addEventListener("click", () => terminalFromPanel(it));
  $("runText").addEventListener("keydown", (e) => acceptSuggestion(e) || handleSendKey(e, () => runFromPanel(it)));
  const chatId = () => $("panelRun").dataset.chat;
  $("runInterrupt").addEventListener("click", () => chatId() && post("/api/chat/interrupt", { id: chatId() }).catch(() => {}));
  $("runClose").addEventListener("click", async () => {
    if (!chatId()) return;
    await post("/api/chat/close", { id: chatId() }).catch(() => {});
    setPanelChat("");
    $("runResult").textContent = "会話を終了しました。続けるときは、カードから「続きから」で送れます。";
    load({ quiet: true });
  });
  // 動いている会話の確認方法は、このセッションだけ切り替える
  $("runMode").addEventListener("change", async (e) => {
    if (!chatId() || !e.target.value) return;
    try {
      await post("/api/chat/mode", { id: chatId(), mode: e.target.value });
    } catch (err) {
      $("runResult").textContent = `確認方法を変更できませんでした: ${err.message}`;
    }
  });
}

function runTarget() {
  return $("panelRun").querySelector('input[name="runTarget"]:checked')?.value || "new";
}

async function runFromPanel(it) {
  const text = $("runText").value.trim();
  if (!text) {
    $("runResult").textContent = "指示を入力してください";
    return;
  }
  const l = it.live || {};
  const mode = $("runMode").value || undefined;
  prepareNotify();
  $("runServer").disabled = true;
  const since = Date.now();
  // このパネルから始めた(またはつないだ)会話があれば、続けてそこに送る
  const cont = $("panelRun").dataset.chat || (runTarget() === "resume" && l.chatId) || "";
  try {
    let id;
    if (cont) {
      panelConnect(cont, since);
      await post("/api/chat/send", { id: cont, text });
      id = cont;
    } else if (runTarget() === "resume") {
      id = (await post("/api/chat/start", { text, cwd: l.cwd, resume: l.sessionId, permissionMode: mode, source: "ui" })).id;
    } else {
      id = (
        await post("/api/chat/start", { text: newSessionPrompt(it, text), cwd: $("runCwd").value.trim(), permissionMode: mode, source: "ui" })
      ).id;
    }
    $("runText").value = "";
    $("runText").dataset.suggest = ""; // 送ったら候補は使い終わり
    applySendHints();
    setPanelChat(id);
    panelConnect(id, since);
    panelScrollEnd();
    $("runResult").innerHTML = `サーバーで実行中です。返答はこのパネルに表示されます。続けて入力すると、この会話に送ります。`;
    watchChats();
    load({ quiet: true });
  } catch (e) {
    $("runResult").textContent = `実行できませんでした: ${e.message}`;
  } finally {
    $("runServer").disabled = false;
  }
}

async function terminalFromPanel(it) {
  const resume = runTarget() === "resume";
  const text = $("runText").value.trim();
  try {
    await post("/api/terminal/open", resume ? { sessionKey: it.live.sessionKey } : { cwd: $("runCwd").value.trim() });
    let msg = "ターミナルを開きました。";
    const copy = resume ? text : newSessionPrompt(it, text);
    if (copy) {
      try {
        await navigator.clipboard.writeText(copy);
        msg += " 指示をクリップボードにコピーしたので、ターミナルに貼り付けて送信してください。";
      } catch {
        msg += "（クリップボードへのコピーに失敗しました）";
      }
    }
    $("runResult").textContent = msg;
  } catch (e) {
    $("runResult").textContent = `開けませんでした: ${e.message}`;
  }
}

// セッションの見出しの「返信」: 最後のやり取りと返信欄をパネルに出す(カードのないセッションにも返信できる)
const groupLive = new Map();

async function openSessionPanel(live) {
  panelDisconnect();
  $("panelMeta").textContent = `${LIVE_LABEL[live.state] || ""} · ${agoShort(live.lastTs)} · ${live.cwd || ""}`;
  $("panelTitle").textContent = shownTitle(live);
  $("panelDesc").textContent = ownTitle(live) ? `Claudeの要約：${live.title || ""}` : "";
  $("panelLive").innerHTML = "";
  $("panel").dataset.id = "";
  $("panel").dataset.project = "";
  $("panelBody").innerHTML = `<p class="empty">最後のやり取りを読込中…</p>`;
  renderPanelRun({ name: live.title, path: "", live, projectCwd: live.cwd }, { sessionOnly: true });
  $("panel").hidden = false;
  try {
    if (!live.sessionKey) throw new Error("no key");
    const s = await api(`/api/session?key=${encodeURIComponent(live.sessionKey)}`);
    const last = s.messages.slice(-3);
    const cut = (t) => (t.length > 3000 ? t.slice(0, 3000) + "\n…（省略）" : t);
    $("panelBody").innerHTML =
      `<p class="sub">最後のやり取り（全文は履歴タブ）</p>` +
      last
        .map(
          (m) => `<div class="msg ${m.role}"><div class="msg-meta">${m.role === "user" ? "あなた" : "Claude"} · ${fmtTime(m.ts)}</div>
            <div class="msg-text">${esc(cut(m.text))}</div></div>`,
        )
        .join("");
  } catch {
    $("panelBody").innerHTML = `<p class="empty">読込に失敗しました</p>`;
  }
  // 最新のやり取りが見えるよう一番下へ。実行中の会話なら、この後の返答もここに流す
  panelScrollEnd();
  if (live.chatId) panelConnect(live.chatId, Date.now());
}

// ---- 右パネルに会話の続きを流す ----
// サーバーのチャットの流れ(チャットタブと同じもの)を受け取るだけなので、Claudeを余分に動かさない
const panelChat = { id: null, abort: null, live: null, since: 0 };

function panelScrollEnd() {
  const b = $("panelBody");
  b.scrollTop = b.scrollHeight;
}

function panelConv() {
  let c = $("panelConv");
  if (!c) {
    c = document.createElement("div");
    c.id = "panelConv";
    c.className = "panel-conv";
    $("panelBody").appendChild(c);
  }
  return c;
}

// 一番下を見ているときだけ、伸びた分ついていく
function panelAppend(change) {
  const b = $("panelBody");
  const near = b.scrollHeight - b.scrollTop - b.clientHeight < 120;
  const r = change(panelConv());
  if (near) b.scrollTop = b.scrollHeight;
  return r;
}

function panelBubble(role, text) {
  return panelAppend((c) => {
    const el = document.createElement("div");
    el.className = `msg ${role}`;
    el.innerHTML = `<div class="msg-meta">${role === "user" ? "あなた" : "Claude"} · ${fmtTime(Date.now())}</div><div class="msg-text"></div>`;
    el.querySelector(".msg-text").textContent = text;
    c.appendChild(el);
    return el;
  });
}

function panelLine(cls, html) {
  panelAppend((c) => {
    const el = document.createElement("div");
    el.className = cls;
    el.innerHTML = html;
    c.appendChild(el);
  });
}

function panelDisconnect() {
  panelChat.abort?.abort();
  panelChat.abort = null;
  panelChat.id = null;
  panelChat.live = null;
}

function onPanelEvent(ev) {
  if ((ev.at || 0) < panelChat.since - 500) return; // つなぐ前の分は「最後のやり取り」に出ているので流さない
  switch (ev.t) {
    case "user":
      panelChat.live = null;
      panelBubble("user", ev.text);
      break;
    case "delta":
      if (!panelChat.live) panelChat.live = panelBubble("assistant", "");
      panelAppend(() => {
        panelChat.live.querySelector(".msg-text").textContent += ev.text;
        panelChat.live.classList.add("live");
      });
      break;
    case "assistant":
      if (ev.text) {
        const el = panelChat.live || panelBubble("assistant", "");
        panelAppend(() => {
          el.querySelector(".msg-text").textContent = ev.text;
          el.classList.remove("live");
        });
      }
      panelChat.live = null;
      for (const t of ev.tools || []) panelLine("tool-line", `<span class="tool">${esc(t.name)}</span> ${esc(t.brief)}`);
      break;
    case "permission":
      panelChat.live = null;
      panelLine("sys-line bad", `許可待ちです: ${esc(ev.tool)} ${esc(ev.title || "")}（案件ボードのカードで答えてください）`);
      break;
    case "question":
      panelChat.live = null;
      panelLine("sys-line bad", "Claudeから質問があります（案件ボードのカードで答えてください）");
      break;
    case "permission_done":
      panelLine("sys-line", esc(RESULT_LABEL[ev.result] || ev.result));
      break;
    case "error":
      panelLine("sys-line bad", esc(ev.message));
      break;
    case "info":
      panelLine("sys-line", esc(ev.message));
      break;
  }
}

async function panelConnect(id, since) {
  if (panelChat.id === id) return;
  panelDisconnect();
  const ac = new AbortController();
  Object.assign(panelChat, { id, abort: ac, live: null, since });
  try {
    const r = await fetch(`/api/chat/stream?id=${encodeURIComponent(id)}`, { headers: { "x-cc-token": TOKEN }, signal: ac.signal });
    const reader = r.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n\n")) !== -1) {
        const chunk = buf.slice(0, i);
        buf = buf.slice(i + 2);
        for (const line of chunk.split("\n")) if (line.startsWith("data: ")) onPanelEvent(JSON.parse(line.slice(6)));
      }
    }
  } catch {}
  if (panelChat.abort === ac) panelChat.id = null;
}

// パネルを閉じたら(閉じるボタン・Esc・タブ切替のどれでも)流れを止める
new MutationObserver(() => $("panel").hidden && panelDisconnect()).observe($("panel"), { attributes: true, attributeFilter: ["hidden"] });

function renderChips() {
  const counts = {};
  for (const it of state.items) {
    if (state.project && it.project !== state.project) continue;
    counts[it.type] = (counts[it.type] || 0) + 1;
    counts.all = (counts.all || 0) + 1;
  }
  $("typeChips").innerHTML = TYPES.map(
    ([k, label]) =>
      `<button class="chip${state.type === k ? " on" : ""}" data-type="${k}">${label}<span>${counts[k] || 0}</span></button>`,
  ).join("");
}

function renderProjects() {
  const projects = [...new Map(state.items.map((i) => [i.project, i.projectLabel])).entries()];
  const sel = $("projectSelect");
  sel.innerHTML =
    `<option value="">全プロジェクト</option>` +
    projects.map(([p, l]) => `<option value="${esc(p)}"${state.project === p ? " selected" : ""}>${esc(l)}</option>`).join("");
  sel.hidden = projects.length <= 1;
}

function cardHtml(it, { showLive }) {
  const stale = Date.now() - it.mtime > 30 * 86_400_000;
  return `<div class="card ls-${esc(it.live?.state || "none")}${it.dismissed ? " dismissed" : ""}" data-id="${esc(it.id)}" role="button" tabindex="0">
    ${showLive ? liveLine(it) : ""}
    <div class="card-meta">
      <span class="tag t-${esc(it.type)}">${esc(TYPE_LABEL[it.type] || it.type)}</span>
      <span class="when${stale ? " stale" : ""}">${ago(it.mtime)}</span>
    </div>
    <div class="card-title">${esc(it.name)}</div>
    <div class="card-desc">${esc(it.description)}</div>
    <div class="card-foot">
      ${state.project ? "" : `<span class="card-proj">${esc(it.projectLabel)}</span>`}
      <button class="card-act" data-dismiss="${esc(it.id)}" data-on="${it.dismissed ? 0 : 1}">${it.dismissed ? "戻す" : "対応不要にする"}</button>
    </div>
  </div>`;
}

function dismissedBlock(list, label = "対応不要") {
  if (!list.length) return "";
  return `<details class="dismissed-box"><summary>${label}（${list.length}件）</summary>
    <div class="grid">${list.map((it) => cardHtml(it, { showLive: false })).join("")}</div></details>`;
}

const groupIds = new Map(); // セッション見出し -> そのグループの未対応カードID
const drafts = new Map(); // カード上の返信欄の書きかけ(再描画で消えないように)
const sendMsgs = new Map(); // カード上の返信欄の結果メッセージ
const openMem = new Set(); // 案件メモリーを開いているセッション
try {
  for (const k of JSON.parse(localStorage.getItem("cc-open-mem") || "[]")) openMem.add(k);
} catch {}

// ---- 並び替えのアニメーション(元の位置から新しい位置へ動かす) ----
let movedGroups = new Set(); // 直前の描画で位置が変わったカード
function grpRects() {
  const m = new Map();
  for (const el of $("grid").querySelectorAll(".grp[data-key]")) {
    const r = el.getBoundingClientRect();
    m.set("k:" + el.dataset.key, r);
    if (el.dataset.chat) m.set("c:" + el.dataset.chat, r); // 再開でセッションが変わっても追えるように
  }
  return m;
}
function animateMoves(before) {
  movedGroups = new Set();
  const anim = SETTINGS.settings.animate !== false;
  const target = followGrp();
  for (const el of $("grid").querySelectorAll(".grp[data-key]")) {
    const old =
      before.get("k:" + el.dataset.key) ||
      (el.dataset.chat && before.get("c:" + el.dataset.chat)) ||
      (el === target && before.get("k:" + follow.key)); // 送った直後で、まだ会話番号が付いていなかったカード
    if (!old) continue;
    const now = el.getBoundingClientRect();
    const dx = old.left - now.left;
    const dy = old.top - now.top;
    if (Math.abs(dx) < 2 && Math.abs(dy) < 2) continue;
    movedGroups.add(el);
    if (!anim) continue;
    el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], {
      duration: 320,
      easing: "cubic-bezier(.2,.8,.2,1)",
    });
    if (el === target) el.classList.add("grp-flash");
  }
}

// ---- 返信を送ったカードを追いかける(並びが変わってもその返信欄にカーソルを戻す) ----
let follow = null; // { chatId, key, until }
function followGrp() {
  if (!follow) return null;
  if (Date.now() > follow.until) return (follow = null);
  const g = $("grid");
  return (
    (follow.chatId && g.querySelector(`.grp[data-chat="${CSS.escape(follow.chatId)}"]`)) ||
    g.querySelector(`.grp[data-key="${CSS.escape(follow.key)}"]`)
  );
}
function focusFollow() {
  const grp = followGrp();
  const input = grp?.querySelector(".sc-input");
  if (!input) return;
  const a = document.activeElement;
  if (a && a !== document.body && a !== input) return; // ほかの場所を触っているときは奪わない
  follow.key = grp.dataset.key;
  if (a !== input) {
    input.focus({ preventScroll: true });
    const end = input.value.length;
    input.setSelectionRange(end, end);
  }
  if (!movedGroups.has(grp)) return;
  const anim = SETTINGS.settings.animate !== false;
  setTimeout(() => input.scrollIntoView({ block: "nearest", behavior: anim ? "smooth" : "auto" }), anim ? 340 : 0);
}
// 追いかけ中のカード以外に入力・操作を移したら追いかけをやめる
document.addEventListener("focusin", (e) => {
  if (!follow) return;
  const grp = followGrp();
  if (!grp || !(e.target.classList?.contains("sc-input") && grp.contains(e.target))) follow = null;
});
$("grid").addEventListener("animationend", (e) => e.target.classList.remove("grp-flash", "perm-flash"));

// ---- 「Claudeの最後の返答」: このやり取りの流れ(文章とツールを起きた順に) ----
function logLine(x, fresh = false) {
  const cls = fresh && SETTINGS.settings.animate !== false ? " lg-new" : "";
  if (x.k === "tool") {
    const head = (extra = "") =>
      `<div class="lg-tool${cls}">▶ <strong>${esc(x.tool)}</strong>${x.what ? ` <span class="mono">${esc(x.what)}</span>` : ""}${extra}</div>`;
    if (x.pairs?.length) {
      const d = diffBlock(x.pairs, { max: 40 });
      return head(" " + diffCount(d.add, d.del)) + d.html.replace('class="diff"', `class="diff${cls}"`);
    }
    if (x.lines) return head(` <span class="df-count"><span class="df-plus">+${x.lines}行</span></span>`);
    return head();
  }
  return `<div class="lg-text${cls}">${esc(x.text)}</div>`;
}
const logHtml = (log) => log.map((x) => logLine(x)).join("");

// 作業中のカードは3秒ごとに途中経過だけを取りに行き、返答欄の下に新しい行を足す(ボード全体は描き直さない)
const liveOf = (key) => [
  ...state.activeSessions.filter((s) => s.sessionKey === key),
  ...state.items.map((i) => i.live).filter((l) => l?.sessionKey === key),
];
async function pollProgress() {
  if (!boardVisible() || composing) return;
  const keys = [
    ...new Set(
      [...state.activeSessions, ...state.items.map((i) => i.live).filter(Boolean)]
        .filter((l) => l.state === "working" && l.sessionKey)
        .map((l) => l.sessionKey),
    ),
  ];
  if (!keys.length) return;
  try {
    const { progress } = await api("/api/board/progress?" + keys.map((k) => "k=" + encodeURIComponent(k)).join("&"));
    for (const [key, p] of Object.entries(progress)) {
      const log = p.log || [];
      for (const l of liveOf(key)) if (l.exchange) l.exchange.log = log; // 次に描き直しても同じ内容になるように
      const el = $("grid").querySelector(`.sc-reply-body[data-key="${CSS.escape(key)}"]`);
      if (!el || el.dataset.n === String(log.length) + ":" + (log.at(-1)?.ts || 0)) continue;
      const top = el.scrollTop; // 新しい行が増えても、読んでいる位置は動かさない
      const prevTs = Number(el.dataset.lastTs || 0);
      // 前回より新しい行だけをふわっと出す
      el.innerHTML = log.map((x) => logLine(x, prevTs > 0 && x.ts > prevTs)).join("");
      markLog(el, log);
      el.scrollTop = top;
    }
  } catch {}
}
function markLog(el, log) {
  el.dataset.n = String(log.length) + ":" + (log.at(-1)?.ts || 0);
  el.dataset.lastTs = String(log.at(-1)?.ts || 0);
}
setInterval(pollProgress, 3_000);

// ---- 「Claudeの最後の返答」のスクロール位置を描き直しても保つ ----
function replyScrolls() {
  const m = new Map();
  for (const el of $("grid").querySelectorAll(".sc-reply-body[data-key]")) {
    m.set(el.dataset.key, {
      top: el.scrollTop,
      atBottom: el.scrollHeight - el.scrollTop - el.clientHeight < 8,
      text: el.textContent,
    });
  }
  return m;
}
function restoreReplyScrolls(prev) {
  for (const el of $("grid").querySelectorAll(".sc-reply-body[data-key]")) {
    const log = liveOf(el.dataset.key)[0]?.exchange?.log || [];
    markLog(el, log); // 3秒ごとの途中経過で、新しい行だけを見分けるため
    const p = prev.get(el.dataset.key);
    // 初めて出る・別のやり取りに変わった → 先頭から。読んでいる途中は、その位置のまま
    const keep = p && el.textContent.startsWith(p.text.slice(0, 200));
    el.scrollTop = keep ? p.top : 0;
  }
}

function renderGrid() {
  const before = grpRects();
  const scrolls = replyScrolls();
  const list = filtered();
  const active = list.filter((it) => !it.dismissed);
  $("summary").textContent = `${active.length} 件${list.length > active.length ? `（対応不要 ${list.length - active.length} 件）` : ""}`;
  // 案件に結び付いていない稼働中のセッション(まとめ表示のときだけ見出しとして出す)
  const linked = new Set(state.items.map((it) => it.live?.sessionKey).filter(Boolean));
  const q = state.q.toLowerCase();
  const loose = state.group
    ? state.activeSessions.filter(
        (s) =>
          !linked.has(s.sessionKey) &&
          (state.live === "all" || s.state === state.live) &&
          (!state.project || s.project === state.project) &&
          (!q || s.title.toLowerCase().includes(q) || ownTitle(s).toLowerCase().includes(q)),
      )
    : [];
  if (!list.length && !loose.length) {
    $("grid").innerHTML = `<p class="empty">該当するメモリーはありません</p>`;
    return;
  }
  $("hiddenBtn").hidden = true; // まとめ表示で非表示のものがあるときだけ出す(下で更新)
  if (!state.group) {
    $("grid").innerHTML =
      `<div class="grid">${active.map((it) => cardHtml(it, { showLive: true })).join("")}</div>` +
      dismissedBlock(list.filter((it) => it.dismissed));
    return;
  }
  // セッションごとにまとめる
  const groups = new Map();
  for (const it of list) {
    const key = it.live?.sessionKey || "__none";
    if (!groups.has(key)) groups.set(key, { key, live: it.live || { state: "none" }, items: [] });
    groups.get(key).items.push(it);
  }
  for (const s of loose) groups.set(s.sessionKey, { key: s.sessionKey, live: s, items: [], loose: true });
  const ordered = [...groups.values()].sort(
    (a, b) =>
      (LIVE_ORDER[a.live.state] ?? 9) - (LIVE_ORDER[b.live.state] ?? 9) || (b.live.lastTs || 0) - (a.live.lastTs || 0),
  );
  groupIds.clear();
  // 閉じたもの・自動で隠したものは一番下の「非表示」欄へ(データは消さない)
  const hiddenOf = (g) => (g.key === "__none" ? "" : (state.hidden || {})[g.key] || "");
  const shown = ordered.filter((g) => !hiddenOf(g));
  const hid = ordered.filter((g) => hiddenOf(g));
  const groupSection = (g) => {
      const act = g.items.filter((it) => !it.dismissed);
      const dis = g.items.filter((it) => it.dismissed);
      groupIds.set(g.key, act.map((it) => it.id));
      groupLive.set(g.key, g.live);
      // 案件メモリーは基本閉じておく(開いたものは再描画しても開いたまま)
      const mem =
        act.length || dis.length
          ? `<details class="grp-mem" data-key="${esc(g.key)}"${openMem.has(g.key) ? " open" : ""}>
              <summary>案件メモリー（残務）${act.length}件${dis.length ? ` <span class="sub">・対応不要 ${dis.length}件</span>` : ""}</summary>
              <div class="mem-list">${act.map((it) => cardHtml(it, { showLive: false })).join("")}</div>
              ${dismissedBlock(dis)}
            </details>`
          : "";
      return `<section class="grp ls-${esc(g.key === "__none" ? "none" : g.live.state)}" data-key="${esc(g.key)}"${g.live.chatId ? ` data-chat="${esc(g.live.chatId)}"` : ""}>
        ${sessionCard(g, act.length)}
        ${mem}
      </section>`;
  };
  const grid = (list) => `<div class="grps cols-${state.cols || 3}">${list.map(groupSection).join("")}</div>`;
  $("grid").innerHTML = (state.groupBy === "state" ? grid(shown) : bucketsHtml(shown, grid)) + hiddenBlock(hid, hiddenOf);
  $("hiddenBtn").hidden = !hid.length;
  $("hiddenCount").textContent = `${hid.length}件`;
  restoreReplyScrolls(scrolls);
  animateMoves(before);
}

// ---- まとめ方: 状態順 / 作業フォルダ / ブランチ / ラベル ----
try {
  state.groupBy = localStorage.getItem("cc-groupby") || "state";
} catch {
  state.groupBy = "state";
}
if (!["state", "cwd", "branch", "label"].includes(state.groupBy)) state.groupBy = "state";
const closedBuckets = new Set(); // 畳んだ見出し(まとめ方ごと)
try {
  for (const k of JSON.parse(localStorage.getItem("cc-closed-buckets") || "[]")) closedBuckets.add(k);
} catch {}
const saveClosedBuckets = () => {
  try {
    localStorage.setItem("cc-closed-buckets", JSON.stringify([...closedBuckets]));
  } catch {}
};
// 見出しの名前と、見出しの中の説明(フォルダのフルパスなど)
function bucketOf(g) {
  if (g.key === "__none") return { id: "__none", name: "セッションの記録なし", last: true };
  const l = g.live || {};
  if (state.groupBy === "cwd") {
    if (!l.cwd) return { id: "", name: "作業フォルダ不明", last: true };
    const base = l.cwd.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || l.cwd;
    return { id: l.cwd.toLowerCase(), name: base, sub: l.cwd };
  }
  if (state.groupBy === "branch") {
    const b = l.detail?.branch;
    return b ? { id: b, name: b, mono: true } : { id: "", name: "ブランチなし", last: true };
  }
  const lb = (state.labels || {})[g.key];
  return lb ? { id: lb, name: lb } : { id: "", name: "未分類", last: true };
}
// 見出しごとに分ける。見出しの順は最近動いたものが上(「不明・なし・未分類」は最後)、見出しの中は今の状態順のまま
function bucketsHtml(groups, grid) {
  const map = new Map();
  for (const g of groups) {
    const b = bucketOf(g);
    if (!map.has(b.id)) map.set(b.id, { ...b, groups: [], lastTs: 0 });
    const m = map.get(b.id);
    m.groups.push(g);
    m.lastTs = Math.max(m.lastTs, g.live?.lastTs || 0);
  }
  const list = [...map.values()].sort((a, b) => (a.last ? 1 : 0) - (b.last ? 1 : 0) || b.lastTs - a.lastTs);
  return list
    .map((b) => {
      const ck = `${state.groupBy}:${b.id}`;
      return `<details class="bucket" data-bucket="${esc(ck)}"${closedBuckets.has(ck) ? "" : " open"}>
        <summary><span class="bucket-name${b.mono ? " mono" : ""}">${esc(b.name)}</span> <span class="sub">${b.groups.length}件${b.sub ? `　${esc(b.sub)}` : ""}</span></summary>
        ${grid(b.groups)}
      </details>`;
    })
    .join("");
}
$("groupBySelect").value = state.groupBy;
$("groupBySelect").addEventListener("change", (e) => {
  state.groupBy = e.target.value;
  try {
    localStorage.setItem("cc-groupby", state.groupBy);
  } catch {}
  renderGrid();
});

// ---- コンテキストが大きいセッションの注意 ----
// 1回やり取りするたびに会話全体を読み直すので、大きいほどトークンを使う。休止中はキャッシュが切れているので再開時に特に重い
function ctxBadge(l) {
  const limit = SETTINGS.settings.ctxWarn ?? 150000;
  const ctx = l.detail?.context || 0;
  if (!limit || ctx < limit || l.archived) return "";
  const idle = l.state === "dormant";
  const tip = [
    `コンテキストが ${fmtTok(ctx)} トークンあります。1回やり取りするたびに、これを読み直します。`,
    idle ? "休止中なのでキャッシュが切れています。再開した最初の1回で、まとめて読み直すため大きく消費します。" : "",
    "対策: /compact で会話を要約して縮める（ターミナルで）／要点をまとめて新しいセッションに引き継ぐ",
  ]
    .filter(Boolean)
    .join("\n");
  return `<span class="ctx-badge ${idle ? "hot" : "warn"}" title="${esc(tip)}">${idle ? "再開すると大きく消費" : "コンテキスト大"} ${fmtTok(ctx)}</span>`;
}

// ---- 題名(自分で付ける題名と、Claude が自動で付けた要約を分けて出す) ----
let titleEdit = null; // { key, value } 入力中のカード
const ownTitle = (l) => l?.customTitle || "";
const shownTitle = (l) => ownTitle(l) || l?.title || "";
function titleBlock(key, l) {
  if (titleEdit?.key === key) {
    return `<div class="sc-titleedit"><input class="title-input" data-key="${esc(key)}" maxlength="80" placeholder="題名（空で保存すると Claude の要約に戻す）" value="${esc(titleEdit.value)}">
      <span class="sub">Enter で保存・Esc で取り消し</span></div>
      <div class="sc-aititle">Claudeの要約：${esc(l.title || "")}</div>`;
  }
  if (ownTitle(l)) {
    return `<div class="sc-title editable" data-title="${esc(key)}" title="クリックで題名を変える">${esc(ownTitle(l))}</div>
      <div class="sc-aititle" title="${esc(l.title || "")}">Claudeの要約：${esc(l.title || "")}</div>`;
  }
  return `<div class="sc-title" title="${esc(l.title || "")}">${esc(l.title || "")}</div>
    <button class="sc-addtitle" data-title="${esc(key)}">＋ 題名を付ける</button>`;
}
async function saveTitle(key, value) {
  titleEdit = null;
  try {
    await post("/api/board/title", { key, title: value });
    await load({ quiet: true });
  } catch (e) {
    setStatus(`題名を保存できませんでした: ${e.message}`, "bad");
    renderGrid();
  }
}

// ---- ラベル(手で付ける「似た案件」のまとめ) ----
let labelEdit = null; // { key, value } 入力中のカード(描き直しても入力を保つ)
function labelChip(key) {
  const lb = (state.labels || {})[key];
  if (labelEdit?.key === key) {
    return `<span class="sc-labeledit"><input class="label-input" data-key="${esc(key)}" list="labelList" maxlength="40" placeholder="ラベル名（空で外す）" value="${esc(labelEdit.value)}"><span class="sub">Enter で保存・Esc で取り消し</span></span>`;
  }
  return `<button class="sc-label${lb ? "" : " empty"}" data-label="${esc(key)}" title="ラベルを付ける・変える">🏷 ${lb ? esc(lb) : "ラベル"}</button>`;
}
function refreshLabelList() {
  const names = [...new Set(Object.values(state.labels || {}))].sort();
  $("labelList").innerHTML = names.map((n) => `<option value="${esc(n)}"></option>`).join("");
}
async function saveLabel(key, value) {
  labelEdit = null;
  try {
    await post("/api/board/label", { key, label: value });
    await load({ quiet: true });
  } catch (e) {
    setStatus(`ラベルを保存できませんでした: ${e.message}`, "bad");
    renderGrid();
  }
}

// 上部の「非表示」ボタン: 一番下の「非表示」欄を開いて、そこまでスクロールする
$("hiddenBtn").addEventListener("click", () => {
  const box = $("hiddenBox");
  if (!box) return;
  openHidden = true;
  box.open = true;
  box.scrollIntoView({ block: "start", behavior: SETTINGS.settings.animate !== false ? "smooth" : "auto" });
});

// 「非表示」欄: 閉じたセッションと、使っていない日数で自動で隠したセッション
let openHidden = false;
function hiddenBlock(groups, hiddenOf) {
  if (!groups.length) return "";
  for (const g of groups) {
    groupIds.set(g.key, g.items.filter((it) => !it.dismissed).map((it) => it.id));
    groupLive.set(g.key, g.live);
  }
  const days = SETTINGS.settings.autoHideDays || 0;
  return `<details class="hidden-box" id="hiddenBox"${openHidden ? " open" : ""}>
    <summary>非表示（${groups.length}件）<span class="sub">　閉じたセッション${days ? `と、${days}日以上使っていないセッション` : ""}。続きを送るとボードに戻ります</span></summary>
    <div class="grps cols-${state.cols || 3}">${groups
      .map(
        (g) => `<section class="grp ls-${esc(g.live.state)}" data-key="${esc(g.key)}">${sessionCard(g, 0, { hidden: hiddenOf(g) })}</section>`,
      )
      .join("")}</div>
  </details>`;
}

// セッションカード(縦長): 状態・いつ・使った量・ブランチ・スキル・ファイル・経緯・質問
function sessionCard(g, activeCount, { hidden = "" } = {}) {
  const l = g.live;
  if (g.key === "__none") {
    return `<div class="sess-card">
      <div class="sc-state"><i class="dot"></i><strong>記録なし</strong></div>
      <div class="sc-title">セッションの記録が残っていない案件</div>
      <div class="sub">作ったセッションの記録が削除済み（既定で30日）です。カードの実行欄から新しいセッションで再開できます。</div>
      ${activeCount ? `<div class="sc-actions"><button class="btn small" data-group="${esc(g.key)}">すべて対応不要</button></div>` : ""}
    </div>`;
  }
  const d = l.detail || {};
  const ex = l.exchange || {};
  const row = (k, v) => (v ? `<div class="sc-row"><span class="sc-k">${k}</span><span class="sc-v">${v}</span></div>` : "");
  const chip = (t, cls = "") => `<span class="sc-chip ${cls}">${esc(t)}</span>`;
  const time = (ms) => new Date(ms).toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  return `<div class="sess-card">
    <div class="sc-state"><i class="dot"></i><strong>${LIVE_LABEL[l.state] || l.state}</strong>
      <span class="sub">${agoShort(l.lastTs)}</span>${ctxBadge(l)}${labelChip(g.key)}</div>
    ${l.note ? `<div class="sc-note">${esc(l.note)}</div>` : ""}
    ${l.archived ? `<div class="sc-note">会話の記録が消えたため、続きからは再開できません（履歴は見られます）</div>` : ""}
    ${pendingBlock(l)}
    ${titleBlock(g.key, l)}
    ${ex.question ? `<div class="sc-q"><span class="sc-k">質問</span>${esc(ex.question)}</div>` : ""}
    <div class="sc-rows">
      ${row("いつ", `${fmtTime(l.lastTs)}${d.start ? ` <span class="sub">（開始 ${fmtTime(d.start)}）</span>` : ""}`)}
      ${row("使った量", [d.context ? chip(`コンテキスト ${fmtTok(d.context)}`) : "", d.tokens ? chip(`計 ${fmtTok(d.tokens)}`) : "", d.workMs ? chip(`作業 ${fmtDur(d.workMs)}`) : ""].join(""))}
      ${row("モデル", d.model ? chip(d.model.replace(/^claude-/, "")) : "")}
      ${row("スキル", (d.skills || []).map((s) => chip(s, "skill")).join(""))}
      ${row("ブランチ", d.branch ? chip(d.branch, "mono") : "")}
      ${row("ファイル", d.fileCount || d.commits ? chip(`${d.fileCount}件${d.commits ? `（コミット${d.commits}回）` : ""}`) : "")}
      ${row("作業フォルダ", l.cwd ? `<span class="mono sub">${esc(l.cwd)}</span>` : "")}
    </div>
    ${
      d.recent?.length
        ? `<div class="sc-hist"><div class="sc-k">経緯${d.requests > d.recent.length ? `（依頼${d.requests}件中 直近${d.recent.length}件）` : ""}</div>
           ${d.recent.map((r) => `<div class="sc-hrow"><span class="sub">${time(r.ts)}</span> ${esc(r.text)}</div>`).join("")}</div>`
        : ""
    }
    ${
      ex.reply || ex.log?.length || l.state === "working"
        ? `<div class="sc-reply"><span class="sc-k">Claudeの作業（${{ working: "進行中", permission: "許可待ち", stalled: "止まっている" }[l.state] || "完了"}）</span><div class="sc-reply-body" data-key="${esc(g.key)}">${ex.log?.length ? logHtml(ex.log) : esc(ex.reply || "")}</div></div>`
        : ""
    }
    ${
      l.sessionId && !l.archived
        ? `<div class="sc-inline">
            <textarea class="sc-input" data-key="${esc(g.key)}" data-suggest="${esc(l.suggestion || "")}" rows="2" placeholder="${esc(replyHint(l.suggestion))}">${esc(drafts.get(g.key) || "")}</textarea>
            <div class="sc-inline-act"><span class="sc-msg">${esc(sendMsgs.get(g.key) || "")}</span>
              <button class="btn small primary" data-send="${esc(g.key)}">送信</button></div>
          </div>`
        : ""
    }
    <div class="sc-actions">
      <button class="btn small" data-reply="${esc(g.key)}">会話を見て返信</button>
      <button class="btn small" data-session="${esc(g.key)}">履歴</button>
      ${activeCount ? `<button class="btn small" data-group="${esc(g.key)}">残務をすべて対応不要</button>` : ""}
      ${
        hidden === "manual"
          ? `<button class="btn small" data-unhide="${esc(g.key)}">ボードに戻す</button>`
          : hidden === "auto"
            ? `<span class="sub">使っていないため自動で非表示（設定で変えられます）</span>`
            : `<button class="btn small" data-hide="${esc(g.key)}" title="ボードから閉じます（データは消えません。下の「非表示」欄から見られます）">閉じる</button>`
      }
      ${hidden ? `<button class="btn small deny" data-delete="${esc(g.key)}">完全に削除</button>` : ""}
    </div>
  </div>`;
}

// ---- 案件ボードでの許可・質問への回答 ----
// 入力途中の内容は再描画で消えないよう、確認ごとに覚えておく
const permDrafts = new Map(); // reqId -> { msg, picked: {qi: [label]}, other: {qi: text}, error }
const permDraft = (reqId) => {
  if (!permDrafts.has(reqId)) permDrafts.set(reqId, { msg: "", picked: {}, other: {}, error: "" });
  return permDrafts.get(reqId);
};

function pendingBlock(l) {
  if (!l.chatId || !l.pending?.length) return "";
  const cid = esc(l.chatId);
  return `<div class="sc-perm">${l.pending
    .map((p) => {
      const d = permDraft(p.reqId);
      const req = `data-cid="${cid}" data-req="${esc(p.reqId)}"`;
      const err = d.error ? `<div class="perm-result bad">${esc(d.error)}</div>` : "";
      if (p.kind === "question") {
        return `<div class="sc-perm-item" ${req}>
          <div class="perm-title">Claudeからの質問</div>
          ${(p.questions || [])
            .map(
              (q, qi) => `<div class="q" data-qi="${qi}" data-multi="${q.multiSelect ? 1 : 0}">
                <div class="q-text"><span class="q-head">${esc(q.header || "")}</span> ${esc(q.question)}</div>
                <div class="q-opts">${(q.options || [])
                  .map(
                    (o) =>
                      `<button class="opt${(d.picked[qi] || []).includes(o.label) ? " on" : ""}" data-label="${esc(o.label)}" title="${esc(o.description || "")}">${esc(o.label)}<small>${esc(o.description || "")}</small></button>`,
                  )
                  .join("")}</div>
                <input class="q-other" data-qi="${qi}" placeholder="その他（自由入力）" value="${esc(d.other[qi] || "")}">
              </div>`,
            )
            .join("")}
          <div class="perm-actions"><button class="btn small primary" data-perm="answer">回答する</button></div>
          ${err}
        </div>`;
      }
      return `<div class="sc-perm-item" ${req}>
        <div class="perm-title">許可の確認: <strong>${esc(p.tool)}</strong> ${p.title ? "— " + esc(p.title) : ""}</div>
        ${p.description ? `<div class="perm-desc">${esc(p.description)}</div>` : ""}
        ${p.reason ? `<div class="perm-desc">理由: ${esc(p.reason)}</div>` : ""}
        <div class="perm-input">${permInputHtml(p)}</div>
        <div class="perm-actions">
          <input class="perm-msg" placeholder="拒否する理由（任意）" value="${esc(d.msg)}">
          <button class="btn small deny" data-perm="deny">拒否</button>
          <button class="btn small primary allow" data-perm="allow">許可</button>
        </div>
        ${
          p.always?.length
            ? `<div class="perm-always">
                <button class="btn small" data-perm="always">このセッション中は許可</button>
                <span class="sub">${esc(p.always.join(" / "))}（このセッションだけ・設定ファイルには保存しません）</span>
              </div>`
            : ""
        }
        ${err}
      </div>`;
    })
    .join("")}</div>`;
}

function findPending(reqId) {
  const all = [...state.activeSessions, ...state.items.map((i) => i.live).filter(Boolean)];
  for (const l of all) {
    const p = (l.pending || []).find((x) => x.reqId === reqId);
    if (p) return p;
  }
  return null;
}

async function answerFromBoard(item, action, btn) {
  const reqId = item.dataset.req;
  const d = permDraft(reqId);
  let body;
  if (action === "answer") {
    const p = findPending(reqId);
    const answers = {};
    (p?.questions || []).forEach((q, qi) => {
      answers[q.question] = (d.other[qi] || "").trim() || (d.picked[qi] || []).join(", ");
    });
    body = { answers };
  } else if (action === "always") body = { allow: true, always: true };
  else body = action === "allow" ? { allow: true } : { allow: false, message: d.msg };
  item.querySelectorAll("button, input").forEach((x) => (x.disabled = true));
  try {
    await post("/api/chat/permission", { id: item.dataset.cid, reqId, ...body });
    permDrafts.delete(reqId);
  } catch (e) {
    d.error = `送信できませんでした: ${e.message}`;
  }
  load({ quiet: true });
}

// 再描画してもカーソル位置を保つ(入力中の文字は drafts / permDrafts に残っている)
function captureFocus() {
  const a = document.activeElement;
  if (!a || !$("grid").contains(a) || (a.tagName !== "TEXTAREA" && a.tagName !== "INPUT")) return null;
  let sel = null;
  if (a.classList.contains("sc-input")) sel = `.sc-input[data-key="${CSS.escape(a.dataset.key)}"]`;
  else if (a.classList.contains("title-input")) sel = `.title-input[data-key="${CSS.escape(a.dataset.key)}"]`;
  else if (a.classList.contains("label-input")) sel = `.label-input[data-key="${CSS.escape(a.dataset.key)}"]`;
  else {
    const item = a.closest(".sc-perm-item");
    const cls = ["perm-msg", "q-other"].find((c) => a.classList.contains(c));
    if (item && cls) sel = `.sc-perm-item[data-req="${CSS.escape(item.dataset.req)}"] .${cls}${a.dataset.qi ? `[data-qi="${a.dataset.qi}"]` : ""}`;
  }
  return sel && { sel, start: a.selectionStart, end: a.selectionEnd };
}
function restoreFocus(f) {
  const el = f && $("grid").querySelector(f.sel);
  if (!el) return;
  el.focus({ preventScroll: true }); // カードが伸びて画面外に出ても、画面は動かさない
  try {
    el.setSelectionRange(f.start, f.end);
  } catch {}
}
// 日本語の変換中に再描画すると変換が消えるので、その間だけは読み直さない
let composing = false;
$("grid").addEventListener("compositionstart", () => (composing = true));
$("grid").addEventListener("compositionend", () => (composing = false));

// セッションを閉じる / ボードに戻す(データは消さない)
async function hideSession(key, on) {
  try {
    await post("/api/board/hide", { keys: [key], hidden: on });
    await load({ quiet: true });
  } catch (e) {
    setStatus(`更新失敗: ${e.message}`, "bad");
  }
}
// 完全に削除(会話の記録と控え)。元に戻せないので必ず確認する
async function deleteSessionFromBoard(key) {
  const l = groupLive.get(key) || {};
  const ok = confirm(
    `このセッションを完全に削除します。\n\n「${shownTitle(l) || key}」\n\n会話の記録と、ダッシュボードの控えの両方を消します。元に戻せません。履歴タブからも見られなくなります。\n\n削除してよいですか？`,
  );
  if (!ok) return;
  try {
    await post("/api/board/delete", { key });
    setStatus("削除しました", "ok");
    await load({ quiet: true });
  } catch (e) {
    setStatus(`削除できませんでした: ${e.message}`, "bad");
  }
}

async function dismiss(ids, on) {
  if (!ids.length) return;
  try {
    await post("/api/board/dismiss", { ids, dismissed: on });
    await load({ quiet: true });
  } catch (e) {
    setStatus(`更新失敗: ${e.message}`, "bad");
  }
}

// 返信したカードに許可・質問が新しく出たら、返信欄より許可の欄を優先する
const seenReqs = new Set(); // 一度描いた許可・質問(新しく出たものだけを拾うため)
function freshPermInFollow() {
  const grp = followGrp();
  if (!grp) return null;
  return [...grp.querySelectorAll(".sc-perm-item[data-req]")].find((x) => !seenReqs.has(x.dataset.req)) || null;
}
function focusPermission(item) {
  // Enter を押しても何も起きない欄にカーソルを置き、続けて打った Enter で誤って許可・送信しないようにする
  const input = item.querySelector(".perm-msg, .q-other");
  if (input) input.focus({ preventScroll: true });
  else document.activeElement?.blur?.();
  item.classList.add("perm-flash");
  const anim = SETTINGS.settings.animate !== false;
  item.scrollIntoView({ block: "nearest", behavior: anim ? "smooth" : "auto" });
}

function render() {
  renderChips();
  renderLiveChips();
  renderProjects();
  const f = captureFocus();
  renderGrid();
  const fresh = freshPermInFollow();
  if (fresh) focusPermission(fresh);
  else {
    restoreFocus(f);
    focusFollow();
  }
  for (const x of $("grid").querySelectorAll(".sc-perm-item[data-req]")) seenReqs.add(x.dataset.req);
}

function openPanel(it) {
  panelDisconnect();
  $("panelMeta").textContent = `${TYPE_LABEL[it.type] || it.type} · ${it.projectLabel} · ${new Date(it.mtime).toLocaleString("ja-JP")} · ${it.file}`;
  $("panelTitle").textContent = it.name;
  $("panelDesc").textContent = it.description;
  $("panelBody").innerHTML = renderBody(it.body);
  $("panelLive").innerHTML = liveLine(it);
  renderPanelRun(it);
  $("panel").hidden = false;
  $("panel").dataset.project = it.project;
  $("panel").dataset.id = it.id;
}

async function load({ quiet = false } = {}) {
  if (!quiet) setStatus("読込中…");
  lastBoardLoad = Date.now();
  try {
    const data = await api("/api/board");
    state.items = data.items;
    state.activeSessions = data.activeSessions || [];
    state.labels = data.labels || {}; // セッションキー -> ラベル名
    refreshLabelList();
    state.hidden = data.hidden || {}; // セッションキー -> "manual"(閉じた) / "auto"(使っていない日数で自動)
    render();
    const open = !$("panel").hidden && state.items.find((i) => i.id === $("panel").dataset.id);
    if (open) $("panelLive").innerHTML = liveLine(open);
    setStatus(`更新 ${new Date().toLocaleTimeString("ja-JP")}`, "ok");
  } catch (e) {
    setStatus(
      e.message === "auth" ? "トークン無効: ターミナルに表示されたURLから開き直してください" : "読込失敗",
      "bad",
    );
  }
}

// ---- イベント ----
$("typeChips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-type]");
  if (!b) return;
  state.type = b.dataset.type;
  render();
});
$("projectSelect").addEventListener("change", (e) => {
  state.project = e.target.value;
  render();
});
$("search").addEventListener("input", (e) => {
  state.q = e.target.value;
  renderGrid();
});
$("reload").addEventListener("click", () => load());
// ---- カード上でそのまま返信 ----
$("grid").addEventListener("input", (e) => {
  if (e.target.classList.contains("label-input") && labelEdit) labelEdit.value = e.target.value;
  if (e.target.classList.contains("title-input") && titleEdit) titleEdit.value = e.target.value;
  if (e.target.classList.contains("sc-input")) drafts.set(e.target.dataset.key, e.target.value);
  const item = e.target.closest(".sc-perm-item");
  if (!item) return;
  const d = permDraft(item.dataset.req);
  if (e.target.classList.contains("perm-msg")) d.msg = e.target.value;
  if (e.target.classList.contains("q-other")) d.other[e.target.dataset.qi] = e.target.value;
});
$("grid").addEventListener("keydown", (e) => {
  if (e.target.classList.contains("title-input")) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      saveTitle(e.target.dataset.key, e.target.value);
    } else if (e.key === "Escape") {
      titleEdit = null;
      renderGrid();
    }
    return;
  }
  if (e.target.classList.contains("label-input")) {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === "Enter") {
      e.preventDefault();
      saveLabel(e.target.dataset.key, e.target.value);
    } else if (e.key === "Escape") {
      labelEdit = null;
      renderGrid();
    }
    return;
  }
  if (!e.target.classList.contains("sc-input")) return;
  if (acceptSuggestion(e)) return;
  const btn = e.target.closest(".sc-inline").querySelector("[data-send]");
  handleSendKey(e, () => inlineSend(e.target.dataset.key, btn));
});

function setSendMsg(key, msg, btn) {
  sendMsgs.set(key, msg);
  const m = btn?.closest(".sc-inline")?.querySelector(".sc-msg");
  if (m) m.textContent = msg;
  setTimeout(() => sendMsgs.get(key) === msg && sendMsgs.delete(key), 60_000);
}

async function inlineSend(key, btn) {
  const l = groupLive.get(key);
  const text = (drafts.get(key) || "").trim();
  if (!l || !text) return setSendMsg(key, "返信を入力してください", btn);
  // ターミナルで開いたままの可能性があるセッションは、2回押しで送る
  const recent = !l.chatId && l.lastTs && Date.now() - l.lastTs < 15 * 60_000;
  if (recent && btn.dataset.armed !== "1") {
    btn.dataset.armed = "1";
    btn.textContent = "もう一度押すと送信";
    setSendMsg(key, "15分以内に動いていたセッションです。ターミナルで開いたままなら閉じてから送ってください。", btn);
    setTimeout(() => {
      btn.dataset.armed = "";
      btn.textContent = "送信";
    }, 6000);
    return;
  }
  prepareNotify();
  btn.disabled = true;
  try {
    let chatId = l.chatId;
    if (chatId) await post("/api/chat/send", { id: chatId, text });
    else chatId = (await post("/api/chat/start", { text, cwd: l.cwd, resume: l.sessionId, source: "ui" })).id;
    drafts.delete(key);
    // 続けて入力できるよう、このカードの返信欄を空にしてカーソルを置いたままにする
    const ta = btn.closest(".sc-inline")?.querySelector(".sc-input");
    if (ta) {
      ta.value = "";
      ta.focus({ preventScroll: true });
    }
    follow = { chatId, key, until: Date.now() + 10 * 60_000 };
    setSendMsg(key, "送信しました。サーバーで実行中です。", btn);
    watchChats();
    load({ quiet: true });
  } catch (err) {
    setSendMsg(key, `送信できませんでした: ${err.message}`, btn);
    btn.disabled = false;
  }
}

// ---- 列数(1〜3) ----
try {
  const c = Number(localStorage.getItem("cc-cols"));
  state.cols = c >= 1 && c <= 6 ? c : 3; // 1〜6列(初期は3)
} catch {
  state.cols = 3;
}
$("colSelect").value = String(state.cols);
$("colSelect").addEventListener("change", (e) => {
  state.cols = Number(e.target.value);
  try {
    localStorage.setItem("cc-cols", String(state.cols));
  } catch {}
  renderGrid();
});

// 案件メモリーの開閉を覚える(toggle は伝わらないので capture で拾う)
$("grid").addEventListener(
  "toggle",
  (e) => {
    const d = e.target;
    if (d.id === "hiddenBox") return (openHidden = d.open);
    if (d.classList?.contains("bucket")) {
      if (d.open) closedBuckets.delete(d.dataset.bucket);
      else closedBuckets.add(d.dataset.bucket);
      return saveClosedBuckets();
    }
    if (!d.classList?.contains("grp-mem")) return;
    if (d.open) openMem.add(d.dataset.key);
    else openMem.delete(d.dataset.key);
    try {
      localStorage.setItem("cc-open-mem", JSON.stringify([...openMem]));
    } catch {}
  },
  true,
);
$("grid").addEventListener("keydown", (e) => {
  if (e.key !== "Enter" || !e.target.classList.contains("card")) return;
  const it = state.items.find((i) => i.id === e.target.dataset.id);
  if (it) openPanel(it);
});
// 「セッションでまとめる」の設定はこのブラウザに覚えておく
try {
  state.group = localStorage.getItem("cc-group") !== "0";
} catch {
  state.group = true;
}
$("groupToggle").checked = state.group;
$("groupToggle").addEventListener("change", (e) => {
  state.group = e.target.checked;
  try {
    localStorage.setItem("cc-group", state.group ? "1" : "0");
  } catch {}
  renderGrid();
});
$("liveChips").addEventListener("click", (e) => {
  const b = e.target.closest("[data-live]");
  if (!b) return;
  state.live = b.dataset.live;
  render();
});
// 稼働状態は30秒ごとに更新(案件ボードを表示中のときだけ)
// 作業中のカードがある間は、途中の返答が見えるよう10秒ごとにする
const boardVisible = () => !$("board").hidden && !document.hidden;
let lastBoardLoad = 0;
const anyWorking = () =>
  state.activeSessions.some((s) => s.state === "working") || state.items.some((i) => i.live?.state === "working");
setInterval(() => {
  if (!boardVisible() || composing) return;
  const wait = anyWorking() ? 10_000 : 30_000;
  if (Date.now() - lastBoardLoad >= wait - 500) load({ quiet: true });
}, 5_000);
document.addEventListener("visibilitychange", () => boardVisible() && !composing && load({ quiet: true }));

// ---- ダッシュボードで動かしているセッションの見張り(5秒ごと) ----
// 状態(作業中→許可待ちなど)が変わったら、30秒を待たずにボードを読み直し、音と通知で知らせる
let chatSig = "";
const chatPrev = new Map(); // chatId -> 前回の状態
async function watchChats() {
  try {
    const { chats } = await api("/api/chat/list");
    for (const c of chats) {
      const prev = chatPrev.get(c.id);
      if (prev && prev !== c.status) {
        if (c.status === "waiting") notify("許可待ち", c.title);
        else if (c.status === "idle" && prev === "running") notify("返事待ち", `Claudeの作業が終わりました: ${c.title}`);
      }
      chatPrev.set(c.id, c.status);
    }
    document.title = chats.some((c) => c.status === "waiting") ? "● 許可待ち - cc-dashboard" : "cc-dashboard";
    const sig = chats
      .map((c) => `${c.id}:${c.status}:${c.sessionId || ""}:${c.replies || 0}:${c.suggestion || ""}:${(c.pending || []).map((p) => p.reqId).join(",")}`)
      .join("|");
    if (sig === chatSig) return;
    if (!boardVisible() || composing) return; // 表示されたとき・変換が終わったときに拾う
    chatSig = sig;
    load({ quiet: true });
  } catch {}
}
setInterval(watchChats, 5_000);
watchChats();

function openSessionFromBoard(e) {
  const s = e.target.closest("[data-session]");
  if (!s) return false;
  e.stopPropagation();
  showTab("history");
  openSession(s.dataset.session, { toEnd: true });
  return true;
}
$("panelLive").addEventListener("click", openSessionFromBoard);
$("grid").addEventListener("click", (e) => {
  if (openSessionFromBoard(e)) return;
  const permItem = e.target.closest(".sc-perm-item");
  if (permItem) {
    const opt = e.target.closest(".opt");
    if (opt) {
      const q = opt.closest(".q");
      const d = permDraft(permItem.dataset.req);
      const qi = q.dataset.qi;
      const cur = d.picked[qi] || [];
      const label = opt.dataset.label;
      d.picked[qi] = cur.includes(label)
        ? cur.filter((x) => x !== label)
        : q.dataset.multi === "1"
          ? [...cur, label]
          : [label];
      for (const x of q.querySelectorAll(".opt")) x.classList.toggle("on", d.picked[qi].includes(x.dataset.label));
      return;
    }
    const act = e.target.closest("[data-perm]");
    if (act) answerFromBoard(permItem, act.dataset.perm, act);
    return;
  }
  const send = e.target.closest("[data-send]");
  if (send) return inlineSend(send.dataset.send, send);
  const rep = e.target.closest("[data-reply]");
  if (rep) {
    const l = groupLive.get(rep.dataset.reply);
    if (l) openSessionPanel(l);
    return;
  }
  const d = e.target.closest("[data-dismiss]");
  if (d) return dismiss([d.dataset.dismiss], d.dataset.on === "1");
  const tBtn = e.target.closest("[data-title]");
  if (tBtn) {
    const k = tBtn.dataset.title;
    titleEdit = { key: k, value: ownTitle(groupLive.get(k)) };
    renderGrid();
    $("grid").querySelector(`.title-input[data-key="${CSS.escape(k)}"]`)?.focus();
    return;
  }
  const lbBtn = e.target.closest("[data-label]");
  if (lbBtn) {
    labelEdit = { key: lbBtn.dataset.label, value: (state.labels || {})[lbBtn.dataset.label] || "" };
    renderGrid();
    $("grid").querySelector(`.label-input[data-key="${CSS.escape(labelEdit.key)}"]`)?.focus();
    return;
  }
  const hb = e.target.closest("[data-hide],[data-unhide]");
  if (hb) return hideSession(hb.dataset.hide || hb.dataset.unhide, !!hb.dataset.hide);
  const del = e.target.closest("[data-delete]");
  if (del) return deleteSessionFromBoard(del.dataset.delete);
  const g = e.target.closest("[data-group]");
  if (g) return dismiss(groupIds.get(g.dataset.group) || [], true);
  const c = e.target.closest(".card");
  if (!c) return;
  const it = state.items.find((i) => i.id === c.dataset.id);
  if (it) openPanel(it);
});
$("panelClose").addEventListener("click", () => ($("panel").hidden = true));
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") $("panel").hidden = true;
});
$("panelBody").addEventListener("click", (e) => {
  const a = e.target.closest(".mlink");
  if (!a) return;
  e.preventDefault();
  const proj = $("panel").dataset.project;
  const it = state.items.find((i) => i.name === a.dataset.name && i.project === proj);
  if (it) openPanel(it);
  else a.classList.add("missing");
});

// ---- タブ切替 ----
const tabsLoaded = { board: true, history: false, work: false, todo: false };
function showTab(name) {
  for (const t of document.querySelectorAll(".tab")) {
    const on = t.dataset.tab === name;
    t.classList.toggle("active", on);
    t.setAttribute("aria-selected", String(on));
  }
  for (const n of ["board", "history", "work", "changes", "todo", "settings"]) $(n).hidden = n !== name;
  if (name === "changes") loadChanges();
  if (name === "todo") renderTodo();
  if (name === "settings") fillSettings();
  // ボードに戻ったら最新を読み直す
  if (name === "board") load({ quiet: true });
  if (name === "work" && !tabsLoaded.work) {
    tabsLoaded.work = true;
    loadWork();
  }
  $("panel").hidden = true;
  if (name === "history" && !tabsLoaded.history) {
    tabsLoaded.history = true;
    searchHistory();
  }
}
document.querySelector(".tabs").addEventListener("click", (e) => {
  const b = e.target.closest("[data-tab]");
  if (b && !b.disabled) showTab(b.dataset.tab);
});

// ---- 履歴 ----
const hist = { q: "", items: [], current: null, seq: 0 };

function terms() {
  return hist.q.toLowerCase().split(/\s+/).filter(Boolean);
}

function highlight(text) {
  let html = esc(text);
  for (const t of terms()) {
    const re = new RegExp(esc(t).replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi");
    html = html.replace(re, (m) => `<mark>${m}</mark>`);
  }
  return html;
}

function fmtTime(ms) {
  return ms ? new Date(ms).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" }) : "";
}

function fmtTok(n) {
  if (!n) return "0";
  if (n >= 1e9) return (n / 1e9).toFixed(2) + "B";
  if (n >= 1e6) return (n / 1e6).toFixed(1) + "M";
  if (n >= 1e3) return Math.round(n / 1e3) + "k";
  return String(n);
}

function fmtDur(ms) {
  const m = Math.round((ms || 0) / 60_000);
  if (m < 60) return `${m}分`;
  return `${Math.floor(m / 60)}時間${String(m % 60).padStart(2, "0")}分`;
}

function tokBreakdown(t) {
  return `新規入力 ${fmtTok(t.i)} · キャッシュ作成 ${fmtTok(t.cw)} · キャッシュ読込 ${fmtTok(t.cr)} · 出力 ${fmtTok(t.o)}`;
}

function renderHistList() {
  $("hitems").innerHTML = hist.items.length
    ? hist.items
        .map(
          (s) => `<button class="hitem${hist.current === s.key ? " on" : ""}" data-key="${esc(s.key)}">
            <div class="hitem-title">${s.archived ? `<span class="arch">控え</span>` : ""}${highlight(s.customTitle || s.title)}</div>
            ${s.customTitle ? `<div class="hitem-meta">Claudeの要約：${highlight(s.title)}</div>` : ""}
            <div class="hitem-meta">${esc(s.projectLabel)} · ${fmtTime(s.end)} · 依頼${s.userCount}</div>
            <div class="hitem-meta">作業 ${fmtDur(s.workMs)} · ${fmtTok(s.tokens.total)} トークン${s.model ? ` · ${esc(s.model.replace(/^claude-/, ""))}` : ""}</div>
            ${s.snippet ? `<div class="hitem-snip">${highlight(s.snippet)}</div>` : ""}
          </button>`,
        )
        .join("")
    : `<p class="empty">該当するセッションはありません</p>`;
}

async function searchHistory() {
  const seq = ++hist.seq;
  $("hsummary").textContent = "検索中…（初回は索引作成に時間がかかります）";
  try {
    const data = await api(`/api/sessions?q=${encodeURIComponent(hist.q)}`);
    if (seq !== hist.seq) return;
    hist.items = data.items;
    $("hsummary").textContent =
      data.total > data.items.length ? `${data.total} 件中 ${data.items.length} 件を表示` : `${data.total} 件`;
    renderHistList();
  } catch {
    if (seq === hist.seq) $("hsummary").textContent = "検索に失敗しました";
  }
}

function toolChips(tools) {
  const e = Object.entries(tools || {});
  return e.length
    ? `<div class="tools">${e.map(([k, v]) => `<span class="tool">${esc(k)}${v > 1 ? `×${v}` : ""}</span>`).join("")}</div>`
    : "";
}

async function openSession(key, { toEnd = false } = {}) {
  hist.current = key;
  renderHistList();
  $("hdetail").innerHTML = `<p class="empty">読込中…</p>`;
  let s;
  try {
    s = await api(`/api/session?key=${encodeURIComponent(key)}`);
  } catch {
    $("hdetail").innerHTML = `<p class="empty">読込に失敗しました</p>`;
    return;
  }
  if (hist.current !== key) return;
  const resumeCmd = `claude --resume ${s.id}`;
  $("hdetail").innerHTML = `
    <div class="hd-head">
      <h2>${esc(s.customTitle || s.title)}</h2>
      ${s.customTitle ? `<div class="hd-meta">Claudeの要約：${esc(s.title)}</div>` : ""}
      <div class="hd-meta">${esc(s.projectLabel)} · ${fmtTime(s.start)} 〜 ${fmtTime(s.end)} · 依頼${s.userCount} / 返答${s.assistantCount}</div>
      <div class="hd-meta">${esc(s.cwd)}</div>
      <dl class="hd-info">
        <dt>作業時間</dt><dd>${fmtDur(s.workMs)}</dd>
        <dt>トークン</dt><dd>${fmtTok(s.tokens.total)} <span class="sub">（${tokBreakdown(s.tokens)}）</span></dd>
        <dt>モデル</dt><dd>${Object.entries(s.models || {}).map(([m, n]) => `${esc(m)} <span class="sub">${n}回</span>`).join(" / ") || "-"}</dd>
        <dt>ブランチ</dt><dd>${esc(s.branch || "-")}</dd>
        <dt>編集ファイル</dt><dd>${
          s.files.length
            ? `<details><summary>${s.files.length}件${s.commits ? ` · コミット${s.commits}回` : ""}</summary><ul class="files">${s.files
                .map((f) => `<li>${esc(f.file)} <span class="sub">×${f.count}</span></li>`)
                .join("")}</ul></details>`
            : `なし${s.commits ? ` · コミット${s.commits}回` : ""}`
        }</dd>
      </dl>
      ${
        s.archived
          ? `<div class="hd-actions"><span class="arch">控え</span><span class="hd-meta">Claude Code 側の記録は削除済みのため、続きから再開はできません</span></div>`
          : `<div class="hd-actions">
        <code class="resume">${esc(resumeCmd)}</code>
        <button class="btn" id="copyResume">コピー</button>
        <button class="btn primary" id="resumeChat">サーバーで続きから</button>
      </div>`
      }
    </div>
    <div class="msgs">
      ${s.messages
        .map(
          (m) => `<div class="msg ${m.role}">
            <div class="msg-meta">${m.role === "user" ? "あなた" : "Claude"} · ${fmtTime(m.ts)}</div>
            ${m.text ? `<div class="msg-text">${highlight(m.text)}</div>` : ""}
            ${toolChips(m.tools)}
          </div>`,
        )
        .join("")}
    </div>`;
  if (!s.archived) bindResumeActions(s, resumeCmd);
  const firstHit = $("hdetail").querySelector("mark");
  if (firstHit) firstHit.scrollIntoView({ block: "center" });
  else if (toEnd) $("hdetail").scrollTop = $("hdetail").scrollHeight; // ボードから開いたときは最新のやり取りへ
  else $("hdetail").scrollTop = 0;
}

function bindResumeActions(s, resumeCmd) {
  $("copyResume").addEventListener("click", async (e) => {
    try {
      await navigator.clipboard.writeText(resumeCmd);
      e.target.textContent = "コピー済";
    } catch {
      e.target.textContent = "失敗";
    }
  });
  $("resumeChat").addEventListener("click", () => {
    // ボードに出ている(ダッシュボードで動いている)セッションならその状態を使う
    const known = [...state.activeSessions, ...state.items.map((i) => i.live).filter(Boolean)].find((l) => l.sessionId === s.id);
    showTab("board");
    openSessionPanel(known || { sessionKey: s.key, sessionId: s.id, cwd: s.cwd, title: s.title, lastTs: s.end, state: "dormant" });
  });
}

let hTimer = 0;
$("hq").addEventListener("input", (e) => {
  hist.q = e.target.value.trim();
  clearTimeout(hTimer);
  hTimer = setTimeout(searchHistory, 250);
});
$("hitems").addEventListener("click", (e) => {
  const b = e.target.closest(".hitem");
  if (b) openSession(b.dataset.key);
});

// ---- 使用枠(上部バー) ----
function fmtReset(ms) {
  if (!ms) return "";
  const d = new Date(ms);
  const sameDay = d.toDateString() === new Date().toDateString();
  const hm = d.toLocaleTimeString("ja-JP", { hour: "2-digit", minute: "2-digit" });
  return sameDay ? hm : `${d.getMonth() + 1}/${d.getDate()} ${hm}`;
}

// 「このペースでリセットまでもつか」の見込み(Claude は呼ばず、使用率と経過時間から計算する)
// 今のペースがリセットまで続くと仮定する。枠が始まってすぐはぶれるので判断しない
const WINDOW_MS = { "5時間": 5 * 3_600_000, 週: 7 * 86_400_000 };
function durJa(ms) {
  const m = Math.max(1, Math.round(ms / 60_000));
  const d = Math.floor(m / 1440);
  const h = Math.floor((m % 1440) / 60);
  const mm = m % 60;
  if (d) return `${d}日${h ? `${h}時間` : ""}`;
  if (h) return `${h}時間${mm ? `${mm}分` : ""}`;
  return `${mm}分`;
}
function paceOf(label, w) {
  const win = WINDOW_MS[label];
  if (!w || !w.resetsAt || !win) return null;
  const left = w.resetsAt - Date.now();
  if (w.percent >= 100) return { level: "hot", short: "上限", text: `上限に達しています（リセットは ${durJa(left)}後）` };
  const elapsed = win - left;
  if (elapsed < win * 0.1 || w.percent < 1) return { level: "", short: "", text: "まだ判断できません（枠が始まったばかり、またはほとんど使っていません）" };
  const rate = w.percent / elapsed; // ％/ミリ秒
  const proj = w.percent + rate * left;
  if (proj < 90) return { level: "ok", short: "もつ", text: `このペースならリセットまでもちます（リセット時の見込み 約${Math.round(proj)}%）` };
  if (proj < 103) return { level: "warn", short: "ぎりぎり", text: `このペースだとリセット時に約${Math.round(proj)}%で、ぎりぎりです` };
  const toFull = (100 - w.percent) / rate;
  return { level: "hot", short: `約${durJa(toFull)}で上限`, text: `このペースだと 約${durJa(toFull)}後に上限（リセットは ${durJa(left)}後）` };
}

function usageItem(label, w) {
  if (!w) return "";
  const level = w.percent >= 90 ? "hot" : w.percent >= 80 ? "warn" : "";
  const p = paceOf(label, w);
  const tip = p ? `${label}枠：${p.text}` : "";
  return `<span class="u-item ${level}" title="${esc(tip)}"><span class="u-label">${label}</span>
    <span class="u-meter"><span data-width="${Math.min(100, w.percent)}"></span></span>
    <span class="u-pct">${w.percent}%</span>${p?.short ? `<span class="u-pace ${p.level}">${esc(p.short)}</span>` : ""}<span class="u-reset">${fmtReset(w.resetsAt)} リセット</span></span>`;
}

async function loadUsage(force = false) {
  const el = $("usage");
  try {
    const u = await api(`/api/usage${force ? "?force=1" : ""}`);
    if (!u.available) {
      el.innerHTML = `<span class="u-reset">使用枠: ${esc(u.reason || "取得できません")}</span>`;
      return;
    }
    el.innerHTML = usageItem("5時間", u.fiveHour) + usageItem("週", u.sevenDay);
    // マウスを乗せると見込みのコメントを出す(各枠の上では、その枠のコメント)
    const notes = [["5時間", u.fiveHour], ["週", u.sevenDay]].map(([l, w]) => paceOf(l, w) && `${l}枠：${paceOf(l, w).text}`).filter(Boolean);
    el.title = [...notes, `取得 ${new Date(u.fetchedAt).toLocaleTimeString("ja-JP")}（押すと更新・見込みは今のペースが続く前提の計算）`].join("\n");
    for (const s of el.querySelectorAll("[data-width]")) s.style.width = `${s.dataset.width}%`;
  } catch {
    el.innerHTML = `<span class="u-reset">使用枠: 取得失敗</span>`;
  }
}
$("usage").addEventListener("click", () => loadUsage(true));
loadUsage();
setInterval(() => loadUsage(), 5 * 60_000);

// ---- 作業履歴 ----
const work = { days: [], day: "" };

async function loadWork(day = "") {
  let d;
  try {
    d = await api(`/api/daily?date=${encodeURIComponent(day)}`);
  } catch {
    $("workSum").textContent = "読込に失敗しました";
    return;
  }
  work.days = d.days;
  work.day = d.day;
  $("workDay").innerHTML = d.days
    .map((x) => {
      const w = new Date(x + "T00:00:00").toLocaleDateString("ja-JP", { weekday: "short" });
      return `<option value="${x}"${x === d.day ? " selected" : ""}>${x}（${w}）</option>`;
    })
    .join("");
  const i = d.days.indexOf(d.day);
  $("workPrev").disabled = i < 0 || i >= d.days.length - 1;
  $("workNext").disabled = i <= 0;
  $("workNote").textContent = `作業時間は、${d.idleGapMin}分以上間が空いた分を除いています`;

  $("workSum").innerHTML = `
    <div class="stat"><div class="stat-v">${fmtDur(d.totalWorkMs)}</div><div class="stat-l">実作業時間</div></div>
    <div class="stat"><div class="stat-v">${d.rows.length}</div><div class="stat-l">セッション</div></div>
    <div class="stat"><div class="stat-v">${fmtTok(d.totalTokens.total)}</div><div class="stat-l">トークン</div></div>
    <div class="stat wide"><div class="stat-l">内訳</div><div class="sub">${tokBreakdown(d.totalTokens)}</div></div>`;

  renderTimeline(d);
  renderWorkTable(d);
}

function renderTimeline(d) {
  const segs = d.rows.flatMap((r) => r.segments);
  if (!segs.length) {
    $("timeline").innerHTML = `<p class="empty">この日の作業区間はありません</p>`;
    return;
  }
  const H = 3_600_000;
  const from = Math.max(d.from, Math.floor(Math.min(...segs.map((s) => s[0])) / H) * H);
  const to = Math.min(d.to, Math.ceil(Math.max(...segs.map((s) => s[1])) / H) * H || d.from + H);
  const span = Math.max(to - from, H);
  const pct = (t) => ((t - from) / span) * 100;
  const ticks = [];
  for (let t = from; t <= to; t += H) ticks.push(`<span class="tick" data-left="${pct(t)}">${new Date(t).getHours()}</span>`);
  $("timeline").innerHTML =
    `<div class="tl-row tl-axis"><div class="tl-label"></div><div class="tl-track">${ticks.join("")}</div></div>` +
    d.rows
      .filter((r) => r.segments.length)
      .map(
        (r, idx) => `<div class="tl-row">
          <button class="tl-label link" data-key="${esc(r.key)}" title="${esc(r.title)}">${esc(r.title)}</button>
          <div class="tl-track">${r.segments
            .map(
              ([a, b]) =>
                `<span class="tl-bar c${idx % 6}" data-left="${pct(a)}" data-width="${pct(b) - pct(a)}" title="${new Date(a).toLocaleTimeString("ja-JP", { timeStyle: "short" })}〜${new Date(b).toLocaleTimeString("ja-JP", { timeStyle: "short" })}"></span>`,
            )
            .join("")}</div>
        </div>`,
      )
      .join("");
  applyGeom($("timeline"));
}

// CSPでstyle属性が使えないため、位置と幅はCSSOMで設定する
function applyGeom(root) {
  for (const el of root.querySelectorAll("[data-left]")) el.style.left = `${el.dataset.left}%`;
  for (const el of root.querySelectorAll("[data-width]")) el.style.width = `max(3px, ${el.dataset.width}%)`;
}

function renderWorkTable(d) {
  if (!d.rows.length) {
    $("workTable").innerHTML = `<p class="empty">この日の記録はありません</p>`;
    return;
  }
  const maxW = Math.max(...d.rows.map((r) => r.workMs), 1);
  const maxT = Math.max(...d.rows.map((r) => r.tokens.total), 1);
  const total = d.totalTokens.total || 1;
  $("workTable").innerHTML = `<table class="wt">
    <thead><tr><th>セッション</th><th>作業時間</th><th>トークン</th><th>割合</th></tr></thead>
    <tbody>${d.rows
      .map(
        (r) => `<tr>
          <td><button class="link" data-key="${esc(r.key)}">${r.archived ? `<span class="arch">控え</span>` : ""}${esc(r.title)}</button><div class="sub">${esc(r.projectLabel)}</div></td>
          <td><div class="num">${fmtDur(r.workMs)}</div><div class="meter"><span data-width="${(r.workMs / maxW) * 100}"></span></div></td>
          <td title="${tokBreakdown(r.tokens)}"><div class="num">${fmtTok(r.tokens.total)}</div><div class="meter tok"><span data-width="${(r.tokens.total / maxT) * 100}"></span></div></td>
          <td class="num">${((r.tokens.total / total) * 100).toFixed(1)}%</td>
        </tr>`,
      )
      .join("")}</tbody></table>`;
  applyGeom($("workTable"));
}

$("workDay").addEventListener("change", (e) => loadWork(e.target.value));
$("workPrev").addEventListener("click", () => {
  const i = work.days.indexOf(work.day);
  if (i >= 0 && i < work.days.length - 1) loadWork(work.days[i + 1]);
});
$("workNext").addEventListener("click", () => {
  const i = work.days.indexOf(work.day);
  if (i > 0) loadWork(work.days[i - 1]);
});
// セッション名を押すと履歴タブで詳細を開く
$("work").addEventListener("click", (e) => {
  const b = e.target.closest("[data-key]");
  if (!b) return;
  showTab("history");
  openSession(b.dataset.key);
});

// ---- Todo ----
const todo = { items: [], done: {}, ym: null };
const KIND_LABEL = { once: "1回", daily: "毎日", weekly: "毎週", monthly: "毎月" };
const WD = ["日", "月", "火", "水", "木", "金", "土"];

function ymd(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function occursOn(it, d) {
  const key = ymd(d);
  if (it.kind === "once") return it.date === key;
  if (it.startDate && key < it.startDate) return false;
  const dow = d.getDay();
  if (it.kind === "daily") return !it.weekdaysOnly || (dow >= 1 && dow <= 5);
  if (it.kind === "weekly") return (it.weekdays || []).includes(dow);
  if (it.kind === "monthly") {
    const last = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    return d.getDate() === Math.min(it.dayOfMonth, last);
  }
  return false;
}

const isDone = (it, key) => !!todo.done[`${it.id}@${key}`];

// 予定日を過ぎてまだの「1回だけ」の予定
function overdue(todayKey) {
  return todo.items.filter((it) => it.kind === "once" && it.date < todayKey && !isDone(it, it.date));
}

async function loadTodos() {
  try {
    const d = await api("/api/todos");
    todo.items = d.items;
    todo.done = d.done;
  } catch {}
  updateTodoBadge();
}

function updateTodoBadge() {
  const now = new Date();
  const key = ymd(now);
  const n = todo.items.filter((it) => occursOn(it, now) && !isDone(it, key)).length + overdue(key).length;
  $("todoBadge").hidden = !n;
  $("todoBadge").textContent = n;
}

function todoLine(it, key, { late = false, compact = false } = {}) {
  const done = isDone(it, key);
  return `<div class="td${done ? " done" : ""}${late ? " late" : ""}">
    <button class="td-check" data-act="toggle" data-id="${esc(it.id)}" data-date="${key}" title="${done ? "まだに戻す" : "済みにする"}">${done ? "✓" : late ? "!" : "○"}</button>
    <button class="td-title link" data-act="edit" data-id="${esc(it.id)}" title="${esc(it.note || it.title)}">${esc(it.title)}</button>
    ${compact ? "" : `<span class="sub">${KIND_LABEL[it.kind]}${late ? `・${it.date}` : ""}</span>`}
    <button class="td-go" data-act="start" data-id="${esc(it.id)}" title="新しいセッションで開始">↗</button>
  </div>`;
}

function renderTodo() {
  if (!tabsLoaded.todo) {
    tabsLoaded.todo = true;
    loadTodos().then(renderTodo);
    return;
  }
  const now = new Date();
  const todayKey = ymd(now);
  if (!todo.ym) todo.ym = [now.getFullYear(), now.getMonth()];
  const [y, m] = todo.ym;

  // 今日やること
  const today = todo.items.filter((it) => occursOn(it, now));
  const late = overdue(todayKey);
  $("todayTitle").textContent = `今日やること（${now.getMonth() + 1}/${now.getDate()} ${WD[now.getDay()]}）`;
  $("todayList").innerHTML =
    late.map((it) => todoLine(it, it.date, { late: true })).join("") + today.map((it) => todoLine(it, todayKey)).join("") ||
    `<p class="empty">今日の予定はありません</p>`;

  // 月カレンダー
  $("calTitle").textContent = `${y}年${m + 1}月`;
  const first = new Date(y, m, 1);
  const start = new Date(y, m, 1 - first.getDay());
  const cells = [];
  for (let i = 0; i < 42; i++) {
    const d = new Date(start.getFullYear(), start.getMonth(), start.getDate() + i);
    if (i >= 35 && d.getMonth() !== m) break;
    const key = ymd(d);
    const items = todo.items.filter((it) => occursOn(it, d));
    cells.push(`<div class="cal-cell${d.getMonth() !== m ? " other" : ""}${key === todayKey ? " today" : ""} dow${d.getDay()}">
      <div class="cal-day">${d.getDate()}</div>
      ${items.map((it) => todoLine(it, key, { late: key < todayKey && it.kind === "once" && !isDone(it, key), compact: true })).join("")}
    </div>`);
  }
  $("cal").innerHTML = WD.map((w, i) => `<div class="cal-head dow${i}">${w}</div>`).join("") + cells.join("");
  updateTodoBadge();
}

function setKindFields() {
  const kind = $("todoForm").kind.value;
  for (const k of ["once", "daily", "weekly", "monthly"]) $("todoForm").querySelector(`.k-${k}`).hidden = k !== kind;
  $("todoForm").querySelector(".k-repeat").hidden = kind === "once";
}

function openTodoForm(it, defaultDate) {
  const f = $("todoForm");
  f.reset();
  f.dataset.id = it?.id || "";
  $("todoDlgTitle").textContent = it ? "予定を編集" : "予定を追加";
  $("todoDelete").hidden = !it;
  $("todoError").textContent = "";
  f.todoTitle.value = it?.title || "";
  f.kind.value = it?.kind || "once";
  f.date.value = it?.date || defaultDate || ymd(new Date());
  f.weekdaysOnly.checked = !!it?.weekdaysOnly;
  for (const c of f.querySelectorAll('input[name="wd"]')) c.checked = (it?.weekdays || []).includes(Number(c.value));
  f.dayOfMonth.value = it?.dayOfMonth || "";
  f.startDate.value = it?.startDate || "";
  f.note.value = it?.note || "";
  setKindFields();
  $("todoDialog").showModal();
  f.todoTitle.focus();
}

async function submitTodo(e) {
  e.preventDefault();
  const f = $("todoForm");
  const body = {
    id: f.dataset.id || undefined,
    title: f.todoTitle.value,
    kind: f.kind.value,
    date: f.date.value,
    weekdaysOnly: f.weekdaysOnly.checked,
    weekdays: [...f.querySelectorAll('input[name="wd"]:checked')].map((c) => Number(c.value)),
    dayOfMonth: Number(f.dayOfMonth.value),
    startDate: f.startDate.value,
    note: f.note.value,
  };
  try {
    await post("/api/todos/save", body);
    $("todoDialog").close();
    await loadTodos();
    renderTodo();
  } catch (err) {
    $("todoError").textContent = err.message;
  }
}

$("todoForm").kind.addEventListener("change", setKindFields);
$("todoForm").addEventListener("submit", submitTodo);
$("todoCancel").addEventListener("click", () => $("todoDialog").close());
$("todoDelete").addEventListener("click", async () => {
  const id = $("todoForm").dataset.id;
  if (!id) return;
  const btn = $("todoDelete");
  // ブラウザの確認ダイアログは使わず、2回押しで削除する
  if (btn.dataset.armed !== "1") {
    btn.dataset.armed = "1";
    btn.textContent = "もう一度押すと削除";
    setTimeout(() => {
      btn.dataset.armed = "";
      btn.textContent = "削除";
    }, 3000);
    return;
  }
  btn.dataset.armed = "";
  btn.textContent = "削除";
  try {
    await post("/api/todos/delete", { id });
    $("todoDialog").close();
    await loadTodos();
    renderTodo();
  } catch (err) {
    $("todoError").textContent = err.message;
  }
});
$("todoAdd").addEventListener("click", () => openTodoForm(null));
$("calPrev").addEventListener("click", () => {
  const [y, m] = todo.ym;
  todo.ym = m === 0 ? [y - 1, 11] : [y, m - 1];
  renderTodo();
});
$("calNext").addEventListener("click", () => {
  const [y, m] = todo.ym;
  todo.ym = m === 11 ? [y + 1, 0] : [y, m + 1];
  renderTodo();
});
$("calToday").addEventListener("click", () => {
  todo.ym = null;
  renderTodo();
});
$("todo").addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]");
  if (!b) {
    // 日付の空き部分を押したら、その日の予定を追加
    const cell = e.target.closest(".cal-cell");
    if (cell && e.target.classList.contains("cal-cell")) {
      const idx = [...$("cal").querySelectorAll(".cal-cell")].indexOf(cell);
      const [y, m] = todo.ym;
      const first = new Date(y, m, 1);
      openTodoForm(null, ymd(new Date(y, m, 1 - first.getDay() + idx)));
    }
    return;
  }
  const it = todo.items.find((x) => x.id === b.dataset.id);
  if (!it) return;
  if (b.dataset.act === "edit") openTodoForm(it);
  else if (b.dataset.act === "toggle") {
    const key = b.dataset.date;
    try {
      await post("/api/todos/done", { id: it.id, date: key, done: !isDone(it, key) });
      await loadTodos();
      renderTodo();
    } catch {}
  } else if (b.dataset.act === "start") {
    openNewSessionPanel({ text: it.note ? `${it.title}\n\n${it.note}` : it.title });
  }
});
loadTodos();

// ---- サーバー呼び出し・通知 ----
async function post(path, body) {
  const r = await fetch(path, {
    method: "POST",
    headers: { "x-cc-token": TOKEN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error || String(r.status));
  return j;
}

// 通知: 音はユーザー操作後に用意したAudioContextで鳴らす
const notifyState = { audio: null };
function prepareNotify() {
  try {
    if (!notifyState.audio) notifyState.audio = new AudioContext();
    notifyState.audio.resume();
  } catch {}
  if ("Notification" in window && Notification.permission === "default") Notification.requestPermission();
}
function beep() {
  const ctx = notifyState.audio;
  if (!ctx) return;
  const o = ctx.createOscillator();
  const g = ctx.createGain();
  o.frequency.value = 880;
  g.gain.setValueAtTime(0.0001, ctx.currentTime);
  g.gain.exponentialRampToValueAtTime(0.15, ctx.currentTime + 0.02);
  g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + 0.35);
  o.connect(g).connect(ctx.destination);
  o.start();
  o.stop(ctx.currentTime + 0.4);
}
function notify(title, body) {
  beep();
  if (document.hidden && "Notification" in window && Notification.permission === "granted") {
    new Notification(title, { body });
  }
}

// ---- 差分の表示(ターミナルと同じく ＋行は緑・−行は赤) ----
// 行ごとの最長共通部分で比べる。大きすぎるときは「全部消して全部足す」で済ませる
function diffOps(a, b) {
  const A = a ? a.split("\n") : [];
  const B = b ? b.split("\n") : [];
  const n = A.length;
  const m = B.length;
  if (n * m > 250_000) return [...A.map((t) => ["-", t]), ...B.map((t) => ["+", t])];
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  }
  const ops = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) ops.push([" ", A[i++], j++]);
    else if (dp[i + 1][j] >= dp[i][j + 1]) ops.push(["-", A[i++]]);
    else ops.push(["+", B[j++]]);
  }
  while (i < n) ops.push(["-", A[i++]]);
  while (j < m) ops.push(["+", B[j++]]);
  return ops;
}
// pairs: [{old, new}] / 変わった行の前後 ctx 行だけ出し、離れた変わらない行は「⋯ n行」にまとめる
function diffBlock(pairs, { ctx = 2, max = 200 } = {}) {
  let add = 0;
  let del = 0;
  const rows = [];
  pairs.forEach((p, pi) => {
    if (pi) rows.push(`<div class="df-sep">⋯</div>`);
    const ops = diffOps(p.old || "", p.new || "");
    const near = ops.map(() => false);
    ops.forEach((o, k) => {
      if (o[0] === " ") return;
      for (let d = -ctx; d <= ctx; d++) if (ops[k + d]) near[k + d] = true;
    });
    let skipped = 0;
    const flush = () => skipped && (rows.push(`<div class="df-sep">⋯ ${skipped}行</div>`), (skipped = 0));
    ops.forEach((o, k) => {
      if (o[0] === "+") add++;
      else if (o[0] === "-") del++;
      if (!near[k]) return skipped++;
      flush();
      const cls = o[0] === "+" ? "df-add" : o[0] === "-" ? "df-del" : "df-ctx";
      rows.push(`<div class="${cls}"><span class="df-m">${o[0]}</span>${esc(o[1]) || " "}</div>`);
    });
    flush();
  });
  const shown = rows.length > max ? [...rows.slice(0, max), `<div class="df-sep">… ほか${rows.length - max}行</div>`] : rows;
  return { html: `<div class="diff">${shown.join("")}</div>`, add, del };
}
const diffCount = (add, del) => `<span class="df-count"><span class="df-plus">+${add}</span> <span class="df-minus">−${del}</span></span>`;

// 許可の欄: ファイル編集なら差分、それ以外は今まで通り入力をそのまま
function permInputHtml(p) {
  const e = p.edit;
  if (!e) return renderInput(p.input);
  const d = e.write != null ? diffBlock([{ old: "", new: e.write }], { max: 80 }) : diffBlock(e.pairs || []);
  return `<div class="df-head"><span class="mono">${esc(e.file)}</span> ${diffCount(d.add, d.del)}${e.write != null ? ` <span class="sub">（新規作成・全体の書き換え）</span>` : ""}</div>${d.html}`;
}

function renderInput(input) {
  return Object.entries(input || {})
    .map(([k, v]) => `<div class="kv"><span class="k">${esc(k)}</span><pre>${esc(typeof v === "string" ? v : JSON.stringify(v, null, 2))}</pre></div>`)
    .join("");
}

const RESULT_LABEL = { allowed: "許可しました", allowedAlways: "このセッション中は許可しました", denied: "拒否しました", answered: "回答しました", cancelled: "取り消されました" };

$("newSession").addEventListener("click", () => {
  prepareNotify();
  openNewSessionPanel();
});
loadSettings();
loadCwds();

load();

// ---- 入力欄の「/」の候補(スラッシュコマンドとスキル) ----
// カードの返信欄と右パネルの指示欄で、行の先頭に「/」を打つと、その作業フォルダで使えるものを下に出す
// ↑↓ で選び、Tab か Enter で入れる(候補が出ている間の Enter は送信しない)。Esc で閉じる
const slash = { el: null, target: null, items: [], sel: 0, lists: new Map() }; // lists: cwd -> Promise<一覧>
function slashMenuEl() {
  if (!slash.el) {
    slash.el = document.createElement("div");
    slash.el.className = "slash-menu";
    slash.el.hidden = true;
    document.body.appendChild(slash.el);
    // クリックで選ぶ(mousedown で入力欄のフォーカスを外さない)
    slash.el.addEventListener("mousedown", (e) => {
      const it = e.target.closest("[data-i]");
      if (!it) return;
      e.preventDefault();
      slashInsert(Number(it.dataset.i));
    });
  }
  return slash.el;
}
function slashCwdOf(t) {
  if (t.classList.contains("sc-input")) return groupLive.get(t.dataset.key)?.cwd || "";
  if (t.id === "runText") return $("runCwd")?.value.trim() || "";
  return null;
}
function slashList(cwd) {
  const k = cwd || "";
  if (!slash.lists.has(k)) {
    const p = api(`/api/commands?cwd=${encodeURIComponent(cwd)}`)
      .then((d) => d.commands || [])
      .catch(() => {
        slash.lists.delete(k); // 取れなかったら次に打ったときに取り直す
        return [];
      });
    slash.lists.set(k, p);
    setTimeout(() => slash.lists.delete(k), 10 * 60_000);
  }
  return slash.lists.get(k);
}
function slashHide() {
  if (slash.el) slash.el.hidden = true;
  slash.target = null;
}
async function slashUpdate(t) {
  const cwd = slashCwdOf(t);
  const before = t.value.slice(0, t.selectionStart ?? t.value.length);
  const m = cwd === null ? null : before.match(/^\/(\S*)$/);
  if (!m) return slashHide();
  const q = m[1].toLowerCase();
  const all = await slashList(cwd);
  if (document.activeElement !== t) return; // 取りに行っている間に別の場所へ移った
  const starts = all.filter((c) => c.name.toLowerCase().startsWith(q));
  const inName = all.filter((c) => !starts.includes(c) && c.name.toLowerCase().includes(q));
  const inDesc = q ? all.filter((c) => !starts.includes(c) && !inName.includes(c) && c.desc.toLowerCase().includes(q)) : [];
  slash.items = [...starts, ...inName, ...inDesc].slice(0, 12);
  if (!slash.items.length) return slashHide();
  if (slash.target !== t) slash.sel = 0;
  slash.sel = Math.min(slash.sel, slash.items.length - 1);
  slash.target = t;
  slashRender();
}
function slashRender() {
  const el = slashMenuEl();
  el.innerHTML = slash.items
    .map(
      (c, i) => `<div class="slash-item${i === slash.sel ? " on" : ""}" data-i="${i}">
        <span class="slash-name">/${esc(c.name)}</span>${c.hint ? `<span class="slash-hint">${esc(c.hint)}</span>` : ""}
        <span class="slash-desc">${esc(c.desc)}</span></div>`,
    )
    .join("");
  // 入力欄のすぐ下に出す(下に入りきらなければ上に)
  const r = slash.target.getBoundingClientRect();
  el.hidden = false;
  el.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - el.offsetWidth - 8))}px`;
  el.style.width = `${Math.max(r.width, 420)}px`;
  const below = r.bottom + 4 + el.offsetHeight <= window.innerHeight;
  el.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - 4 - el.offsetHeight)}px`;
  el.querySelector(".slash-item.on")?.scrollIntoView({ block: "nearest" });
}
function slashInsert(i) {
  const t = slash.target;
  const c = slash.items[i];
  if (!t || !c) return;
  t.value = `/${c.name} ` + t.value.slice(t.selectionEnd ?? t.value.length).replace(/^\S*/, "").trimStart();
  const end = c.name.length + 2;
  t.setSelectionRange(end, end);
  slashHide();
  t.dispatchEvent(new Event("input", { bubbles: true })); // 書きかけとして覚えさせる
}
document.addEventListener("input", (e) => {
  const t = e.target;
  if (t.tagName === "TEXTAREA" && slashCwdOf(t) !== null) slashUpdate(t);
});
document.addEventListener("focusout", (e) => {
  if (e.target === slash.target) setTimeout(() => document.activeElement !== slash.target && slashHide(), 0);
});
// 候補が出ている間は、↑↓・Tab・Enter・Esc を候補の操作にする(送信や候補の取り込みより先に処理する)
document.addEventListener(
  "keydown",
  (e) => {
    if (!slash.target || e.target !== slash.target || slash.el?.hidden) return;
    if (e.isComposing || e.keyCode === 229) return;
    const n = slash.items.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") slash.sel = (slash.sel + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
    else if (e.key === "Tab" || (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && !e.altKey)) slashInsert(slash.sel);
    else if (e.key === "Escape") slashHide();
    else return;
    e.preventDefault();
    e.stopImmediatePropagation();
    if (slash.target) slashRender();
  },
  true,
);
window.addEventListener("resize", slashHide);
document.addEventListener("scroll", () => slash.target && slashRender(), true);

// ---- 変更履歴(全セッションのファイル編集・コマンド・MCP の書き込み系) ----
// Claude に任せたときに何があったかを、あとから追えるようにする
const changes = { data: null, open: new Set(), details: new Map(), timer: null };
const CH_KIND = { edit: "編集", cmd: "コマンド", mcp: "MCP" };
async function loadChanges() {
  const qs = new URLSearchParams({
    days: $("chDays").value,
    kind: $("chKind").value,
    q: $("chQ").value.trim(),
    setting: $("chSetting").checked ? "1" : "",
  });
  $("chSummary").textContent = "読込中…";
  try {
    changes.data = await api(`/api/changes?${qs}`);
  } catch {
    $("chSummary").textContent = "読込に失敗しました";
    return;
  }
  renderChanges();
}
function chHowClass(how) {
  if (/拒否/.test(how)) return "bad";
  if (/^あなたが許可/.test(how)) return "ok";
  return "";
}
function renderChanges() {
  const d = changes.data;
  if (!d) return;
  const setCount = d.items.filter((x) => x.setting).length;
  $("chSummary").textContent = `${d.total} 件${d.total > d.items.length ? `（新しい ${d.items.length} 件を表示）` : ""}・⚠ 設定にかかわるもの ${setCount} 件・ファイル ${d.files.length} 個`;
  if ($("chView").value === "files") {
    $("chBody").innerHTML = d.files.length
      ? `<table class="ch-table"><thead><tr><th>ファイル</th><th>回数</th><th>最後</th><th>セッション</th></tr></thead><tbody>${d.files
          .map(
            (f) => `<tr class="${f.setting ? "ch-set" : ""}"><td class="mono">${f.setting ? `<span class="ch-flag" title="${esc(f.setting)}">⚠</span> ` : ""}${esc(f.file)}</td>
              <td>${f.count}</td><td class="sub">${fmtTime(f.last)}</td><td class="sub">${esc(f.sessions.join("、"))}</td></tr>`,
          )
          .join("")}</tbody></table>`
      : `<p class="empty">この条件の変更はありません</p>`;
    return;
  }
  $("chBody").innerHTML = d.items.length
    ? `<table class="ch-table"><thead><tr><th>時刻</th><th>セッション</th><th>種類</th><th>対象</th><th>許可のされ方</th></tr></thead><tbody>${d.items
        .map((it, i) => {
          const open = changes.open.has(it.id);
          return `<tr class="ch-row${it.setting ? " ch-set" : ""}${open ? " on" : ""}" data-ch="${i}">
            <td class="sub nowrap">${fmtTime(it.ts)}</td>
            <td><button class="link" data-key="${esc(it.key)}" title="履歴でこのセッションを開く">${esc(it.title)}</button></td>
            <td class="nowrap">${CH_KIND[it.kind] || it.kind}<div class="sub">${esc(it.tool.replace(/^mcp__/, ""))}</div></td>
            <td class="mono ch-target" title="${esc(it.target)}">${it.setting ? `<span class="ch-flag">⚠ ${esc(it.setting)}</span><br>` : ""}${esc(it.target)}</td>
            <td class="ch-how ${chHowClass(it.how)}">${esc(it.how)}</td>
          </tr>${open ? `<tr class="ch-detail"><td colspan="5">${chDetailHtml(it)}</td></tr>` : ""}`;
        })
        .join("")}</tbody></table>`
    : `<p class="empty">この条件の変更はありません</p>`;
}
function chDetailHtml(it) {
  const d = changes.details.get(it.id);
  if (!d) return `<span class="sub">読込中…</span>`;
  if (d.error) return `<span class="sub">${esc(d.error)}</span>`;
  if (d.gone) return `<span class="sub">会話の記録が消えているため、中身は見られません（いつ・何に変更したかだけ残っています）</span>`;
  if (d.pairs) {
    const x = diffBlock(d.pairs, { max: 300 });
    return `<div class="df-head">${diffCount(x.add, x.del)}</div>${x.html}`;
  }
  if (d.write != null) {
    const x = diffBlock([{ old: "", new: d.write }], { max: 300 });
    return `<div class="df-head">${diffCount(x.add, x.del)} <span class="sub">（新規作成・全体の書き換え）</span></div>${x.html}`;
  }
  return `<pre class="ch-pre">${esc(d.text || "")}</pre>`;
}
$("chBody").addEventListener("click", async (e) => {
  const sess = e.target.closest("[data-key]");
  if (sess) {
    showTab("history");
    openSession(sess.dataset.key);
    return;
  }
  const row = e.target.closest("[data-ch]");
  if (!row || !changes.data) return;
  const it = changes.data.items[Number(row.dataset.ch)];
  if (changes.open.has(it.id)) changes.open.delete(it.id);
  else changes.open.add(it.id);
  renderChanges();
  if (changes.open.has(it.id) && !changes.details.has(it.id)) {
    try {
      changes.details.set(it.id, await api(`/api/change?key=${encodeURIComponent(it.key)}&id=${encodeURIComponent(it.id)}`));
    } catch (err) {
      changes.details.set(it.id, { error: `読み込めませんでした: ${err.message}` });
    }
    renderChanges();
  }
});
for (const id of ["chDays", "chKind", "chSetting"]) $(id).addEventListener("change", loadChanges);
$("chView").addEventListener("change", renderChanges);
$("chReload").addEventListener("click", loadChanges);
$("chQ").addEventListener("input", () => {
  clearTimeout(changes.timer);
  changes.timer = setTimeout(loadChanges, 300);
});
