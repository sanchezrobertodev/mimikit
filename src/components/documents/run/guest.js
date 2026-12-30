// Loaded as source into QuickJS, never imported by the application as executable JS.
// LinkeDOM provides selectors, event bubbling, innerHTML and a detached document.
(() => {
  const root = globalThis;
  const win = root.parseHTML(root.markup);
  delete root.markup;
  delete root.parseHTML;
  const doc = win.document;
  const start = Date.now();
  const now = () => Date.now() - start;
  const noop = () => {};
  Object.assign(root, {
    window: win, self: win, document: doc, navigator: win.navigator,
    Event: win.Event, CustomEvent: win.CustomEvent, HTMLElement: win.HTMLElement,
    Node: win.Node, Element: win.Element, DOMParser: win.DOMParser,
    addEventListener: win.addEventListener, removeEventListener: win.removeEventListener,
    dispatchEvent: win.dispatchEvent, performance: { now }, devicePixelRatio: 1,
    console: { log: noop, warn: noop, error: noop, info: noop, debug: noop, table: noop },
  });

  const bridge = root.__artifactRuntime = {};
  // LinkeDOM exposes innerText as read-only and doesn't dispatch window.onload.
  Object.defineProperty(win.HTMLElement.prototype, "innerText", {
    get: Object.getOwnPropertyDescriptor(win.Element.prototype, "innerText").get,
    set(value) { this.textContent = String(value); }
  });
  win.addEventListener("load", event => {
    if (typeof win.onload === "function") win.onload(event);
  });

  // The browser reports only the newly checked radio. Update its peers before
  // dispatch so handlers and the next snapshot see the same selection.
  const radio = node => node.type?.toLowerCase() === "radio" && node.name;
  Object.defineProperty(win.HTMLInputElement.prototype, "checked", {
    get() { return this.hasAttribute("checked"); },
    set(v) {
      if (v && radio(this)) {
        const form = this.closest("form");
        for (const peer of (form || this.getRootNode()).querySelectorAll("input[checked]")) {
          if (peer !== this && radio(peer) === this.name && peer.closest("form") === form) peer.removeAttribute("checked");
        }
      }
      this.toggleAttribute("checked", !!v);
    }
  });
  // Markup with more than one checked radio selects the last in each group.
  const groups = new Map();
  for (const node of doc.querySelectorAll("input[checked]")) {
    if (!radio(node)) continue;
    const form = node.closest("form");
    if (!groups.has(form)) groups.set(form, new Map());
    const group = groups.get(form);
    group.get(node.name)?.removeAttribute("checked");
    group.set(node.name, node);
  }
  groups.clear();
  let nextId = 0;
  const ids = new WeakMap();
  const index = new Map();
  bridge.nodeId = node => {
    if (!ids.has(node)) ids.set(node, ++nextId);
    return ids.get(node);
  };
  const timers = new Map();
  let nextTimer = 0;
  function schedule(fn, delay, repeat, args) {
    if (timers.size >= 128 || typeof fn !== "function") throw Error("timer");
    const interval = Math.min(60000, Math.max(0, Number(delay) || 0));
    timers.set(++nextTimer, { fn, due: now() + interval, interval, repeat, args });
    return nextTimer;
  }
  root.setTimeout = (fn, ms, ...args) => schedule(fn, ms, false, args);
  root.setInterval = (fn, ms, ...args) => schedule(fn, ms, true, args);
  root.requestAnimationFrame = fn => schedule(() => fn(now()), 0, false, []);
  root.clearTimeout = root.clearInterval = root.cancelAnimationFrame = id => timers.delete(id);

  const send = (node, type, props = {}) => {
    const e = new win.Event(type, { bubbles: true, cancelable: true });
    Object.assign(e, props);
    node.dispatchEvent(e);
  };
  bridge.step = ({ events, width, height, first }) => {
    const resized = width !== root.innerWidth || height !== root.innerHeight;
    root.innerWidth = width;
    root.innerHeight = height;
    if (first) {
      send(doc, "DOMContentLoaded");
      send(win, "load");
    } else if (resized) send(win, "resize");
    for (const { id, type, value, checked, ...props } of events) {
      const node = index.get(id);
      if (!node) continue;
      if (value !== undefined) {
        if (node.localName === "select") {
          for (const option of node.options) option.selected = option.value === value;
        } else node.value = value;
      }
      if (checked !== undefined) node.checked = checked;
      send(node, type, props);
    }
    const time = now();
    for (const [id, job] of [...timers]) {
      if (!timers.has(id) || job.due > time) continue;
      if (job.repeat) job.due = time + job.interval;
      else timers.delete(id);
      job.fn(...job.args);
    }
  };

  // Keep a virtual identity across repaints so focused controls and canvases survive.
  function snapshot(node) {
    if (node.nodeType === 3) return node.textContent;
    if (node.nodeType !== 1 || node.localName === "script") return null;
    const id = bridge.nodeId(node);
    index.set(id, node);
    const attrs = Array.from(node.attributes, a => [a.name, a.value]);
    return [id, node.localName, attrs, Array.from(node.childNodes, snapshot).filter(x => x !== null)];
  }
  bridge.output = () => {
    index.clear();
    const body = snapshot(doc.body);
    const styles = Array.from(doc.head.querySelectorAll("style"), snapshot);
    body[3].unshift(...styles);
    const delay = timers.size ? Math.min(...Array.from(timers.values(), t => t.due)) - now() : null;
    return JSON.stringify({ body, delay, drawing: bridge.takeDrawing() });
  };
  // Handler source is compiled only in the guest VM. It never becomes a browser attribute.
  for (const node of doc.querySelectorAll("*")) {
    for (const name of ["click", "input", "change", "submit", "keydown"]) {
      const handler = node.getAttribute("on" + name);
      if (handler) node.addEventListener(name, new Function("event", handler));
    }
  }
})();
