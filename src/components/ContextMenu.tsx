import { useLayoutEffect, useRef, type ReactNode } from "react";
import { menuIndex } from "../lib/selection";

/** Keep the menu inside the window, including after a right click on the bottom row. */
export function ContextMenu({ at, label, close, children }: {
  at: { x: number; y: number }; label: string; close: () => void; children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const el = ref.current!;
    el.style.left = Math.max(6, Math.min(at.x, innerWidth - el.offsetWidth - 6)) + "px";
    el.style.top = Math.max(6, Math.min(at.y, innerHeight - el.offsetHeight - 6)) + "px";
    el.querySelector("button")?.focus();
  }, [at]);
  return (
    <div className="fixed inset-0 z-[60]" onMouseDown={(e) => { e.preventDefault(); close(); }} onContextMenu={(e) => { e.preventDefault(); close(); }}>
      <div ref={ref} role="menu" aria-label={label}
        className="fixed flex min-w-52 flex-col rounded-xl border border-line-x bg-panel p-1.5 shadow-xl"
        onMouseDown={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          e.stopPropagation();
          const buttons = [...e.currentTarget.querySelectorAll("button")];
          const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
          const next = menuIndex(e.key, i, buttons.length);
          if (e.key === "Escape" || e.key === "Tab") {
            e.preventDefault();
            close();
          } else if (next !== null) {
            e.preventDefault();
            buttons[next].focus();
          }
        }}>
        {children}
      </div>
    </div>
  );
}
