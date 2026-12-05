// Telegram Bot API helpers and the in-process `telegram` MCP server the assistant uses to
// react, send photos/files and send inline buttons.
import { createSdkMcpServer, tool } from "@anthropic-ai/claude-agent-sdk";
import { openAsBlob, statSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

const TOKEN = process.env.TELEGRAM_BOT_TOKEN!;
const OWNER = Number(process.env.TELEGRAM_USER_ID);
const HOME = process.env.HOME!;
export const CWD = join(HOME, "assistant");

// Raw call: returns the parsed JSON ({ ok, result, description }).
// Never throws: network errors and non-JSON replies come back as { ok: false, description }.
export const tgCall = async (method: string, body: object | FormData, timeoutMs = 120_000): Promise<any> => {
  const form = body instanceof FormData;
  try {
    const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, {
      method: "POST",
      ...(form ? {} : { headers: { "content-type": "application/json" } }),
      body: form ? body : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await r.text();
    try { return JSON.parse(text); } catch { return { ok: false, description: `HTTP ${r.status}: ${text.slice(0, 200)}` }; }
  } catch (e: any) {
    return { ok: false, description: String(e?.message ?? e) };
  }
};
// Convenience call: logs errors, returns result (undefined on failure). Never throws.
export const tg = async (method: string, body: object | FormData, timeoutMs?: number) => {
  const j = await tgCall(method, body, timeoutMs);
  if (!j.ok) console.error(method, j.description);
  return j.result;
};

// Download a Telegram file (getFile + file endpoint). Bot API limit: 20 MB.
export const downloadFile = async (fileId: string): Promise<Buffer> => {
  const j = await tgCall("getFile", { file_id: fileId });
  if (!j.ok) throw new Error(`getFile: ${j.description}`);
  const r = await fetch(`https://api.telegram.org/file/bot${TOKEN}/${j.result.file_path}`, { signal: AbortSignal.timeout(120_000) });
  if (!r.ok) throw new Error(`file download: HTTP ${r.status}`);
  return Buffer.from(await r.arrayBuffer());
};

// State shared with the long-poll loop in bot.ts.
export const state = { lastMsgId: 0 };
// callback_data -> button label, so presses can be reported by label.
export const buttonLabels = new Map<string, string>();

// Emojis Telegram accepts as bot reactions (ReactionTypeEmoji), stored without U+FE0F.
const REACTIONS = new Set([
  "👍", "👎", "❤", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱", "🤬", "😢", "🎉", "🤩", "🤮", "💩", "🙏", "👌",
  "🕊", "🤡", "🥱", "🥴", "😍", "🐳", "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡", "🍌", "🏆", "💔", "🤨", "😐", "🍓",
  "🍾", "💋", "🖕", "😈", "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈", "😇", "😨", "🤝", "✍", "🤗", "🫡",
  "🎅", "🎄", "☃", "💅", "🤪", "🗿", "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂", "🤷", "🤷‍♀", "😡",
]);

const ok = (text: string) => ({ content: [{ type: "text" as const, text }] });
const fail = (text: string) => ({ content: [{ type: "text" as const, text }], isError: true });

const localPath = (p: string) => {
  const e = p.startsWith("~/") ? join(HOME, p.slice(2)) : p;
  return isAbsolute(e) ? e : resolve(CWD, e);
};

const upload = async (method: "sendPhoto" | "sendDocument", field: string, path: string, caption?: string) => {
  const file = localPath(path);
  const max = method === "sendPhoto" ? 10 : 50; // Bot API upload limits, MB
  try {
    const st = statSync(file);
    if (!st.isFile()) return fail(`Not a file: ${file}`);
    if (st.size > max * 1024 * 1024) return fail(`${file} is over Telegram's ${max} MB limit for ${method}.`);
  } catch { return fail(`File not found: ${file}`); }
  const form = new FormData();
  form.set("chat_id", String(OWNER));
  if (caption) form.set("caption", caption);
  form.set(field, await openAsBlob(file), basename(file));
  const j = await tgCall(method, form);
  return j.ok ? ok(`Sent (message_id ${j.result.message_id}).`) : fail(`${method} failed: ${j.description}`);
};

const utf8Len = (s: string) => Buffer.byteLength(s, "utf8");
let tokenSeq = 0;

export const telegramServer = createSdkMcpServer({
  name: "telegram",
  version: "1.0.0",
  alwaysLoad: true,
  tools: [
    tool(
      "react",
      "Set an emoji reaction on a Telegram message from Ingo. Pass message_id (from the `[msg N]` prefix); without it the latest received message is used, which may be newer than the one you are answering. Only Telegram's reaction emojis work, e.g. 👀 👍 👌 ❤ 🔥 🎉 🤔 🙏 💯 ✍ 🫡 🤝 😁.",
      { emoji: z.string().describe("A single reaction emoji"), message_id: z.number().int().optional().describe("Defaults to the latest incoming message") },
      async ({ emoji, message_id }) => {
        const e = emoji.trim().replace(/[\uFE0E\uFE0F]/g, "");
        if (!REACTIONS.has(e)) return fail(`Telegram does not allow "${emoji}" as a reaction. Allowed: ${[...REACTIONS].join(" ")}`);
        const id = message_id ?? state.lastMsgId;
        if (!id) return fail("No incoming message to react to yet; pass message_id.");
        const j = await tgCall("setMessageReaction", { chat_id: OWNER, message_id: id, reaction: [{ type: "emoji", emoji: e }] });
        return j.ok ? ok(`Reacted ${e} to msg ${id}.`) : fail(`setMessageReaction failed: ${j.description}`);
      },
    ),
    tool(
      "send_photo",
      "Send a local image file to Ingo as a Telegram photo (max 10 MB). Relative paths resolve against ~/assistant.",
      { path: z.string(), caption: z.string().max(1024).optional() },
      async ({ path, caption }) => upload("sendPhoto", "photo", path, caption).catch((e) => fail(`sendPhoto failed: ${e?.message ?? e}`)),
    ),
    tool(
      "send_file",
      "Send a local file to Ingo as a Telegram document (max 50 MB). Relative paths resolve against ~/assistant.",
      { path: z.string(), caption: z.string().max(1024).optional() },
      async ({ path, caption }) => upload("sendDocument", "document", path, caption).catch((e) => fail(`sendDocument failed: ${e?.message ?? e}`)),
    ),
    tool(
      "send_buttons",
      "Send a message with inline buttons. `buttons` is rows of buttons; each has a label `text` and either `url` (opens a link) or `data` (a press comes back as a user message `[button \"<label>\" pressed on msg <id>]`; data defaults to the label).",
      {
        text: z.string().min(1).max(4096),
        buttons: z.array(z.array(z.object({
          text: z.string().min(1),
          data: z.string().min(1).optional(),
          url: z.string().optional(),
        })).min(1)).min(1),
      },
      async ({ text, buttons }) => {
        const pending: [string, string][] = [];
        const replaced: string[] = [];
        const inline_keyboard = buttons.map((row) => row.map((b) => {
          if (b.url) return { text: b.text, url: b.url };
          let data = b.data ?? b.text;
          if (utf8Len(data) > 64) { // callback_data max 64 bytes: substitute a short token
            if (b.data) replaced.push(b.text);
            data = `b${Date.now().toString(36)}${(tokenSeq++).toString(36)}`;
          }
          pending.push([data, b.text]);
          return { text: b.text, callback_data: data };
        }));
        const j = await tgCall("sendMessage", { chat_id: OWNER, text, reply_markup: { inline_keyboard } });
        if (!j.ok) return fail(`sendMessage failed: ${j.description}`);
        for (const [d, label] of pending) buttonLabels.set(d, label);
        const note = replaced.length ? ` data over 64 bytes was replaced by a token for: ${replaced.join(", ")}; presses report the label.` : "";
        return ok(`Sent buttons (message_id ${j.result.message_id}).${note}`);
      },
    ),
  ],
});
