const maxCommands = 512;
const maxDepth = 32;
const numeric = {
  beginPath: 0, closePath: 0, fill: 0, stroke: 0, save: 0, restore: 0, resetTransform: 0,
  rotate: 1, moveTo: 2, lineTo: 2, translate: 2, scale: 2,
  rect: 4, clearRect: 4, fillRect: 4, strokeRect: 4, quadraticCurveTo: 4,
  bezierCurveTo: 6, setTransform: 6,
};

// Runs inside QuickJS. Only drawing instructions leave the guest, never a native context.
export const canvasShim = `(() => {
  const proto = Object.getPrototypeOf(document.createElement("canvas"));
  const contexts = new WeakMap();
  const defaults = {fillStyle:"#000000", strokeStyle:"#000000", lineWidth:1, globalAlpha:1,
    font:"10px sans-serif", textAlign:"start", textBaseline:"alphabetic"};
  let batch = [];
  globalThis.__artifactRuntime.takeDrawing = () => { const out = batch; batch = []; return out; };
  // linkedom's canvas stub doesn't reflect dimensions parsed from markup.
  for (const [key, fallback] of [["width", 300], ["height", 150]]) {
    Object.defineProperty(proto, key, {
      get() { return Math.min(1024, Math.max(0, Number(this.getAttribute(key) ?? fallback))); },
      set(value) {
        this.setAttribute(key, String(value));
        // Even assigning the current size clears everything drawn up to this point.
        contexts.get(this)?.reset();
      }
    });
  }
  proto.getContext = function(type) {
    if (type !== "2d") return null;
    if (contexts.has(this)) return contexts.get(this);
    const ctx = {canvas: this};
    function record(op, ...args) {
      if (batch.length >= ${maxCommands}) throw Error("canvas limit");
      batch.push([globalThis.__artifactRuntime.nodeId(ctx.canvas), op, ...args]);
    }
    // Mirror the replay context so script reads see restored values, even across batches.
    let state = {...defaults};
    const stack = [];
    for (const op of ${JSON.stringify([...Object.keys(numeric), "arc"])}) {
      ctx[op] = (...args) => {
        if (op === "save" && stack.length >= ${maxDepth}) throw Error("canvas stack");
        record(op, ...args);
        if (op === "save") stack.push({...state});
        if (op === "restore" && stack.length) state = stack.pop();
      };
    }
    for (const op of ["fillText", "strokeText"]) ctx[op] = (text, ...args) => record(op, String(text), ...args);
    ctx.reset = () => { record("reset"); stack.length = 0; state = {...defaults}; };
    for (const key of Object.keys(state)) Object.defineProperty(ctx, key, {
      get() { return state[key]; },
      set(value) { record(key, value); state[key] = value; }
    });
    contexts.set(this, ctx);
    return ctx;
  };
})();`;

// Both the native path and the saved-state stack can grow across animation frames.
const limits = new WeakMap<CanvasRenderingContext2D, { path: number; depth: number }>();
const number = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 16384;
const color = /^(?:#[0-9a-f]{3,8}|[a-z]+|(?:rgba?|hsla?)\([\d.,% +/\-]+\))$/i;

export function paintCanvas(commands: unknown, nodes: ReadonlyMap<number, Element>) {
  if (!Array.isArray(commands) || commands.length > maxCommands) throw Error("canvas limit");
  const drawn = new Set<HTMLCanvasElement>();
  const deadline = performance.now() + 50;
  let segments = 0;
  for (const command of commands) {
    if (performance.now() > deadline) throw Error("canvas time");
    if (!Array.isArray(command) || command.length < 2 || command.length > 8) throw Error("canvas command");
    const [id, op, ...args] = command;
    if (!Number.isSafeInteger(id) || typeof op !== "string") throw Error("canvas command");
    const node = nodes.get(id);
    if (!node) continue; // Detached before this frame.
    if (node.localName !== "canvas" || node.namespaceURI !== "http://www.w3.org/1999/xhtml") throw Error("canvas target");
    const canvas = node as HTMLCanvasElement;
    drawn.add(canvas);
    if (canvas.width > 1024 || canvas.height > 1024) throw Error("canvas limit");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw Error("canvas unavailable");
    const limit = limits.get(ctx) ?? { path: 0, depth: 0 };
    limits.set(ctx, limit);
    const [value, x, y] = args;
    if (op === "reset") {
      if (args.length) throw Error("canvas reset");
      // Reconciliation already applied the final dimensions. Reset in stream order
      // without changing the attributes again on the next frame.
      if (ctx.reset) ctx.reset();
      else {
        const width = canvas.getAttribute("width");
        canvas.width = canvas.width;
        if (width === null) canvas.removeAttribute("width");
        else canvas.setAttribute("width", width);
      }
      limits.delete(ctx);
    } else if (Object.hasOwn(numeric, op)) {
      const method = op as keyof typeof numeric;
      if (args.length !== numeric[method] || !args.every(number)) throw Error("canvas arguments");
      if (method === "beginPath") limit.path = 0;
      if (["moveTo", "lineTo", "rect", "closePath", "quadraticCurveTo", "bezierCurveTo"].includes(method)
        && ++limit.path > 1024) throw Error("canvas path");
      if ((method === "fill" || method === "stroke") && (segments += limit.path) > 8192) throw Error("canvas limit");
      if (method === "save" && ++limit.depth > maxDepth) throw Error("canvas stack");
      if (method === "restore" && limit.depth) limit.depth--;
      (ctx[method] as (...args: number[]) => void)(...args);
      if (["translate", "scale", "rotate", "setTransform"].includes(method)) {
        const { a, b, c, d, e, f } = ctx.getTransform();
        if (![a, b, c, d, e, f].every(number)) throw Error("canvas transform");
      }
    } else if (op === "arc") {
      if ((args.length !== 5 && !(args.length === 6 && typeof args[5] === "boolean"))
        || !args.slice(0, 5).every(number) || args[2] < 0 || ++limit.path > 1024) throw Error("canvas arc");
      ctx.arc(args[0], args[1], args[2], args[3], args[4], args[5]);
    } else if (op === "fillText" || op === "strokeText") {
      if ((args.length !== 3 && args.length !== 4) || !args.slice(1).every(number)
        || typeof value !== "string" || value.length > 256) throw Error("canvas text");
      if (args.length === 3) ctx[op](value, x, y);
      else ctx[op](value, x, y, args[3]);
    } else if (args.length !== 1) throw Error("canvas property");
    else if (op === "lineWidth" && number(value) && value > 0 && value <= 256) ctx.lineWidth = value;
    else if (op === "globalAlpha" && number(value) && value >= 0 && value <= 1) ctx.globalAlpha = value;
    else if (typeof value === "string" && value.length <= 80) {
      if ((op === "fillStyle" || op === "strokeStyle") && color.test(value)) ctx[op] = value;
      else if (op === "font" && /^(?:bold |[1-9]00 )?\d{1,2}px [\w ,'"-]+$/.test(value)) ctx.font = value;
      else if (op === "textAlign") ctx.textAlign = value as CanvasTextAlign;
      else if (op === "textBaseline") ctx.textBaseline = value as CanvasTextBaseline;
      else throw Error("canvas property");
    } else throw Error("canvas property");
  }
  return drawn;
}
