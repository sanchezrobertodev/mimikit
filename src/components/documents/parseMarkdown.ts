import { marked, type Token } from "marked";

/** Parse in the disposable worker. Never use the library's HTML renderer. */
export function parseMarkdown(text: string): Token[] {
  if (text.length > 262144) throw Error("limit");
  const tokens = marked.lexer(text, { gfm: true });
  let count = 0;
  marked.walkTokens(tokens, (t) => {
    if (++count > 8000 || (t.type === "table" && (t.rows.length + 1) * t.header.length > 5000)) throw Error("limit");
  });
  return tokens;
}
