import { parseData } from "./parseData";

self.onmessage = ({ data }: MessageEvent<{ ext: string; text: string }>) => {
  try {
    self.postMessage(parseData(data.text, data.ext));
  } catch {
    self.postMessage(null);
  }
};
