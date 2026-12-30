import { parseHtml, type HtmlTarget, type ImageRequests } from "./parseHtml";

self.onmessage = ({ data }: MessageEvent<{ text: string; target: HtmlTarget; images?: Map<string, string> }>) => {
  try {
    const plan: ImageRequests = { base: null, refs: [], missing: false };
    self.postMessage({ content: parseHtml(data.text, data.target, plan, data.images), plan });
  } catch {
    self.postMessage(null);
  }
};
