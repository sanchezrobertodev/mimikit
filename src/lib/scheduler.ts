// A request queue for work tied to what's on screen (thumbnails).
//
// A fast scroll mounts and unmounts thousands of cards. Starting each card's work right away queued it for every card
// scrolled past, and the cards where the scroll stopped waited behind it. Here at most `maxActive` jobs run at once,
// the newest waiting request runs first (what just appeared on screen), and a request withdrawn before its turn never
// runs. Results are cached by key for the session.

interface Job<T> {
  controller: AbortController;
  listeners: Set<(value: T) => void>;
  /** Latest position in the stack; older stack entries for the same job are skipped. */
  seq: number;
}

export function createScheduler<A, T>(
  run: (arg: A, signal: AbortSignal) => Promise<T>, maxActive: number,
  budget = 256, cost: (arg: A) => number = () => 1,
) {
  const done = new Map<string, { value: T; bytes: number }>();
  let bytes = 0;
  const waiting = new Map<string, Job<T> & { arg: A }>();
  const running = new Map<string, Job<T> & { arg: A }>();
  // (key, seq) pairs; the top is the most recent request. Stale entries are skipped when popped, so requesting
  // and withdrawing stay O(1) however many cards a scroll passes.
  const stack: { key: string; seq: number }[] = [];
  let seq = 0, active = 0;

  const pump = () => {
    while (active < maxActive && stack.length) {
      const { key, seq: s } = stack.pop()!;
      const job = waiting.get(key);
      if (!job || job.seq !== s) continue;
      waiting.delete(key);
      running.set(key, job);
      active++;
      void run(job.arg, job.controller.signal).then((value) => {
        if (running.get(key) !== job) return;
        running.delete(key);
        const weight = cost(job.arg);
        if (value != null && weight <= budget) {
          while (bytes + weight > budget) {
            const [oldest, entry] = done.entries().next().value!;
            done.delete(oldest);
            bytes -= entry.bytes;
          }
          done.set(key, { value, bytes: weight });
          bytes += weight;
        }
        job.listeners.forEach((l) => l(value));
      }).finally(() => {
        active--;
        if (running.get(key) === job) running.delete(key);
        pump();
      });
    }
  };

  /** Asks for the value under `key`; `onReady` gets it. Returns a function that withdraws the request. */
  const request = (key: string, arg: A, onReady: (value: T) => void): (() => void) => {
    if (done.has(key)) {
      const hit = done.get(key)!;
      done.delete(key);
      done.set(key, hit);
      onReady(hit.value);
      return () => {};
    }
    const live = running.get(key);
    const job = live ?? waiting.get(key) ?? { arg, controller: new AbortController(), listeners: new Set<(value: T) => void>(), seq: 0 };
    job.listeners.add(onReady);
    if (!live) {
      job.seq = ++seq;
      waiting.set(key, job);
      stack.push({ key, seq: job.seq });
      if (stack.length > waiting.size * 2 + 128) {
        const current = stack.filter((item) => waiting.get(item.key)?.seq === item.seq);
        stack.length = 0;
        for (const item of current) stack.push(item);
      }
      pump();
    }
    return () => {
      job.listeners.delete(onReady);
      if (job.listeners.size) return;
      if (waiting.get(key) === job) waiting.delete(key);
      if (running.get(key) === job) {
        running.delete(key);
        job.controller.abort();
      }
    };
  };

  /** Forgets cached results, so the next request for each key runs again. */
  const clear = (fallback: T) => {
    const stale = [...waiting.values(), ...running.values()];
    waiting.clear();
    running.clear();
    stack.length = 0;
    done.clear();
    bytes = 0;
    for (const job of stale) {
      job.controller.abort();
      job.listeners.forEach((l) => l(fallback));
    }
  };

  return { request, clear, bytes: () => bytes, stats: () => ({ waiting: waiting.size, running: active, done: done.size }) };
}
