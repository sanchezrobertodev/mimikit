export const FIELDS = ["type", "dims", "size", "folder", "modified", "format", "rating", "tags", "added"] as const;
export type Field = typeof FIELDS[number];
export const defaultWidths: Record<Field, number> = {
  type: 120, dims: 112, size: 90, folder: 160, modified: 104, format: 90, rating: 86, tags: 182, added: 128,
};

export interface ColumnPrefs {
  order: Field[];
  hidden: Field[];
  widths: Record<Field, number>;
}

const known = (x: unknown): x is Field => FIELDS.includes(x as Field);
export const clampWidth = (n: number, low = 72, high = 480) => Math.min(high, Math.max(low, Math.round(n)));

export function readColumns(input?: Partial<ColumnPrefs>): ColumnPrefs {
  const order = [...new Set([...(Array.isArray(input?.order) ? input.order.filter(known) : []), ...FIELDS])];
  const hidden = Array.isArray(input?.hidden) ? [...new Set(input.hidden.filter(known))] : ["added", "tags"] as Field[];
  const widths = { ...defaultWidths };
  for (const key of FIELDS) {
    const w = input?.widths?.[key];
    if (w !== undefined && Number.isFinite(w)) widths[key] = clampWidth(w);
  }
  return { order, hidden, widths };
}

export function moveField(order: Field[], key: Field, by: 1 | -1) {
  const i = order.indexOf(key);
  if (i < 0 || i + by < 0 || i + by >= order.length) return order;
  const moved = order.slice();
  [moved[i + by], moved[i]] = [moved[i], moved[i + by]];
  return moved;
}

export function splitColumns(width: number, wanted: [number, number]) {
  const left = clampWidth(wanted[0], 140, Math.min(400, width * 0.33));
  const right = clampWidth(wanted[1], 252, Math.min(width * 0.6, width - left - 268));
  return { left, right, narrow: width < 760 };
}
