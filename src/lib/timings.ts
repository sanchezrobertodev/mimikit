// Explicit per-WebView opt-in. Only fixed labels and elapsed times reach the
// local performance timeline. Never record a request, response or exception.
const enabled = (() => {
  try {
    return window.localStorage.getItem("mimikit.perf") === "1";
  } catch {
    return false;
  }
})();

type Event = "startup.page" | "startup.ready" | "snapshot.request" | "snapshot.unpack" | "missing.count" | "missing.request" | "duplicates.request"
  | "update.manual" | "update.background" | "update.request" | "grid.first" | "grid.selection" | "thumbnail.glb.worker";

export function startTiming(name: Event, start?: number) {
  if (!enabled) return;
  const from = start ?? performance.now();
  return (afterFrame = false) => {
    const finish = () => performance.measure("mimikit." + name, { start: from });
    if (afterFrame) requestAnimationFrame(() => requestAnimationFrame(finish));
    else finish();
  };
}

export function timedRequest<T>(name: Event, request: Promise<T>): Promise<T> {
  const finish = startTiming(name);
  return finish ? request.finally(finish) : request;
}

// Navigation to first rendered option and first click to confirmed selection.
export function observeGrid() {
  if (!enabled) return;
  const selector = '[data-assets] [role="option"]';
  const first = startTiming("grid.first", 0);
  const grid = new MutationObserver(checkGrid);
  function checkGrid() {
    if (!document.querySelector(selector)) return;
    grid.disconnect();
    first?.(true);
  }
  grid.observe(document.body, { childList: true, subtree: true });
  checkGrid();

  let selection: MutationObserver | undefined;
  function onClick(event: MouseEvent) {
    const card = event.target instanceof Element && event.target.closest(selector);
    if (!card || card.getAttribute("aria-selected") === "true") return;
    selection?.disconnect();
    const finish = startTiming("grid.selection");
    selection = new MutationObserver(() => {
      if (card.getAttribute("aria-selected") === "true") {
        selection?.disconnect();
        document.removeEventListener("click", onClick, true);
        finish?.(true);
      }
    });
    selection.observe(card, { attributes: true, attributeFilter: ["aria-selected"] });
  }
  document.addEventListener("click", onClick, true);
  return () => {
    grid.disconnect();
    selection?.disconnect();
    document.removeEventListener("click", onClick, true);
  };
}
