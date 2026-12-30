export interface AnimationTag {
  name: string;
  start: number;
  end: number;
  direction: number;
  repeat: number;
}

interface LayerInfo {
  width: number;
  height: number;
  layers: { name: string; visible: boolean; disabled: boolean; depth: number }[];
  tags: AnimationTag[];
  durations: number[];
}

/** A single bounded RGBA strip. Slicing creates a view over one frame, never a second copy of the animation. */
export function readSheet(data: ArrayBuffer) {
  const n = new DataView(data).getUint32(0, true);
  if (n > 2 * 1024 * 1024 || n + 4 > data.byteLength) throw Error("Invalid layer data");
  const info: LayerInfo = JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, n)));
  const { width, height, durations, layers, tags } = info;
  const stride = width * height * 4;
  if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0 || width > 8192 || height > 8192 ||
    !durations.length || durations.length > 512 || !layers.length || layers.length > 128 || tags.length > 512 ||
    stride * durations.length > 32 * 1024 * 1024 || 4 + n + stride * durations.length !== data.byteLength) throw Error("Invalid frame sizes");
  return { ...info, frame: (index: number) => new Uint8ClampedArray(data, 4 + n + stride * index, stride) };
}

/** Tag ranges include the end frame. Ping-pong skips duplicate end points. */
export function frameSequence(start: number, end: number, direction: number) {
  const frames = Array.from({ length: end - start + 1 }, (_, i) => start + i);
  if (direction === 1 || direction === 3) frames.reverse();
  return direction >= 2 ? [...frames, ...frames.slice(1, -1).reverse()] : frames;
}

export function changeVisibility(flips: number[], index: number) {
  return flips.includes(index) ? flips.filter((i) => i !== index) : [...flips, index];
}
