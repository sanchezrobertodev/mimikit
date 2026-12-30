import { parseHtml, type HtmlTarget } from "./parseHtml";

self.onmessage = ({ data }: MessageEvent<{ text: string; target: HtmlTarget }>) => {
  try {
    self.postMessage(parseHtml(data.text, data.target));
  } catch {
    self.postMessage(null);
  }
};
