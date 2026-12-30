import type { Asset } from "../types";
import type { Group } from "./filter";

const GAP = 12;
const DENSE_GAP = 6;
const HEADING = 40;
const CAPTION = 26;

/** Index placements per lane, never decoded images. Only the projected window needs React nodes. */
export function mosaic(assets: Asset[], groups: Group[] | null, width: number, target: number, dense: boolean) {
  const gap = dense ? DENSE_GAP : GAP;
  const size = dense ? Math.max(54, target / 2) : target;
  const cols = Math.max(1, Math.floor((width + gap) / (size + gap)));
  const cardWidth = Math.max(1, (width - gap * (cols - 1)) / cols);
  const lanes = Array.from({ length: cols }, (): number[] => []);
  const bottoms = new Float64Array(cols).fill(4);
  const top = new Float64Array(assets.length);
  const height = new Float32Array(assets.length);
  const lane = new Uint16Array(assets.length);
  const heads: { top: number; group: Group }[] = [];
  let i = 0;
  function place(count: number) {
    for (let n = 0; n < count; n++, i++) {
      const a = assets[i];
      const ratio = a.width && a.height ? a.height / a.width : 1;
      let col = n % cols;
      if (!dense) {
        col = 0;
        for (let j = 1; j < cols; j++) if (bottoms[j] < bottoms[col]) col = j;
      }
      lane[i] = col;
      top[i] = bottoms[col];
      // Extremely thin or tall images are contained without cropping.
      height[i] = dense ? cardWidth : cardWidth * Math.max(0.32, Math.min(ratio, 3.5)) + CAPTION;
      lanes[col].push(i);
      bottoms[col] += height[i] + gap;
    }
  }
  if (groups) {
    for (const group of groups) {
      const start = Math.max(...bottoms);
      heads.push({ top: start, group });
      bottoms.fill(start + HEADING);
      if (!group.collapsed) place(group.items.length);
    }
  } else place(assets.length);
  return { dense, lanes, top, height, lane, cardWidth, gap, heads, total: Math.max(...bottoms) + 60 };
}

type Mosaic = ReturnType<typeof mosaic>;

function first(length: number, test: (index: number) => boolean) {
  let lo = 0, hi = length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (test(mid)) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

export function mosaicWindow(m: Mosaic, from: number, to: number) {
  const items: number[] = [];
  for (const lane of m.lanes) {
    const start = first(lane.length, (k) => m.top[lane[k]] + m.height[lane[k]] >= from);
    for (let j = start; j < lane.length && m.top[lane[j]] <= to; j++) items.push(lane[j]);
  }
  const start = first(m.heads.length, (k) => m.heads[k].top + HEADING >= from);
  const end = first(m.heads.length, (k) => m.heads[k].top > to);
  return { items: items.sort((a, b) => a - b), heads: m.heads.slice(start, end) };
}

export function mosaicStep(m: Mosaic, index: number, direction: 1 | -1) {
  const lane = m.lanes[m.lane[index]];
  if (!lane) return undefined;
  if (m.dense) {
    // Lane zero is an index of row starts, including short rows before a new group.
    const rows = m.lanes[0];
    const row = first(rows.length, (k) => rows[k] > index) - 1 + direction;
    if (row < 0 || row >= rows.length) return index;
    const last = (rows[row + 1] ?? m.lane.length) - 1;
    return Math.min(rows[row] + m.lane[index], last);
  }
  const pos = first(lane.length, (k) => lane[k] >= index);
  return lane[pos + direction] ?? index;
}
