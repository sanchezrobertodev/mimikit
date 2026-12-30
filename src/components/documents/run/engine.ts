import variant from "@jitl/quickjs-singlefile-browser-release-sync";
import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import { parse, serialize, type DefaultTreeAdapterTypes as Tree } from "parse5";
import { canvasShim } from "./canvas.ts";
import { filterOutput } from "./output.ts";

export interface Interaction {
  id: number;
  type: string;
  value?: string;
  checked?: boolean;
  key?: string;
  offsetX?: number;
  offsetY?: number;
}
export type Step = { width: number; height: number; events: Interaction[] };
export class Unsupported extends Error {}

function prepare(source: string) {
  if (!source || source.length > 1048576 || /[\u0000\uFFFD]/.test(source)) throw Error("invalid");
  const doc = parse(source);
  let count = 0;
  const scripts: string[] = [];
  function collect(el: Tree.ParentNode, depth: number) {
    if (++count > 12000 || depth > 60) throw Error("size");
    for (const node of el.childNodes) {
      if (!("tagName" in node)) continue;
      if (node.tagName === "script") {
        const type = node.attrs.find(a => a.name === "type")?.value.trim().toLowerCase();
        if (type === "module" || node.attrs.some(a => a.name === "src")) throw new Unsupported();
        if (!type || /^(application|text)\/(java|ecma)script$/.test(type)) {
          if (scripts.length >= 64) throw Error("scripts");
          scripts.push(node.childNodes.map(child => "value" in child ? child.value : "").join(""));
        }
      } else collect(node, depth + 1);
    }
  }
  collect(doc, 0);
  return { markup: serialize(doc), scripts };
}

// The embedded DOM uses atob for its entity table and a decimal formatter for CSS.
// No host function, native command or browser global is installed in the guest.
const prelude = String.raw`
globalThis.atob = input => {
  let bits = 0, value = 0, out = "";
  for (const c of input.replace(/\s/g, "").replace(/=+$/, "")) {
    const digit = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".indexOf(c);
    if (digit < 0) throw Error("base64");
    value = (value << 6) | digit;
    bits += 6;
    if (bits >= 8) out += String.fromCharCode(value >> (bits -= 8) & 255);
  }
  return out;
};
globalThis.Intl = { NumberFormat: class { format(n) { return String(n); } } };
`;

export async function startEngine(source: string, library: string, guest: string, size: Step, imageKeys?: string[]) {
  const { markup, scripts } = prepare(source);
  const module = await newQuickJSWASMModuleFromVariant(variant);
  const vm = module.newContext();
  const runtime = vm.runtime;
  runtime.setMemoryLimit(32 * 1024 * 1024);
  runtime.setMaxStackSize(512 * 1024);
  let deadline = performance.now() + 2500;
  runtime.setInterruptHandler(() => performance.now() > deadline);
  function evaluate(code: string, output = false, module = false) {
    const result = vm.evalCode(code, "artifact.js", { type: module ? "module" : "global" });
    if (result.error) {
      result.error.dispose();
      throw Error("script");
    }
    try {
      if (!output) return "";
      if (vm.typeof(result.value) !== "string") throw Error("output");
      return vm.getString(result.value);
    } finally { result.value.dispose(); }
  }
  function drain() {
    const pending = runtime.executePendingJobs(256);
    if (pending.error) {
      pending.error.dispose();
      throw Error("promise");
    }
    if (pending.value === 256) throw Error("jobs");
  }
  evaluate(prelude);
  evaluate(library + "\nglobalThis.parseHTML = parseHTML;", false, true);
  drain();
  vm.newString(markup).consume(value => vm.setProp(vm.global, "markup", value));
  evaluate(guest);
  evaluate(canvasShim);
  let first = true;
  return (data: Step) => {
    if (first) {
      evaluate("globalThis.innerWidth=" + size.width + ";globalThis.innerHeight=" + size.height);
      for (const script of scripts) evaluate(script);
    } else deadline = performance.now() + 150;
    evaluate("globalThis.__artifactRuntime.step(" + JSON.stringify({ ...data, first }) + ")");
    first = false;
    drain();
    const encoded = evaluate("globalThis.__artifactRuntime.output()", true);
    if (encoded.length > 2 * 1024 * 1024) throw Error("output");
    return filterOutput(JSON.parse(encoded), imageKeys);
  };
}
