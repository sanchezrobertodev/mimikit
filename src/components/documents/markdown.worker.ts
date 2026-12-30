import { parseMarkdown } from "./parseMarkdown";

self.onmessage = ({ data }: MessageEvent<string>) => {
  try {
    self.postMessage(parseMarkdown(data));
  } catch {
    self.postMessage(null);
  }
};
