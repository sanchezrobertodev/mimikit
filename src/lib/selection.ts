import type { Asset } from "../types";

/** Always in display order. A filtered-out selection must never fall back to an unrelated focused row. */
export function resolveSelection(order: Asset[], selected: ReadonlySet<number>, activeId: number | null) {
  const items = selected.size ? order.filter((a) => selected.has(a.id)) : [];
  const active = activeId === null ? undefined : order.find((a) => a.id === activeId);
  const targets = selected.size || !active ? items : [active];
  return { items, active, targets, hidden: selected.size - items.length };
}

/** Right-clicking or dragging an unselected card acts on that card alone. */
export function cardTargets(order: Asset[], selected: ReadonlySet<number>, card: Asset) {
  return selected.has(card.id) ? resolveSelection(order, selected, null).items : [card];
}

export function menuIndex(key: string, current: number, length: number) {
  if (key === "Home") return 0;
  if (key === "End") return length - 1;
  if (key === "ArrowDown") return (current + 1) % length;
  if (key === "ArrowUp") return (current + length - 1) % length;
  return null;
}
