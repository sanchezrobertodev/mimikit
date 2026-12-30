import { parseCode } from "./parseCode";

self.onmessage = ({ data }: MessageEvent<{ ext: string; text: string }>) => {
  try {
    self.postMessage(parseCode(data.text, data.ext));
  } catch {
    self.postMessage(null);
  }
};
