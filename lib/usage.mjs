// 使用枠(5時間枠・週枠)の現在値
// 指示を送らずにSDKセッションを開き、/usage と同じデータだけ取得して閉じる(モデルは呼ばない)
// 注意: SDKの実験的API。SDK更新で使えなくなったら available:false を返すだけにする
import { query } from "@anthropic-ai/claude-agent-sdk";
import os from "node:os";

const CACHE_MS = 60_000;
const TIMEOUT_MS = 20_000;
let cache = null; // { at, data }
let inflight = null;

const never = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) };

function pick(w) {
  return w && typeof w.utilization === "number" ? { percent: w.utilization, resetsAt: Date.parse(w.resets_at) || null } : null;
}

async function fetchUsage() {
  const q = query({
    prompt: never,
    options: { cwd: os.homedir(), settingSources: [], permissionMode: "dontAsk", persistSession: false },
  });
  let timer;
  try {
    const fn = q.usage_EXPERIMENTAL_MAY_CHANGE_DO_NOT_RELY_ON_THIS_API_YET;
    if (typeof fn !== "function") return { available: false, reason: "このSDKでは取得できません" };
    const u = await Promise.race([
      fn.call(q, { skipBehaviors: true }),
      new Promise((_, rej) => (timer = setTimeout(() => rej(new Error("timeout")), TIMEOUT_MS))),
    ]);
    if (!u?.rate_limits_available || !u.rate_limits) return { available: false, reason: "使用枠の情報がありません" };
    return {
      available: true,
      fiveHour: pick(u.rate_limits.five_hour),
      sevenDay: pick(u.rate_limits.seven_day),
    };
  } catch (e) {
    return { available: false, reason: `取得できません (${e.message})` };
  } finally {
    clearTimeout(timer);
    try {
      q.close();
    } catch {}
  }
}

export async function getUsage({ force = false } = {}) {
  if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.data;
  if (!inflight) {
    inflight = fetchUsage()
      .then((data) => {
        data.fetchedAt = Date.now();
        cache = { at: Date.now(), data };
        return data;
      })
      .finally(() => (inflight = null));
  }
  return inflight;
}
