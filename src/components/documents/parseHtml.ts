import { parse, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { imageBudget, raster } from "./rasters.ts";

export type HtmlTarget = "page" | "image";
export type ImageRequests = { base: string | null; refs: string[]; missing: boolean };

// Only literal src attributes from the original static tree can request a lookup.
// The base and URLs are never installed in the document. Native code checks the root and revision.
function requestImage(plan: ImageRequests, ref: string, target: HtmlTarget) {
  const url = ref.trim();
  if (!url || ref.length > 4096 || /^(?:[/\\]{2}|#|(?!file:)[a-z][a-z0-9+.-]*:)/i.test(url)) {
    plan.missing = true;
  } else if (!plan.refs.includes(ref)) {
    if (plan.refs.length < (target === "image" ? 6 : 24)) plan.refs.push(ref);
    else plan.missing = true;
  }
}

const names = (s: string) => new Set(s.split(/\s+/));
export const elements = names(
  "html head body main header footer article section aside nav address div span p h1 h2 h3 h4 h5 h6 " +
  "ol ul li dl dt dd blockquote pre code em strong b i s u small sub sup ins del mark time abbr cite " +
  "figure figcaption picture img a br wbr hr details summary button label fieldset legend progress meter " +
  "table caption colgroup col thead tbody tfoot tr th td kbd samp var q ruby rt rp bdi bdo",
);
const skip = names("script iframe frame frameset object embed base link meta title template noscript audio video source track textarea canvas portal");
export const vectors = names(
  "svg g path rect circle ellipse polygon polyline line text tspan defs linearGradient radialGradient stop clipPath mask pattern marker",
);
export const common = names("id class lang dir title hidden open width height alt colspan rowspan scope start value min max low high optimum");
export const geometry = names(
  "viewBox preserveAspectRatio d x y x1 y1 x2 y2 cx cy r rx ry fx fy dx dy points transform fill stroke " +
  "opacity fill-opacity stroke-opacity stroke-width stroke-linecap stroke-linejoin stroke-dasharray stroke-dashoffset " +
  "fill-rule clip-rule clip-path mask font-size font-weight font-family text-anchor dominant-baseline " +
  "offset stop-color stop-opacity gradientTransform gradientUnits patternUnits marker-end marker-start",
);
const voids = names("img br wbr hr col");
const policy = "default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:";
const policyMeta = '<meta http-equiv="Content-Security-Policy" content="' + policy + '" />';
const paint = /\b(?:background(?:-color|-image)?|border|box-shadow|content)\s*:/i;
const freeze = "*,*::before,*::after{animation:none!important;transition:none!important;pointer-events:none!important}";
const escape = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");

// Discard resource references. The sandbox and CSP independently deny navigation, scripts and remote loads.
// Preserve local fragment references for SVG gradients and clips. Never emit raw markup inside a style element.
export function css(s: string) {
  return s.replace(/@import\b[^;]*/gi, "")
    .replace(/url\(\s*([^)]*)\)/gi, (_, url: string) => /^#[\w-]+$/.test(url.trim()) ? "url(" + url.trim() + ")" : "none")
    .replaceAll("<", "\\3c ");
}

// Parse outside the DOM. Rebuild a small, passive subset for two sinks only:
// a sandboxed srcdoc with its own restrictive policy and an SVG used as an image.
export function parseHtml(source: string, target: HtmlTarget, plan?: ImageRequests, images?: ReadonlyMap<string, string>): string | null {
  if (!source || source.length > 1048576 || source.includes("\uFFFD") || source.includes("\0")) return null;
  const doc = parse(source);
  let nodes = 0, visible = false, styled = false, shapes = false, linkedBytes = 0;
  const budget = target === "image" ? 512 * 1024 : imageBudget;
  function children(el: Tree.ParentNode, depth: number): string {
    if (depth > 60) throw Error("depth");
    return el.childNodes.map(node => {
      if (++nodes > 12000) throw Error("nodes");
      if ("value" in node) {
        if (node.value.trim()) visible = true;
        return escape(node.value);
      }
      if (!("tagName" in node)) return "";
      const tag = node.tagName;
      if (plan && tag === "base" && plan.base === null && node.namespaceURI === "http://www.w3.org/1999/xhtml") {
        plan.base = node.attrs.find(a => a.name === "href" && !a.namespace)?.value ?? null;
      }
      if (skip.has(tag)) return "";
      // Author CSS must never precede the viewer's policy, including styles on the root element.
      if (tag === "head") return "<head>" + policyMeta + children(node, depth + 1) + "</head>";
      if (tag === "style") {
        const raw = node.childNodes.map(n => "value" in n ? n.value : "").join("");
        styled ||= paint.test(raw);
        return "<style>" + css(raw) + "</style>";
      }
      if (tag !== "html" && node.attrs.some(a => a.name === "hidden")) return "";
      const svg = node.namespaceURI === "http://www.w3.org/2000/svg";
      if (!(svg ? vectors : elements).has(tag)) return children(node, depth + 1);
      if (node.attrs.length > 128) throw Error("attributes");
      let attrs = tag === "svg" ? ' xmlns="http://www.w3.org/2000/svg"' : "";
      // A scrollable frame needs one keyboard destination. Static controls are decorative.
      if (target === "page" && tag === "body") attrs += ' tabindex="0"';
      if (tag === "button" || tag === "summary") attrs += ' tabindex="-1"';
      if (svg && ["path", "rect", "circle", "ellipse", "polygon", "polyline", "line"].includes(tag)) visible = true;
      for (const { name, value, namespace } of node.attrs) {
        if (namespace || (tag === "html" && name === "style")) continue;
        let clean = value;
        if (name === "style" || (svg && geometry.has(name))) {
          clean = css(value);
          if (name === "style" && paint.test(clean)) visible = true;
        } else if (tag === "img" && name === "src") {
          if (!raster.test(value)) {
            if (plan) requestImage(plan, value, target);
            const data = images?.get(value);
            if (!data || linkedBytes + data.length > budget || !raster.test(data)) {
              if (plan && images) plan.missing = true;
              continue;
            }
            linkedBytes += data.length;
            clean = data;
          }
          visible = true;
        } else if (!common.has(name) && !/^data-[a-z0-9_-]+$/.test(name)) continue;
        attrs += " " + name + '="' + escape(clean) + '"';
      }
      if (!svg && tag !== "html" && tag !== "body" && tag !== "br") shapes = true;
      if (voids.has(tag)) return "<" + tag + attrs + " />";
      const end = tag === "body" ? "<style>" + freeze + "</style>" : "";
      return "<" + tag + attrs + ">" + children(node, depth + 1) + end + "</" + tag + ">";
    }).join("");
  }
  const html = children(doc, 0);
  if ((!visible && !(styled && shapes)) || html.length - linkedBytes > 2097152) return null;
  if (target === "page") return "<!doctype html>" + html;
  const xml = html.replace(/^<html\b/, '<html xmlns="http://www.w3.org/1999/xhtml"')
    .replace(policyMeta, policyMeta + "<style>body{min-height:100vh}</style>")
    .replace(/<style>([\s\S]*?)<\/style>/g, (_, body: string) => "<style>" + escape(body) + "</style>");
  const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024">' +
    '<foreignObject width="100%" height="100%">' + xml + "</foreignObject></svg>";
  return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
}
