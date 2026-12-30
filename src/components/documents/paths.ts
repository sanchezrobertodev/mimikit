/** Resolve explicit relative paths without using a URL or an OS path parser. */
export function localPath(base: string, url: string) {
  let rel: string;
  try {
    rel = decodeURIComponent(url.split(/[?#]/)[0]);
  } catch {
    return null;
  }
  if (!rel || rel.startsWith("/") || /[:\\\x00-\x1f]/.test(rel) || rel.length > 4096) return null;
  const parts = base.split("/").slice(0, -1);
  for (const part of rel.split("/")) {
    if (part === "..") {
      if (!parts.pop()) return null;
    } else if (part !== ".") {
      if (!part || /[. ]$/.test(part)) return null;
      parts.push(part);
    }
  }
  return parts.length ? parts.join("/") : null;
}

export const markdown = (ext: string) => ext === "md" || ext === "markdown";
export const isHtml = (ext: string) => ext === "html" || ext === "htm";
export const anchorOf = (title: string) => title.toLowerCase().replace(/[^\p{L}\p{N}_ -]/gu, "").trim().replace(/ +/g, "-");
