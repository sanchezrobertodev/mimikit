import { common, css, elements, geometry, vectors } from "../parseHtml.ts";
import { raster } from "../rasters.ts";

export type Picture = { id: number; tag: string; svg: boolean; attrs: Record<string, string>; image?: number; children: (Picture | string)[] };
export type Output = { body: Picture; delay: number | null; drawing: unknown };

const controls = new Set(["canvas", "input", "select", "option", "textarea", "output", "form", "style"]);
const controlAttrs = new Set(["checked", "selected", "disabled", "step", "placeholder", "readonly", "for", "multiple"]);
const inputs = new Set(["button", "checkbox", "number", "radio", "range", "text", "submit"]);
const svgNames = new Map(Array.from(vectors, name => [name.toLowerCase(), name]));
const svgAttrs = new Map(Array.from(geometry, name => [name.toLowerCase(), name]));

// Validate the VM's JSON in the worker. No markup, arbitrary properties, handlers or URLs
// cross into the browser. The output frame also has its own sandbox and deny-by-default CSP.
export function filterOutput(data: { body: unknown; delay: unknown; drawing: unknown }, imageKeys: string[] = []): Output {
  const ids = new Set<number>();
  let count = 0, canvases = 0;
  function visit(item: unknown, parentSvg: boolean, depth: number): Picture | string | null {
    if (++count > 6000 || depth > 60) throw Error("tree");
    if (typeof item === "string") return item;
    if (!Array.isArray(item) || item.length !== 4) throw Error("node");
    const [id, local, attributes, children] = item;
    if (!Number.isSafeInteger(id) || id <= 0 || ids.has(id) || typeof local !== "string"
      || !Array.isArray(attributes) || attributes.length > 128 || !Array.isArray(children)) throw Error("node");
    ids.add(id);
    const svg = parentSvg || local === "svg";
    const tag = svg ? svgNames.get(local.toLowerCase()) : local;
    if (!depth && tag !== "body") throw Error("root");
    if (!tag) return null;
    if (!svg && (!elements.has(tag) && !controls.has(tag) || ["html", "head", "body"].includes(tag) && depth)) return null;
    if (tag === "canvas" && ++canvases > 4) throw Error("canvas count");
    const attrs: Record<string, string> = Object.create(null);
    let image: number | undefined, group: string | undefined;
    for (const pair of attributes) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== "string") throw Error("attribute");
      const [name, value] = pair;
      if (typeof value !== "string") throw Error("attribute");
      const vector = svg && svgAttrs.get(name.toLowerCase());
      if (name === "style" || vector) attrs[vector || name] = css(value);
      else if (tag === "canvas" && (name === "width" || name === "height")) {
        if (!/^\d{1,4}$/.test(value) || Number(value) > 1024) throw Error("canvas size");
        attrs[name] = value;
      } else if (tag === "input" && name === "type") {
        if (!inputs.has(value.toLowerCase())) return null;
        attrs.type = value;
      } else if (tag === "button" && name === "type" && /^(button|submit)$/.test(value)) attrs.type = value;
      else if (tag === "input" && name === "name" && value) group = value;
      else if (tag === "img" && name === "src") {
        if (raster.test(value)) attrs.src = value;
        else if (imageKeys.includes(value)) image = imageKeys.indexOf(value);
      }
      else if (common.has(name) || controlAttrs.has(name) || /^(data|aria)-[a-z0-9_-]+$/.test(name)) attrs[name] = value;
    }
    if (group && attrs.type === "radio") attrs.name = "radio-" + group;
    if (tag === "input" || tag === "textarea" || tag === "form") attrs.autocomplete = "off";
    if (tag === "style") return { id, tag, svg, attrs, children: [css(children.filter(c => typeof c === "string").join(""))] };
    return { id, tag, svg, attrs, image, children: children.map(c => visit(c, svg, depth + 1)).filter(c => c !== null) };
  }
  const body = visit(data.body, false, 0);
  if (!body || typeof body === "string") throw Error("body");
  const delay = typeof data.delay === "number" ? Math.max(40, Math.min(60000, data.delay)) : null;
  return { body, delay, drawing: data.drawing };
}
