// SDK動作確認: ツールなし・1ターンだけで短い返答をもらい、認証の出どころを表示する
import { query } from "@anthropic-ai/claude-agent-sdk";

console.log("ANTHROPIC_API_KEY set:", Boolean(process.env.ANTHROPIC_API_KEY));

const q = query({
  prompt: "「OK」とだけ返してください。",
  options: {
    cwd: process.cwd(),
    settingSources: [],
    permissionMode: "dontAsk",
    maxTurns: 1,
  },
});

for await (const msg of q) {
  if (msg.type === "system" && msg.subtype === "init") {
    const { tools, mcp_servers, slash_commands, skills, agents, plugins, ...rest } = msg;
    console.log("[init]", JSON.stringify(rest, null, 2));
  } else if (msg.type === "result") {
    console.log("[result]", msg.subtype, "|", msg.result, "| cost_usd:", msg.total_cost_usd);
  }
}
