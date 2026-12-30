/** Little-endian RGBA floats from the bounded native decoder. */
export function readEnvironment(buffer: ArrayBuffer) {
  const view = new DataView(buffer);
  const w = view.getUint32(0, true);
  const h = view.getUint32(4, true);
  if (!w || !h || w > 1536 || h > 1024 || buffer.byteLength !== 8 + w * h * 16) throw Error("Invalid RGBA surface");
  return { w, h, pixels: new Float32Array(buffer, 8) };
}

export type Exposure = { stops: number; environment: boolean; angle: number };
const gamma = Uint8ClampedArray.from({ length: 4096 }, (_, i) => 255 * (i / 4095) ** (1 / 2.2));
const channel = (v: number) => gamma[Math.round(4095 * v / (v + 1))];

/** Ray directions for a 90° horizontal field of view. Rotating wraps the panorama horizontally. */
export function renderEnvironment(image: ReturnType<typeof readEnvironment>, settings: Exposure) {
  const { pixels, w, h } = image;
  const gain = 2 ** Math.min(10, Math.max(-10, settings.stops));
  const width = settings.environment ? 720 : w;
  const height = settings.environment ? 440 : h;
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let i = (y * width + x) * 4;
      if (settings.environment) {
        const dx = (x * 2 + 1 - width) / width;
        const dy = (y * 2 + 1 - height) / width;
        const az = Math.atan(dx) / (2 * Math.PI);
        const u = (az + settings.angle / 360 + 1.5) % 1;
        const v = Math.atan2(dy, Math.sqrt(1 + dx * dx)) / Math.PI + 0.5;
        i = (Math.floor(v * h) * w + Math.floor(u * w)) * 4;
      }
      const out = (y * width + x) * 4;
      rgba[out] = channel(pixels[i] * gain);
      rgba[out + 1] = channel(pixels[i + 1] * gain);
      rgba[out + 2] = channel(pixels[i + 2] * gain);
      rgba[out + 3] = pixels[i + 3] * 255;
    }
  }
  return { rgba, width, height };
}
