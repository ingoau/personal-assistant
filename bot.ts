// Telegram <-> one persistent Claude Code session.
import { query, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { chunkMarkdown, toTelegramHtml } from "./markdown.ts";
import { buttonLabels, CWD, downloadFile, state, telegramServer, tg } from "./telegram.ts";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const OWNER = Number(process.env.TELEGRAM_USER_ID);
const STATE = join(process.env.HOME!, ".local/state/personal-assistant/session-id");
const INBOX_DIR = join(CWD, "inbox");
if (!TOKEN || !OWNER) throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_USER_ID are required");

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
      mcpServers: { telegram: telegramServer },
      allowedTools: ["mcp__telegram"],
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
      // NO_REPLY lets the assistant end a turn (e.g. after a reaction) without sending text.
      if (text && text !== "NO_REPLY") await send(text);
    } else if (m.type === "result") {
      if (m.subtype !== "success") await send(`⚠️ ${m.subtype}`);
      armIdleCompact(); // turn finished: start the idle clock
    }
  }
  console.error("session ended");
  process.exit(1); // systemd restarts us and we resume
})().catch((e) => { console.error(e); process.exit(1); });

// Identify an image by its bytes (Telegram's mime_type comes from the sender) and read its size.
type ImageInfo = { type: string; w: number; h: number };
const sniffImage = (b: Buffer): ImageInfo | null => {
  try {
    if (b.length > 24 && b.readUInt32BE(0) === 0x89504e47) return { type: "image/png", w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
    if (b.length > 10 && b.toString("latin1", 0, 4) === "GIF8") return { type: "image/gif", w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
    if (b.length > 30 && b.toString("latin1", 0, 4) === "RIFF" && b.toString("latin1", 8, 12) === "WEBP") {
      const chunk = b.toString("latin1", 12, 16);
      if (chunk === "VP8 ") return { type: "image/webp", w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") return { type: "image/webp", w: 1 + (((b[22] & 0x3f) << 8) | b[21]), h: 1 + (((b[24] & 0xf) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)) };
      if (chunk === "VP8X") return { type: "image/webp", w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
      return null;
    }
    if (b[0] === 0xff && b[1] === 0xd8) { // JPEG: walk segments to the first SOFn
      let i = 2;
      while (i + 9 < b.length) {
        if (b[i] !== 0xff) return null;
        const m = b[i + 1];
        if (m === 0xff) { i++; continue; }
        if (m === 0x01 || (m >= 0xd0 && m <= 0xd9)) { i += 2; continue; }
        if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { type: "image/jpeg", w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
        i += 2 + b.readUInt16BE(i + 2);
      }
    }
  } catch {}
  return null;
};

// Build the user message for one incoming Telegram message. Every message is prefixed
// with its id ("[msg 1234] ...") so the assistant can target it (e.g. with a reaction).
// Images go inline only if the API is sure to accept them: an image it rejects would stay
// in the transcript and break every later turn. Anything else is saved to the inbox.
const MAX_IMAGE_B64 = 5 * 1024 * 1024; // API limit, counted on the base64 text
const MAX_IMAGE_DIM = 2000; // API limit once a request holds more than 20 images
const CONTENT_KINDS = ["sticker", "voice", "audio", "video", "video_note", "animation", "location", "venue", "contact", "poll", "dice", "story", "game", "invoice"];
type Content = SDKUserMessage["message"]["content"];
const toContent = async (msg: any): Promise<Content> => {
  const prefix = `[msg ${msg.message_id}]`;
  const cap = msg.caption ? ` ${msg.caption}` : "";
  const save = (buf: Buffer, name: string) => {
    mkdirSync(INBOX_DIR, { recursive: true });
    const clean = basename(name).replace(/[^\w.\-]+/g, "_").slice(-150) || "file";
    const path = join(INBOX_DIR, `${msg.message_id}-${clean}`);
    writeFileSync(path, buf);
    return path;
  };
  const imageOrFile = async (fileId: string, name: string, what: string): Promise<Content> => {
    const buf = await downloadFile(fileId);
    const img = sniffImage(buf);
    if (img && img.w > 0 && img.h > 0 && Math.max(img.w, img.h) <= MAX_IMAGE_DIM && Math.ceil(buf.length / 3) * 4 <= MAX_IMAGE_B64) {
      return [
        { type: "text", text: `${prefix} [${what}]${cap}` },
        { type: "image", source: { type: "base64", media_type: img.type as any, data: buf.toString("base64") } },
      ];
    }
    const why = img ? "too large to attach inline" : "not a JPEG/PNG/GIF/WebP image";
    return `${prefix} [${what}, ${why}; saved to ${save(buf, name)}]${cap}`;
  };
  try {
    if (msg.photo?.length) {
      // Sizes are sorted ascending; take the largest within the dimension limit.
      const fits = msg.photo.filter((p: any) => Math.max(p.width, p.height) <= MAX_IMAGE_DIM);
      const p = fits.length ? fits[fits.length - 1] : msg.photo[msg.photo.length - 1];
      return await imageOrFile(p.file_id, "photo.jpg", "photo");
    }
    if (msg.document) {
      const d = msg.document;
      const name = d.file_name || `file-${d.file_unique_id}`;
      if (String(d.mime_type).startsWith("image/")) return await imageOrFile(d.file_id, name, `image file ${name}`);
      return `${prefix} [file ${name} (${d.mime_type || "unknown type"}) saved to ${save(await downloadFile(d.file_id), name)}]${cap}`;
    }
  } catch (e: any) {
    console.error(e);
    return `${prefix} [attachment could not be downloaded: ${e?.message ?? e}]${cap}`;
  }
  if (msg.text) return `${prefix} ${msg.text}`;
  const kind = CONTENT_KINDS.find((k) => k in msg) ?? "unknown";
  return `${prefix} [unsupported message type: ${kind}]${cap}`;
};

const push = (content: Content) => {
  clearTimeout(idleTimer);
  inbox.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null });
  wake?.();
  tg("sendChatAction", { chat_id: OWNER, action: "typing" });
};

// Telegram long polling.
let offset = 0;
while (true) {
  try {
    const updates = await tg("getUpdates", { offset, timeout: 50, allowed_updates: ["message", "callback_query"] }, 70_000) ?? [];
    for (const u of updates) {
      offset = u.update_id + 1;
      if (u.callback_query) {
        const q = u.callback_query;
        tg("answerCallbackQuery", { callback_query_id: q.id });
        if (q.from?.id !== OWNER || q.data == null) continue;
        const fromMarkup = q.message?.reply_markup?.inline_keyboard?.flat().find((b: any) => b.callback_data === q.data)?.text;
        const label = buttonLabels.get(q.data) ?? fromMarkup ?? q.data;
        push(`[button ${JSON.stringify(label)} pressed on msg ${q.message?.message_id ?? "?"}]`);
        continue;
      }
      const msg = u.message;
      if (msg?.from?.id !== OWNER) continue;
      state.lastMsgId = msg.message_id;
      push(await toContent(msg));
    }
  } catch (e) {
    console.error(e);
    await new Promise((r) => setTimeout(r, 5000));
  }
}
