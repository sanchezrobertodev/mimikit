import { paintCanvas } from "./canvas";
import { imageBudget } from "../rasters";
import type { Interaction } from "./engine";
import type { Output, Picture } from "./output";

// The parent can paint and receive input. The output document never receives script privileges.
export const emptyFrame = `<!doctype html><html><head><meta http-equiv="Content-Security-Policy"
  content="default-src 'none'; base-uri 'none'; form-action 'none'; style-src 'unsafe-inline'; img-src data:">
  <style>body:focus{outline:none}@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important}}</style>
  </head><body tabindex="0"></body></html>`;

// Older WebKit blocks even a listener installed by the parent in a scriptless
// document. Check once with an empty output frame before offering Run.
let inputSupport: Promise<boolean> | undefined;
export function supportsRunInput() {
  return inputSupport ??= new Promise<boolean>(resolve => {
    const frame = document.createElement("iframe");
    frame.hidden = true;
    frame.setAttribute("sandbox", "allow-same-origin");
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      frame.onload = null;
      frame.remove();
      resolve(ok);
    };
    const timeout = window.setTimeout(() => finish(false), 2500);
    frame.onload = () => {
      let received = false;
      try {
        const doc = frame.contentDocument!;
        const button = doc.createElement("button");
        doc.body.append(button);
        doc.addEventListener("click", () => { received = true; }, { once: true });
        button.click();
      } catch { /* Treat an inaccessible frame as unsupported. */ }
      finish(received);
    };
    frame.srcdoc = emptyFrame;
    document.body.append(frame);
  });
}

// With scripting disabled the browser shows fallback content even when the parent
// can draw into the bitmap. Only copy changed canvases, finishing before the next step.
function showDrawing(canvas: HTMLCanvasElement) {
  const image = canvas.firstElementChild as HTMLImageElement || canvas.ownerDocument.createElement("img");
  if (!canvas.width || !canvas.height) { image.remove(); return; }
  image.style.cssText = "display:block;width:100%;height:100%;pointer-events:none";
  if (!image.parentElement) canvas.append(image);
  return new Promise<void>((resolve, reject) => {
    canvas.toBlob(blob => {
      if (!blob) return reject();
      const reader = new FileReader();
      reader.onerror = () => reject();
      reader.onload = () => {
        if (canvas.isConnected) image.src = String(reader.result);
        resolve();
      };
      reader.readAsDataURL(blob);
    });
  });
}

export function connectFrame(frame: HTMLIFrameElement, source: string,
  status: (state: "running" | "runFailed" | "runBlocked" | "off") => void, images?: ReadonlyMap<string, string>) {
  const doc = frame.contentDocument!;
  if (!doc?.body || frame.getAttribute("sandbox") !== "allow-same-origin") throw Error("output unavailable");
  const worker = new Worker(new URL("./run.worker.ts", import.meta.url), { type: "module" });
  // The interpreter never receives the bytes and cannot request any new lookups.
  const sources = Array.from(images?.values() ?? []);
  const painted = new WeakMap<Element, string>();
  let nodes = new Map<number, Element>();
  const ids = new WeakMap<Node, number>();
  let events: Interaction[] = [];
  let timer = 0, watchdog = 0, last = 0;
  let first = true, busy = false, pending = false, stopped = false;

  // Reuse nodes instead of reloading the frame. This preserves focus, scroll and canvas pixels.
  function paint(output: Output) {
    let remaining = imageBudget;
    const next = new Map<number, Element>();
    const deadline = performance.now() + (first ? 180 : 70);
    function sync(view: Picture): Element {
      if (performance.now() > deadline) throw Error("layout time");
      const ns = view.svg ? "http://www.w3.org/2000/svg" : "http://www.w3.org/1999/xhtml";
      const old = nodes.get(view.id);
      const el = view.tag === "body" ? doc.body : old?.localName === view.tag && old.namespaceURI === ns ?
        old : doc.createElementNS(ns, view.tag);
      ids.set(el, view.id);
      next.set(view.id, el);
      const src = view.tag === "img" && view.image !== undefined ? sources[view.image] : undefined;
      if (src && src.length <= remaining) {
        remaining -= src.length;
        if (painted.get(el) !== src) el.setAttribute("src", src);
        painted.set(el, src);
      } else painted.delete(el);
      for (const attr of el.getAttributeNames()) {
        if (attr === "src" && painted.has(el)) continue;
        if (!Object.hasOwn(view.attrs, attr) && attr !== "tabindex") el.removeAttribute(attr);
      }
      for (const [name, value] of Object.entries(view.attrs)) {
        if (el.getAttribute(name) !== value) el.setAttribute(name, value);
      }
      if (view.tag === "input" && !events.some(e => e.id === view.id && e.value !== undefined)) {
        const input = el as HTMLInputElement;
        if ("value" in view.attrs && input.value !== view.attrs.value) input.value = view.attrs.value;
        if (input.type === "checkbox" || input.type === "radio") input.checked = "checked" in view.attrs;
      }
      if (view.tag === "canvas") return el;
      let child = el.firstChild;
      for (const item of view.children) {
        const node = typeof item === "string" ? child?.nodeType === 3 ? child : doc.createTextNode(item) : sync(item);
        if (typeof item === "string" && node.nodeValue !== item) node.nodeValue = item;
        if (child !== node) el.insertBefore(node, child);
        child = node.nextSibling;
      }
      while (child) {
        const stale = child;
        child = child.nextSibling;
        stale.remove();
      }
      return el;
    }
    sync(output.body);
    nodes = next;
    return Promise.all(Array.from(paintCanvas(output.drawing, nodes), showDrawing));
  }

  function stop() {
    stopped = true;
    clearTimeout(timer);
    clearTimeout(watchdog);
    observer.disconnect();
    listeners.abort();
    worker.terminate();
  }
  function fail(reason: "runBlocked" | "runFailed" = "runFailed") {
    if (stopped) return;
    stop();
    status(reason);
  }
  // Never have more than one step outstanding. Sleeping pages need no timer at all.
  function schedule(delay: number) {
    if (stopped) return;
    if (busy) { pending = true; return; }
    clearTimeout(timer);
    timer = window.setTimeout(() => {
      busy = true;
      pending = false;
      last = performance.now();
      watchdog = window.setTimeout(() => fail(), first ? 6000 : 1200);
      worker.postMessage({ source: first ? source : undefined, imageKeys: first && images ? [...images.keys()] : undefined,
        events, width: frame.clientWidth, height: frame.clientHeight });
      events = [];
    }, Math.max(delay, 40 - (performance.now() - last)));
  }
  worker.onerror = worker.onmessageerror = () => fail();
  worker.onmessage = async ({ data }) => {
    if (stopped) return;
    if (data.error) return fail(data.error);
    try { await paint(data.output); } catch { return fail(); }
    if (stopped) return;
    clearTimeout(watchdog);
    if (first) status("running");
    first = busy = false;
    if (pending) schedule(0);
    else if (data.output.delay !== null) schedule(data.output.delay);
  };

  const listeners = new AbortController();
  const observer = new ResizeObserver(() => schedule(0));
  observer.observe(frame);
  const input = (e: Event) => {
    if (e.type === "submit") e.preventDefault();
    if (e.type === "keydown" && (e as KeyboardEvent).key === "Escape") {
      e.preventDefault();
      stop();
      status("off");
      return;
    }
    const target = e.target as HTMLInputElement;
    const id = ids.get(target);
    if (!id || events.length >= 32) return;
    const event: Interaction = { type: e.type, id };
    if (e.type === "input" || e.type === "change" || (e.type === "click" && target.localName === "input")) {
      event.value = String(target.value).slice(0, 8192);
      event.checked = target.checked;
    }
    if (e.type === "keydown") event.key = (e as KeyboardEvent).key;
    if (e.type === "click") {
      event.offsetX = (e as MouseEvent).offsetX;
      event.offsetY = (e as MouseEvent).offsetY;
    }
    events.push(event);
    schedule(0);
  };
  for (const type of ["click", "input", "change", "submit", "keydown"]) {
    doc.addEventListener(type, input, { signal: listeners.signal });
  }
  doc.addEventListener("drop", e => e.preventDefault(), { signal: listeners.signal });
  schedule(0);
  return stop;
}
