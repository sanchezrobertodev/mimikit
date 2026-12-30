export function pageScale(width: number, height: number, available: number, zoom: number, thumbnail: boolean) {
  if (![width, height, available, zoom].every((n) => Number.isFinite(n) && n > 0)) throw Error("dimensions");
  const budget = thumbnail ? 100_000 : 6_000_000;
  const side = thumbnail ? 300 : 4999;
  const scale = Math.min(available * zoom / width, side / width, side / height, Math.sqrt(budget / (width * height)));
  if (!(scale > 0 && Number.isFinite(scale))) throw Error("dimensions");
  return scale;
}
