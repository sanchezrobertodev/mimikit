// Every keyboard shortcut in one table. The shortcuts dialog (?), the library hint bar and the full-screen legend all
// read it. The keys themselves are handled in App.tsx (onKey), Palette.tsx, AssetBrowser.tsx, the viewers (useViewerKeys
// in Viewers.tsx and AudioView.tsx) and the star rating in Peek.tsx: when adding a binding there, add its row here and its label to locales/en/shortcuts.json.
import { t, type TKey } from "./i18n.ts";

export const isMac = typeof navigator !== "undefined" && /Mac/.test(navigator.platform);
const mod = isMac ? "⌘" : `${t("shortcuts.keys.ctrl")} `;
const shift = isMac ? "⇧" : `${t("shortcuts.keys.shift")} `;
const arrows = "↑ ↓ ← →";

const defaultPreviewKeys = { peek: " ", full: "Enter" } as const;
const swappedPreviewKeys = { peek: "Enter", full: " " } as const;
export const previewKeys = (spaceOpensFull: boolean) => spaceOpensFull ? swappedPreviewKeys : defaultPreviewKeys;
const keyCap = (key: " " | "Enter") => key === " " ? t("shortcuts.keys.space") : "↵";

export const GROUPS = ["navigate", "preview", "organize", "search"] as const;
export type Group = (typeof GROUPS)[number];
export const groupName = (g: Group) => t(`shortcuts.groups.${g}`);

export interface Shortcut {
  id: string;
  group: Group;
  /** As shown in one key cap. */
  keys: string;
  label: string;
  /** Short lowercase label for the hint bar and the full-screen legend. */
  hint?: string;
}

const rows = (preview: ReturnType<typeof previewKeys>): [id: string, group: Group, keys: string][] => [
  ["move", "navigate", arrows],
  ["parent", "navigate", isMac ? "⌥↑" : `${t("shortcuts.keys.alt")} ↑`],
  ["back", "navigate", t("shortcuts.keys.esc")],
  ["skip", "navigate", t("shortcuts.keys.tab")],
  ["help", "navigate", "?"],
  ["sidebar", "navigate", `${mod}B`],
  ["fullscreen", "navigate", isMac ? "⌃⌘F" : "F11"],

  ["peek", "preview", keyCap(preview.peek)],
  ["full", "preview", keyCap(preview.full)],
  ["full-back", "preview", t("shortcuts.keys.esc")],
  ["zoom", "preview", "+ −"],
  ["zoom-fit", "preview", `${mod}0`],
  ["seek", "preview", "J L"],

  ["favorite", "organize", "F"],
  ["rate", "organize", "1–5"],
  ["unrate", "organize", "0"],
  ["stars", "organize", "← →"],
  ["tag", "organize", "↵"],
  ["select-all", "organize", `${mod}A`],
  ["toggle", "organize", t("shortcuts.keys.modifierClick", { modifier: isMac ? "⌘" : t("shortcuts.keys.ctrl") })],
  ["range", "organize", t("shortcuts.keys.shiftClick")],
  ["range-keys", "organize", `${shift}${arrows}`],
  ["focus-keys", "organize", `${mod}${arrows}`],
  ["toggle-key", "organize", `${isMac ? "⌃" : mod}${t("shortcuts.keys.space")}`],
  ["undo", "organize", `${mod}Z`],

  ["search", "search", `${mod}K`],
  ["search-slash", "search", "/"],
  ["results", "search", "↑ ↓"],
  ["run", "search", "↵"],
  ["meaning", "search", `${shift}↵`],
  ["ask", "search", `${mod}↵`],
  ["close", "search", t("shortcuts.keys.esc")],
];

const HINTS = new Set(["move", "peek", "full", "full-back", "favorite", "rate", "unrate", "search"]);

function makeShortcuts(spaceOpensFull: boolean): Shortcut[] {
  const preview = previewKeys(spaceOpensFull);
  return rows(preview).map(([id, group, keys]) => ({
    id,
    group,
    keys,
    label: t(`shortcuts.label.${id}` as TKey, { peekKey: keyCap(preview.peek) }),
    hint: HINTS.has(id) ? t(`shortcuts.hint.${id}` as TKey) : undefined,
  }));
}

const standard = makeShortcuts(false);
const swapped = makeShortcuts(true);
export const shortcutsFor = (spaceOpensFull: boolean) => spaceOpensFull ? swapped : standard;

export const shortcut = (id: string, spaceOpensFull = false) => shortcutsFor(spaceOpensFull).find((s) => s.id === id)!;
