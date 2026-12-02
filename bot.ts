// Telegram <-> one persistent Claude Code session.
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { chunkMarkdown, toTelegramHtml } from "./markdown.ts";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const OWNER = Number(process.env.TELEGRAM_USER_ID);
const STATE = join(process.env.HOME!, ".local/state/personal-assistant/session-id");
const CWD = join(process.env.HOME!, "assistant");
if (!TOKEN || !OWNER) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_USER_ID are required");

const tg = async (method: string, body: object) => {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  const j: any = await r.json();
  if (!j.ok) console.error(method, j.description);
  return j.result;
};
const sendPlain = async (text: string) => {
  for (let i = 0; i < text.length; i += 4000) await tg("sendMessage", { chat_id: OWNER, text: text.slice(i, i + 4000) });
};
// Render markdown as Telegram HTML; fall back to plain text if Telegram rejects it.
const send = async (text: string) => {
  for (const chunk of chunkMarkdown(text)) {
    let html = "";
    try { html = toTelegramHtml(chunk); } catch (e) { console.error(e); }
    const ok = html && html.length <= 4096 &&
      (await tg("sendMessage", { chat_id: OWNER, text: html, parse_mode: "HTML" }));
    if (!ok) await sendPlain(chunk.trim());
  }
};

// Incoming Telegram messages are pushed into one long-lived streaming-input session.
// Messages sent while a turn is running are queued/steered by Claude Code itself.
const inbox: SDKUserMessage[] = [];
let wake: (() => void) | null = null;
async function* input(): AsyncGenerator<SDKUserMessage> {
  while (true) {
    while (inbox.length) yield inbox.shift()!;
    await new Promise<void>((r) => (wake = r));
  }
}

// Compact after a long idle gap while the 1h prompt cache is still warm, if the context is big.
const IDLE_COMPACT_MS = Number(process.env.IDLE_COMPACT_MINUTES || 55) * 60_000;
const COMPACT_MIN_TOKENS = Number(process.env.COMPACT_MIN_TOKENS || 100_000);
let contextTokens = 0;
let idleTimer: NodeJS.Timeout | undefined;
const armIdleCompact = () => {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (contextTokens < COMPACT_MIN_TOKENS) return;
    console.log(`idle compact at ${contextTokens} tokens`);
    contextTokens = 0;
    inbox.push({ type: "user", message: { role: "user", content: "/compact" }, parent_tool_use_id: null });
    wake?.();
  }, IDLE_COMPACT_MS);
};

let resume: string | undefined;
try { resume = readFileSync(STATE, "utf8").trim() || undefined; } catch {}
console.log(resume ? `resuming session ${resume}` : "starting new session");

(async () => {
  for await (const m of query({
    prompt: input(),
    options: {
      cwd: CWD,
      resume,
      model: "claude-opus-5-5",
      effort: "high",
      permissionMode: "auto",
      systemPrompt: { type: "preset", preset: "claude_code" },
      pathToClaudeCodeExecutable: process.env.CLAUDE_PATH || join(process.env.HOME!, ".local/bin/claude"),
      env: { ...process.env, ENABLE_PROMPT_CACHING_1H: "1" },
      stderr: (d) => process.stderr.write(d),
    },
  })) {
    if (m.type === "system" && m.subtype === "init") {
      mkdirSync(dirname(STATE), { recursive: true });
      writeFileSync(STATE, m.session_id);
      console.log(`session ${m.session_id}`);
    } else if (m.type === "assistant" && !m.parent_tool_use_id) {
      const u: any = m.message.usage;
      if (u) contextTokens = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0) + (u.output_tokens || 0);
      const text = m.message.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n").trim();
      if (text) await send(text);
    } else if (m.type === "result") {
      if (m.subtype !== "success") await send(`⚠️ ${m.subtype}`);
      armIdleCompact(); // turn finished: start the idle clock
    }
  }
  console.error("session ended");
  process.exit(1); // systemd restarts us and we resume
})().catch((e) => { console.error(e); process.exit(1); });

// Telegram long polling.
let offset = 0;
while (true) {
  try {
    const updates = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message"] }) ?? [];
    for (const u of updates) {
      offset = u.update_id + 1;
      const msg = u.message;
      if (msg?.from?.id !== OWNER || !msg.text) continue;
      clearTimeout(idleTimer);
      inbox.push({ type: "user", message: { role: "user", content: msg.text }, parent_tool_use_id: null });
      wake?.();
      tg("sendChatAction", { chat_id: OWNER, action: "typing" });
    }
  } catch (e) {
    console.error(e);
    await new Promise((r) => setTimeout(r, 5000));
  }
}
