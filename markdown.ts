// Markdown -> Telegram HTML (the subset Telegram's parse_mode "HTML" accepts).
import { marked, type Token } from "marked";

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const attr = (s: string) => esc(s).replace(/"/g, "&quot;");
// marked keeps entities like &amp; in some token text; decode before we escape ourselves.
const unent = (s: string) =>
  s.replace(/&(amp|lt|gt|quot|#39);/g, (_, e) => ({ amp: "&", lt: "<", gt: ">", quot: '"', "#39": "'" })[e as string]!);

function inline(tokens: Token[] = []): string {
  return tokens.map((t: any): string => {
    switch (t.type) {
      case "strong": return `<b>${inline(t.tokens)}</b>`;
      case "em": return `<i>${inline(t.tokens)}</i>`;
      case "del": return `<s>${inline(t.tokens)}</s>`;
      case "codespan": return `<code>${esc(unent(t.text))}</code>`;
      case "link": return `<a href="${attr(t.href)}">${inline(t.tokens)}</a>`;
      case "image": return `<a href="${attr(t.href)}">${esc(t.text || t.href)}</a>`;
      case "br": return "\n";
      case "escape": return esc(unent(t.text));
      case "text": return t.tokens ? inline(t.tokens) : esc(unent(t.text));
      default: return esc(t.raw ?? "");
    }
  }).join("");
}

function table(t: any): string {
  const rows: string[][] = [t.header.map((c: any) => c.text), ...t.rows.map((r: any) => r.map((c: any) => c.text))];
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => (r[i] ?? "").length)));
  const line = (r: string[]) => r.map((c, i) => (c ?? "").padEnd(w[i])).join(" | ").trimEnd();
  return `<pre>${esc([line(rows[0]), w.map((n) => "-".repeat(n)).join("-+-"), ...rows.slice(1).map(line)].join("\n"))}</pre>`;
}

function block(tokens: Token[] = [], depth = 0): string {
  const out: string[] = [];
  for (const t of tokens as any[]) {
    switch (t.type) {
      case "space": break;
      case "paragraph": out.push(inline(t.tokens)); break;
      case "text": out.push(t.tokens ? inline(t.tokens) : esc(unent(t.text))); break;
      case "heading": out.push(`<b>${inline(t.tokens)}</b>`); break;
      case "code": {
        const lang = t.lang ? ` class="language-${attr(t.lang.split(/\s/)[0])}"` : "";
        out.push(`<pre><code${lang}>${esc(t.text)}</code></pre>`);
        break;
      }
      case "blockquote": out.push(`<blockquote>${block(t.tokens, depth)}</blockquote>`); break;
      case "hr": out.push("———"); break;
      case "table": out.push(table(t)); break;
      case "list": {
        const pad = "    ".repeat(depth);
        const start = typeof t.start === "number" ? t.start : 1;
        out.push(t.items.map((it: any, i: number) => {
          const mark = it.task ? (it.checked ? "☑" : "☐") : t.ordered ? `${start + i}.` : "•";
          const body = block(it.tokens.filter((x: any) => x.type !== "checkbox"), depth + 1).replace(/\n\n/g, "\n");
          return `${pad}${mark} ${body}`;
        }).join("\n"));
        break;
      }
      default: out.push(esc(t.raw ?? ""));
    }
  }
  return out.join(depth ? "\n" : "\n\n");
}

export const toTelegramHtml = (md: string) => block(marked.lexer(md)).trim();

// Split markdown at top-level block boundaries so each chunk renders on its own.
export function chunkMarkdown(md: string, max = 3000): string[] {
  const chunks: string[] = [];
  let cur = "";
  for (const t of marked.lexer(md)) {
    if (cur && cur.length + t.raw.length > max) { chunks.push(cur); cur = ""; }
    cur += t.raw;
  }
  if (cur.trim()) chunks.push(cur);
  return chunks;
}
