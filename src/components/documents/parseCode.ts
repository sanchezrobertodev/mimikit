import { isHtml } from "./paths.ts";

type Style = "keyword" | "number" | "string" | "comment" | "name";
export type CodeLine = { raw: string; spans: [number, number, Style][]; end?: number };

const keywords = new Set((
  "class namespace interface public private protected sealed override readonly static internal const let var " +
  "abstract virtual get set new this base async await yield break continue switch case default delete extends " +
  "enum export import from as if else elif in of for while do try catch finally with using throw return " +
  "def lambda pass raise except assert and or not self is global nonlocal function func local then end " +
  "fn mut pub impl struct use match void int float double string bool char vec2 vec3 vec4 uniform varying " +
  "attribute layout out sampler2D texture true false null undefined True False None"
).split(" "));

function quoteEnd(line: string, start: number, quote: string) {
  for (let i = start; i < line.length; i++) {
    if (line[i] === "\\") i++;
    else if (line[i] === quote) return i;
  }
  return -1;
}

// Keep tag and quote state between lines. Script and style bodies stay plain text.
function htmlHighlighter() {
  const tag = /<!--|<!doctype\b|<\/?[a-z][\w:.-]*/gi;
  const attribute = /[^\s"'=<>/]+/y;
  const unquoted = /[^\s>]+/y;
  let inTag = false;
  let value = false;
  let until = "";
  let rawEnd = "";
  return (raw: string, add: (start: number, end: number, style: Style) => void) => {
    function delimited(start: number, skip: number) {
      const end = raw.indexOf(until, start + skip);
      const stop = end < 0 ? raw.length : end + until.length;
      add(start, stop, until === "-->" ? "comment" : "string");
      if (end >= 0) until = "";
      return stop;
    }
    for (let i = 0; i < raw.length;) {
      if (until) i = delimited(i, 0);
      else if (!inTag) {
        tag.lastIndex = i;
        const match = tag.exec(raw);
        if (!match) break;
        i = tag.lastIndex;
        const name = match[0].toLowerCase();
        if (rawEnd && name !== rawEnd) continue;
        if (name === "<!--") {
          until = "-->";
          i = delimited(match.index, 4);
        } else {
          rawEnd = /^<(script|style|textarea|title)$/.test(name) ? "</" + name.slice(1) : "";
          inTag = true;
          add(match.index, i, "keyword");
        }
      } else if (/\s/.test(raw[i])) i++;
      else if (raw[i] === ">") {
        inTag = value = false;
        i++;
      } else if (raw[i] === "=") {
        value = true;
        i++;
      } else if (raw[i] === '"' || raw[i] === "'") {
        until = raw[i];
        value = false;
        i = delimited(i, 1);
      } else {
        const token = value ? unquoted : attribute;
        token.lastIndex = i;
        if (!token.test(raw)) { i++; continue; }
        add(i, token.lastIndex, value ? "string" : "name");
        i = token.lastIndex;
        value = false;
      }
    }
  };
}

// Tolerant lexical styling. Never compile, evaluate or guess a source file's runtime.
export function parseCode(text: string, ext: string): CodeLine[] {
  if (text.length > 524288) throw Error("limit");
  const rows = text.split(/\r\n?|\n/);
  if (rows.length > 20000) throw Error("limit");
  const python = /^(pyw?|gd)$/.test(ext);
  const lua = ext === "lua";
  const templates = /^(?:[mc]?js|jsx|tsx?)$/.test(ext);
  const lines: CodeLine[] = [];
  const html = isHtml(ext) ? htmlHighlighter() : null;
  const stack: number[] = [];
  const indentation: { index: number; spaces: number }[] = [];
  let spans = 0;
  let block = "";
  const token = /\/\*|\/\/|--|#|['"\x60]|[a-zA-Z_$]\w*|\d+(?:\.\d+)?|[{}]/g;
  for (const [index, raw] of rows.entries()) {
    if (raw.length > 8192) throw Error("limit");
    const row: CodeLine = { raw, spans: [] };
    lines.push(row);
    const indent = raw.search(/\S/);
    if (python && !block && indent >= 0 && raw[indent] !== "#") {
      while (indentation.length && indent <= indentation.at(-1)!.spaces) {
        const top = indentation.pop()!.index;
        if (top < index - 1) lines[top].end = index - 1;
      }
    }
    const add = (start: number, end: number, style: Style) => {
      if (++spans > 60000) throw Error("limit");
      row.spans.push([start, end, style]);
    };
    if (html) {
      html(raw, add);
      continue;
    }
    token.lastIndex = 0;
    let code = raw;
    while (token.lastIndex < raw.length) {
      if (block) {
        const end = block === "\x60" ? quoteEnd(raw, token.lastIndex, block) : raw.indexOf(block, token.lastIndex);
        const stop = end < 0 ? raw.length : end + block.length;
        add(token.lastIndex, stop, block === "*/" ? "comment" : "string");
        if (end >= 0) block = "";
        token.lastIndex = stop;
        continue;
      }
      const match = token.exec(raw);
      if (!match) break;
      const start = match.index;
      const word = match[0];
      if ((python && word === "#") || (lua && word === "--") || (!python && !lua && word === "//")) {
        code = raw.slice(0, start);
        add(start, raw.length, "comment");
        break;
      }
      if ((!python && !lua && word === "/*") || (python && /^['"]$/.test(word) && raw.startsWith(word.repeat(3), start))) {
        const close = word === "/*" ? "*/" : word.repeat(3);
        const end = raw.indexOf(close, start + close.length);
        token.lastIndex = end < 0 ? raw.length : end + close.length;
        if (end < 0) block = close;
        add(start, token.lastIndex, word === "/*" ? "comment" : "string");
      } else if (/^['"\x60]$/.test(word)) {
        const end = quoteEnd(raw, token.lastIndex, word);
        token.lastIndex = end < 0 ? raw.length : end + 1;
        if (end < 0 && templates && word === "\x60") block = word;
        add(start, token.lastIndex, "string");
      } else if (word === "{" && !python) stack.push(index);
      else if (word === "}" && !python) {
        const top = stack.pop();
        if (top !== undefined && top < index) lines[top].end = index;
      } else if (keywords.has(word)) add(start, token.lastIndex, "keyword");
      else if (/^\d/.test(word)) add(start, token.lastIndex, "number");
      else if (raw[token.lastIndex] === "(") add(start, token.lastIndex, "name");
    }
    if (python && !block && code.trimEnd().endsWith(":")) indentation.push({ index, spaces: indent });
  }
  for (const { index } of indentation) if (index < rows.length - 1) lines[index].end = rows.length - 1;
  return lines;
}

export function visibleLines(lines: CodeLine[], hidden: Set<number>, find: string) {
  const result = [];
  for (let i = 0; i < lines.length; i++) {
    const { raw, end } = lines[i];
    if (!find || raw.toLowerCase().includes(find)) result.push(i);
    if (!find && hidden.has(i) && end !== undefined) i = end;
  }
  return result;
}
