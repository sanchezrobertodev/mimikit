import type { MarkedToken, Token, Tokens } from "marked";
import { Fragment, createElement, useDeferredValue, useEffect, useRef, useState, type ReactNode } from "react";
import { t } from "../../lib/i18n";
import { Note } from "../Viewers";
import { ReaderError, type DocumentLinks, type ReaderProps } from "./DocumentView";
import { anchorOf, localPath } from "./paths";
import { useParser } from "./useParser";

const worker = () => new Worker(new URL("./markdown.worker.ts", import.meta.url), { type: "module" });

function LocalImage({ links, path, alt }: { links: DocumentLinks; path: string; alt: string }) {
  const [src, set] = useState<string | null>();
  const box = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    let live = true;
    const observer = new IntersectionObserver(([entry]) => {
      if (!live || !entry.isIntersecting) return;
      observer.disconnect();
      links.image(path).then((value) => live && set(value), () => live && set(null));
    });
    observer.observe(box.current!);
    return () => {
      live = false;
      observer.disconnect();
    };
  }, [links, path]);
  return (
    <span ref={box} className="inline-block">
      {src ? <img src={src} alt={alt} /> : <span className="text-muted">{alt || path} {src === null && t("viewers.doc.blocked")}</span>}
    </span>
  );
}

export default function Markdown({ text, links, query, full }: ReaderProps) {
  const tokens = useParser<Token[]>(worker, text, "");
  const body = useRef<HTMLElement>(null);
  const [error, setError] = useState(false);
  const find = useDeferredValue(query.trim());
  const [active, setActive] = useState(0);
  useEffect(() => { setActive(0); }, [find]);
  useEffect(() => {
    if (find) body.current?.querySelectorAll("mark")[active]?.scrollIntoView({ block: "nearest" });
  }, [find, active, tokens]);
  if (tokens === undefined) return <Note busy>{t("viewers.text.reading")}</Note>;
  if (!tokens) return <ReaderError text={text} />;

  const headings: { title: string; anchor: string }[] = [];
  const fragments = new Map<string, number>();
  const jump = (index: number) => {
    const heading = body.current?.querySelectorAll<HTMLElement>("[data-doc-heading]")[index];
    if (!heading) return setError(true);
    heading.scrollIntoView({ block: "nearest" });
    heading.focus({ preventScroll: true });
    setError(false);
  };
  let hits = 0;
  let images = 0;
  const mark = (value: string): ReactNode => {
    if (!find || hits >= 500) return value;
    const lower = value.toLowerCase();
    const needle = find.toLowerCase();
    let pos = 0;
    const parts: ReactNode[] = [];
    for (let next = lower.indexOf(needle); next >= 0 && hits < 500; next = lower.indexOf(needle, pos)) {
      parts.push(value.slice(pos, next), <mark key={next} className={hits++ === active ? "underline" : ""}>{value.slice(next, next + find.length)}</mark>);
      pos = next + find.length;
    }
    return parts.length ? [...parts, value.slice(pos)] : value;
  };
  // React escapes all strings. No HTML, remote source or untrusted href reaches an element.
  const render = (items: Token[], depth = 0): ReactNode => {
    if (depth > 32) return "…";
    const nested = (children: Token[]) => render(children, depth + 1);
    const one = (node: MarkedToken): ReactNode => {
      switch (node.type) {
        case "heading": {
          const index = headings.length;
          const anchor = anchorOf(node.text);
          if (!fragments.has(anchor)) fragments.set(anchor, index);
          headings.push({ title: node.text, anchor });
          return createElement("h" + node.depth, { "data-doc-heading": index, tabIndex: -1 }, nested(node.tokens));
        }
        case "html": return mark(node.raw);
        case "space": case "def": return null;
        case "br": return <br />;
        case "hr": return <hr />;
        case "strong": return <strong>{nested(node.tokens)}</strong>;
        case "em": return <em>{nested(node.tokens)}</em>;
        case "del": return <del>{nested(node.tokens)}</del>;
        case "codespan": return <code>{mark(node.text)}</code>;
        case "code": return <pre>{mark(node.text)}</pre>;
        case "blockquote": return <blockquote>{nested(node.tokens)}</blockquote>;
        case "paragraph": return <p>{nested(node.tokens)}</p>;
        case "checkbox": return <input type="checkbox" disabled checked={node.checked} />;
        case "list": return node.ordered ? <ol start={node.start || 1}>{nested(node.items)}</ol> : <ul>{nested(node.items)}</ul>;
        case "list_item": return <li>{nested(node.tokens)}</li>;
        case "table": {
          const cells = (list: Tokens.TableCell[]) => list.map((c, i) =>
            createElement(c.header ? "th" : "td", { key: i }, nested(c.tokens)));
          return <div className="overflow-auto"><table>
            <thead><tr>{cells(node.header)}</tr></thead>
            <tbody>{node.rows.map((row, i) => <tr key={i}>{cells(row)}</tr>)}</tbody>
          </table></div>;
        }
        case "link": case "image": {
          const path = localPath(links.path, node.href);
          const fragment = node.href.startsWith("#");
          if (node.type === "link" && (path || fragment)) {
            const open = () => {
              if (path) void links.open(path).catch(() => setError(true));
              else {
                try { jump(fragments.get(anchorOf(decodeURIComponent(node.href.slice(1)))) ?? -1); }
                catch { setError(true); }
              }
            };
            return <button type="button" onClick={open}>{mark(node.text)}</button>;
          }
          if (node.type === "image" && path && ++images <= 48) return <LocalImage links={links} path={path} alt={node.text} />;
          return <span className="text-muted" title={t("viewers.doc.blocked")}>{mark(node.text || node.href)} ↗</span>;
        }
        case "text": return node.tokens?.length ? nested(node.tokens) : mark(node.text);
        case "escape": return mark(node.text);
      }
    };
    return items.map((node, i) => <Fragment key={i}>{one(node as MarkedToken)}</Fragment>);
  };
  const content = render(tokens);
  return <>
    {(headings.length > 0 || find || error) && (
      <div className="sticky top-0 z-10 flex items-center gap-2 border-b border-line bg-card p-2 text-xs">
        {headings.length > 0 && (
          <select aria-label={t("viewers.doc.outline")} value="" className="min-w-0 flex-1 bg-card text-fg"
            onChange={(e) => jump(Number(e.target.value))}>
            <option value="" disabled>{t("viewers.doc.outline")}</option>
            {headings.map((h, i) => <option key={i} value={i}>{h.title.slice(0, 100)}</option>)}
          </select>
        )}
        {find && <button disabled={!hits} type="button" onClick={() => setActive((active + 1) % hits)} title={t("viewers.doc.next")}>
          {hits ? active + 1 : 0}/{hits}{hits === 500 && "+"} ↓
        </button>}
        {error && <span role="status" className="text-muted">{t("viewers.doc.blocked")}</span>}
      </div>
    )}
    <article ref={body} className={full ? "doc-md large" : "doc-md"}>{content}</article>
  </>;
}
