import { readEnvironment, renderEnvironment, type Exposure } from "./environment";

let image: ReturnType<typeof readEnvironment> | undefined;
self.onmessage = ({ data }: MessageEvent<{ buffer?: ArrayBuffer; settings: Exposure }>) => {
  if (data.buffer) image = readEnvironment(data.buffer);
  if (!image) throw Error("No environment image");
  const result = renderEnvironment(image, data.settings);
  self.postMessage(result, { transfer: [result.rgba.buffer] });
};
