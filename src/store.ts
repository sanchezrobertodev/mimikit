import { getVersion } from "@tauri-apps/api/app";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { create } from "zustand";
import { api, errorText } from "./api";
import type { ArchiveLocation } from "./types";
import { toLab, type LabSwatch, type Swatch } from "./lib/colors";
import { applyDeltas, deltasAfter, type AssetsDelta } from "./lib/delta";
import { groupWord, noFilters, type Filters, type Looks } from "./lib/filter";
import { searchRule } from "./lib/savedViews";
import { ancestorKeys } from "./lib/folders";
import { mergePreference, type FolderEdit, type FolderPreference, type FolderState } from "./lib/folderState";
import { t, type TKey, type Vars } from "./lib/i18n";
import { latestRequest } from "./lib/latest";
import { rootChecks, startupIds, type Checks } from "./lib/startup";
import { clearWorkspace, readWorkspace, type Cursor } from "./lib/workspace";
import type { restoreVisit } from "./lib/navigation";
import { startTiming } from "./lib/timings";
import type { TaggingStatus } from "./lib/tagging";
import { markSeen, seenVersion } from "./lib/news";
import { applyTheme, loadPrefs, savePrefs, supportsTray, type AiPrefs, type GroupBy, type KindLabels, type Layout, type Prefs, type SortKey, type StartView, type Theme } from "./lib/prefs";
import type { AccentId } from "./lib/themes";
import { forgetThumbnails, refreshLinkedThumbnails, saveFontSample, thumbnailFor } from "./lib/thumbs";
import type { GalleryLocation } from "./lib/gallery";
import type { AnalysisStatus, Asset, Collection, CollectionRule, DupGroup, FolderFilter, Kind, MeaningStatus, Notes, Root, SpriteSheet, TagGroup, TagSnapshot, ViewName } from "./types";

import { filmstripOrigin } from "./lib/browsing";

export interface Toast {
  id: number;
  message: string;
  undo?: () => void | Promise<void>;
  /** Label of the `undo` button, when it does something else. */
  action?: string;
  error?: boolean;
}

interface State extends Prefs {
  /** Changes only when replaying a saved location, so folder defaults do not override it. */
  navigationReplay: number;
  galleryLocation: GalleryLocation | null;
  replay: (visit: NonNullable<ReturnType<typeof restoreVisit>>, pack: State["shown"]) => void;
  folderState: FolderState | null;
  rememberFolder: (f: FolderFilter) => Promise<FolderPreference>;
  editFolder: (f: FolderFilter, edit: FolderEdit) => Promise<FolderPreference>;
  beforeFilmstrip: Layout;
  workspaceId: string | null;
  archive: ArchiveLocation | null;
  browseZip: (assetId: number, folder?: string, revision?: string | null, focus?: number | null) => void;
  resume: Cursor | null;
  resumeScroll: { id: number; top: number } | null;
  opening: boolean;
  openingError: string | null;
  startup: Awaited<ReturnType<typeof api.startupPage>>;
  checks: Checks;
  roots: Root[];
  assets: Asset[];
  collections: Collection[];
  packRevision: number;
  /** Tag groups in their order, each with its tags. */
  tagGroups: TagGroup[];
  /** Files indexed so far, per root being scanned. */
  scanning: Record<number, number>;
  /** Last user-initiated scan. Keep its result visible even when the file list didn't change. */
  scanNotice: number | null;
  /** Only the first explicit import can prompt for a preview. Never restored at launch. */
  firstImportRoot: number | null;
  /** Roots whose folder couldn't be read on their last scan. */
  missing: Record<number, boolean>;
  view: ViewName;
  kinds: Kind[];
  folder: FolderFilter | null;
  query: string;
  filters: Filters;
  selected: Set<number>;
  activeId: number | null;
  /** Side panel with the active asset (Space). */
  peek: boolean;
  /** Full-screen view of the active asset (Enter). */
  full: boolean;
  /** The app window fills the screen (F11), not to be confused with `full`. */
  fullscreen: boolean;
  /** The window is too narrow for the full sidebar, so it shows the rail unless `narrowOpen`. */
  narrow: boolean;
  /** The full sidebar opened by hand in a narrow window; not saved. */
  narrowOpen: boolean;
  palette: boolean;
  modal: "shortcuts" | "settings" | "missing" | null;
  missingVersion: number;
  toast: Toast | null;
  /** Open collection in the Collections view. */
  colSel: number | null;
  /** A collection just made: its name field opens focused and selected, so typing names it. */
  colNaming: number | null;
  dups: DupGroup[] | null;
  /** The open duplicate group, by hash. */
  dupSel: string | null;
  /** Folder-tree nodes that are open, by folder key. */
  expanded: Set<string>;
  /** Most recently opened folders, newest first. */
  recentFolders: FolderFilter[];
  /** Saved sprite-sheet slicing by asset id, loaded on demand; null when the asset has none. */
  sheets: Record<number, SpriteSheet | null>;
  /** Every asset note, loaded with the library: the side panel edits them and `note:` searches them. */
  notes: Notes;
  /** Dominant colours by image id, loaded the first time a colour filter is used; null until then. */
  palettes: Map<number, LabSwatch[]> | null;
  /** How many images are analysed for colours and similarity, and the analysis pass the user started. */
  analysis: AnalysisStatus;
  /** Search by meaning: its download and index. */
  meaning: MeaningStatus;
  meaningReady: boolean;
  /** Suggest tags: batches out with Claude, and the last run whose results are in. */
  tagging: TaggingStatus;
  /** The assets the Suggest tags dialog is open for. */
  suggestFor: number[] | null;
  /** "Find similar" scope of the library: images like `id` within `max` bits, closest first. */
  similar: { id: number; name: string; max: number; ids: number[] } | null;
  /**
   * Search by meaning: images that show `text`, with every indexed image's score (cosine) by id. With `id`, Find
   * related: the images closest to that image (named `text`) by meaning.
   */
  meaningQuery: { text: string; id?: number; scores: ReadonlyMap<number, number> } | null;
  /** Search by meaning's scores for the `looks:` phrases being searched for, by phrase (see resolveLooks). */
  looks: Looks;
  /** A pack's members or an agent's ordered selection, plus the label for the active filter. */
  shown: { ids: number[]; by: string; packId?: number } | null;

  init: () => Promise<void>;
  reload: () => Promise<void>;
  importFolder: () => Promise<void>;
  removeRoot: (id: number) => Promise<void>;
  rescan: (id: number) => Promise<void>;
  stopScan: (id: number) => Promise<void>;
  /** Points a library folder at the place it moved to, keeping its assets' tags and collections. */
  relinkRoot: (id: number, path: string) => Promise<void>;
  setError: (e: unknown) => void;
  showToast: (message: string, undo?: Toast["undo"], action?: string) => void;
  dismissToast: () => void;
  /** Stops the toast's timer while the pointer or focus is on it; false starts it again. */
  holdToast: (hold: boolean) => void;
  /** Runs a toast's button, or with no argument the last Undo offered (Ctrl+Z, also after its toast has closed). */
  undo: (run?: Toast["undo"]) => void;
  go: (view: ViewName, extra?: Partial<Pick<State, "kinds" | "folder" | "colSel" | "dupSel" | "query">>) => void;
  setQuery: (q: string) => void;
  toggleKind: (k: Kind | "all") => void;
  setFolder: (f: FolderFilter | null) => void;
  setFilters: (f: Partial<Filters>) => void;
  /** Clears the Filters panel, type chips, folder and search. */
  clearFilters: () => void;
  setSort: (key: SortKey) => void;
  setLayout: (l: Layout) => void;
  setGroupBy: (g: GroupBy) => void;
  toggleGroup: (key: string) => void;
  setSubfolders: (on: boolean) => void;
  toggleExpanded: (key: string) => void;
  setThumbSize: (n: number) => void;
  setTheme: (t: Theme) => void;
  setAccent: (a: AccentId) => void;
  /** Saves the UI language and reloads the window in it. */
  setLanguage: (language: string) => void;
  setPixelated: (p: boolean) => void;
  setKindLabels: (l: KindLabels) => void;
  setStartView: (v: StartView) => void;
  setCloseBehavior: (value: Prefs["closeBehavior"]) => void;
  trayHidden: boolean;
  setTrayHidden: (hidden: boolean) => void;
  summonActive: boolean;
  setSummonShortcut: (binding: string) => Promise<void>;
  setCheckUpdates: (on: boolean) => void;
  setAudioLoop: (on: boolean) => void;
  setHoverSound: (on: boolean) => void;
  setAi: (ai: Partial<AiPrefs>) => void;
  /** Collapses or expands the sidebar; in a narrow window only until it widens again. */
  toggleSidebar: () => void;
  setFullscreen: (on: boolean) => void;
  /** Click selection: plain replaces, toggle adds/removes, range extends from the active item over `order`. */
  select: (id: number, mode?: "replace" | "toggle" | "range", order?: number[]) => void;
  setSelected: (ids: number[]) => void;
  setPeek: (open: boolean) => void;
  setFull: (open: boolean, assetId?: number) => void;
  setPalette: (open: boolean) => void;
  setModal: (modal: State["modal"]) => void;
  setFavorite: (ids: number[], favorite: boolean) => Promise<void>;
  addTag: (ids: number[], tag: string) => Promise<void>;
  removeTag: (ids: number[], tag: string) => Promise<void>;
  /** Renames tags in the whole library, or merges them into `to` when it exists. False if it was refused. */
  renameTags: (from: string[], to: string) => Promise<boolean>;
  /** Deletes tags from every asset; smart collections keep their searches. */
  deleteTags: (tags: string[]) => Promise<void>;
  /** A group named "New group" (numbered if taken) at the end; its id, or null if it failed. */
  newTagGroup: () => Promise<number | null>;
  renameTagGroup: (id: number, name: string) => Promise<boolean>;
  /** Its tags become ungrouped. */
  deleteTagGroup: (id: number) => Promise<void>;
  moveTagGroup: (id: number, position: number) => Promise<void>;
  /** Puts tags in a group, or with null makes them ungrouped. */
  setTagGroup: (tags: string[], group: number | null) => Promise<void>;
  setSuggestFor: (ids: number[] | null) => void;
  /** Makes Claude's suggestions of `ids` real tags: those in `tags`, or all of them. */
  acceptSuggestions: (ids: number[], tags?: string[]) => Promise<void>;
  rejectSuggestions: (ids: number[], tags?: string[]) => Promise<void>;
  /** Cancels the batches out with Claude; false when that failed (the error is shown). */
  cancelTagging: () => Promise<boolean>;
  /** 1 to 5 stars, or 0 to clear. */
  setRating: (ids: number[], rating: number) => Promise<void>;
  setNote: (id: number, note: string) => Promise<void>;
  newCollection: () => Promise<void>;
  /** Saves the current search (with its type chips and filters) as a smart collection. False if the name was refused. */
  saveSmartCollection: (name: string) => Promise<boolean>;
  /** Replaces a smart collection's search, by default with the current one. */
  setCollectionRule: (id: number, rule?: CollectionRule) => Promise<void>;
  renameCollection: (id: number, name: string) => Promise<boolean>;
  deleteCollection: (id: number) => Promise<void>;
  setInCollection: (collection: number, ids: number[], member: boolean) => Promise<void>;
  findDuplicates: (background?: boolean) => Promise<void>;
  ignoreDuplicate: (hash: string) => Promise<void>;
  trashDuplicates: (keep: number, remove: number[]) => Promise<void>;
  loadSheet: (id: number) => Promise<void>;
  saveSheet: (id: number, sheet: SpriteSheet) => Promise<void>;
  loadPalettes: () => Promise<void>;
  findSimilar: (id: number, max?: number) => Promise<void>;
  clearSimilar: () => void;
  /**
   * Images that show `text`. With `query` (the other search words), opens the library on the results, keeping the open
   * folder, type chips and filters; without, refreshes the open results.
   */
  findByMeaning: (text: string, query?: string) => Promise<void>;
  /** Find related: images close to image `id` by meaning, in the open folder, type chips and filters like findByMeaning. */
  findRelated: (id: number) => Promise<void>;
  /** Drops a search by meaning started from search that hasn't opened yet, when search closes first; true if one was. */
  dropMeaningOpening: () => boolean;
  clearMeaning: () => void;
  /**
   * The `looks:` phrases one part of the window (`by`: the library, search or agents) searches for: scores those not
   * scored yet into `looks`, which keeps only phrases some part wants, and returns the scores of `phrases`. Scores
   * nothing while search by meaning is off.
   */
  resolveLooks: (by: string, phrases: string[]) => Promise<Looks>;
  /** Opens the library on just these assets, for an agent's `show`. */
  showAssets: (ids: number[], by: string, packId?: number) => void;
}

const prefs = loadPrefs();
/** Below this width the sidebar starts as a rail, whatever the saved setting. */
const narrowQuery = typeof window !== "undefined" ? window.matchMedia("(max-width: 1099px)") : null;
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastMs = 0;
let toastSeq = 0;
/** The newest Undo a toast offered, until it runs. */
let lastUndo: Toast["undo"];
/** Undos still running. */
let undoing = 0;
/** Number of the last delta `assets` includes; -1 until the first full load. */
let seq = -1;
/** Full loads in flight. Deltas wait in `incoming` meanwhile, and the load's `seq` says which of them it already has. */
let loading = 0;
let incoming: AssetsDelta[] = [];
/** A full load failed. Until one succeeds (`seq` >= 0), each new delta retries it. */
let loadFailed = false;
/** The last note save; each one waits for the one before. */
let noteSaves: Promise<unknown> = Promise.resolve();
/** Colours reported while the palettes load, applied on top of what the load returns. */
let paletteBacklog: [number, Swatch[]][] | null = null;
/** "Find similar": answers to superseded (slider drags) or cancelled requests are dropped; re-asked as analysis goes on. */
const similarAsk = latestRequest<{ id: number; max: number }>(2000);
const duplicateAsk = latestRequest<void>(0);
/** Search by meaning (its text, or Find related's image id), the same way: re-asked as the index grows. */
const meaningAsk = latestRequest<string | number>(2000);
/**
 * The other search words of a search by meaning the user just started, until its results open. Whichever answer
 * lands first opens them: a re-ask as the index grows can supersede the user's request while the model loads.
 */
let meaningOpening: string | null = null;
const noMeaning = () => {
  meaningAsk.cancel();
  meaningOpening = null;
  return { meaningQuery: null };
};
/** Scores by image id, from meaning_scores' pairs of id (i32) and score (f32). */
export const scoresOf = (buf: ArrayBuffer) => {
  const view = new DataView(buf);
  const scores = new Map<number, number>();
  for (let i = 0; i + 8 <= buf.byteLength; i += 8) scores.set(view.getInt32(i, true), view.getFloat32(i + 4, true));
  return scores;
};
/** The `looks:` phrases each part of the window searches for (resolveLooks). */
const looksWanted = new Map<string, string[]>();
const wantedLooks = () => new Set([...looksWanted.values()].flat());
/** `looks:` phrases being scored. Replaced when the scores go stale, so answers already on their way aren't kept. */
let looksAsked = new Map<string, Promise<Map<number, number>>>();
/** `looks:` phrases are scored again as the index grows, at most every 2 s, like search by meaning (meaningAsk). */
let looksAgain: ReturnType<typeof setTimeout> | null = null;
/** Ends "Find similar" and search by meaning, including a request still on its way, and an agent's `show`. */
const noSimilar = () => {
  similarAsk.cancel();
  return { similar: null, shown: null, galleryLocation: null, ...noMeaning() };
};

export const useStore = create<State>((set, get, store) => {
  // An immediate Stop must reach the queue after the asynchronous rescan command.
  const enqueuing = new Map<number, Promise<void>>();
  let adding = 0;
  const persist = () => {
    const { theme, accent, language, sort, layout, thumbSize, pixelated, kindLabels, startView, closeBehavior, summonShortcut, recentFolders, groupBy, collapsedGroups, subfolders, checkUpdates, audioLoop, hoverSound, sidebar, ai } = get();
    savePrefs({ theme, accent, language, sort, layout, thumbSize, pixelated, kindLabels, startView, closeBehavior, summonShortcut, recentFolders, groupBy, collapsedGroups, subfolders, checkUpdates, audioLoop, hoverSound, sidebar, ai });
  };
  narrowQuery?.addEventListener("change", (e) => set({ narrow: e.matches, narrowOpen: false }));
  // Every way of opening a folder updates the recent list, so it is saved here rather than by each one.
  store.subscribe((s, prev) => s.recentFolders !== prev.recentFolders && persist());
  const patchAssets = (ids: number[], f: (a: Asset) => Asset) => {
    const s = new Set(ids);
    set((st) => ({ assets: st.assets.map((a) => (s.has(a.id) ? f(a) : a)) }));
  };
  /** Runs a backend write; on failure shows the error and reloads, undoing any optimistic change. */
  const write = async (fn: () => Promise<unknown>) => {
    try {
      await fn();
      return true;
    } catch (e) {
      get().setError(e);
      await get().reload();
      return false;
    }
  };
  /** Collections and tag groups again, after a tag change: renaming a tag edits the smart collections that name it. */
  const refreshTags = async () => {
    const [collections, tagGroups] = await Promise.all([api.listCollections(), api.tagGroups()]);
    set({ collections, tagGroups });
  };
  /** A tag change's Undo: puts back what its snapshot saved. Changed assets come back as deltas. */
  const restoreTags = (snapshot: TagSnapshot) => async () => {
    await api.restoreTags(snapshot);
    await refreshTags();
  };
  /** Runs a tag change and offers its Undo; on failure shows the error and reloads. */
  const tagChange = async (run: () => Promise<TagSnapshot>, message: () => string) => {
    try {
      const snapshot = await run();
      await refreshTags();
      get().showToast(message(), restoreTags(snapshot));
      return true;
    } catch (e) {
      get().setError(e);
      await get().reload();
      return false;
    }
  };
  // A slow, offline root must not delay loading the library. Ignore responses
  // that predate an edit or a newer snapshot.
  let folderRevision = 0;
  let loadedFolderRevision = 0;
  const refreshFolders = async () => {
    const revision = ++folderRevision;
    try {
      const state = await api.folderState();
      if (revision === folderRevision) {
        loadedFolderRevision = revision;
        set({ folderState: state });
      }
    } catch (error) {
      if (revision === folderRevision) get().setError(error);
    }
  };
  /** Side effects of opening a folder: the tree expands down to it and it joins the recent list. */
  const folderState = (f: FolderFilter | null | undefined): Partial<State> => {
    if (!f) return {};
    const { expanded, recentFolders } = get();
    const same = (x: FolderFilter) => x.rootId === f.rootId && x.path === f.path;
    return {
      expanded: new Set([...expanded, ...ancestorKeys(f).slice(0, -1)]),
      recentFolders: [f, ...recentFolders.filter((x) => !same(x))].slice(0, 6),
    };
  };
  /** Scores a `looks:` phrase once, however many ask; `looks` keeps the answer while some part of the window wants it. */
  const askLook = (phrase: string) => {
    const asked = looksAsked;
    const had = asked.get(phrase);
    if (had) return had;
    const run = api.meaningScores(phrase).then(scoresOf);
    asked.set(phrase, run);
    run.then(
      (scores) => {
        if (asked !== looksAsked) return;
        asked.delete(phrase);
        const wanted = wantedLooks();
        set((s) => ({ looks: new Map([...s.looks, [phrase, scores] as const].filter(([p]) => wanted.has(p))) }));
      },
      () => asked.delete(phrase),
    );
    return run;
  };
  const nameOf = (id: number) => get().assets.find((a) => a.id === id)?.name ?? t("store.unnamedAsset");
  /** A message about `ids`: `one` names the asset, `many` counts them. */
  const about = (ids: number[], one: TKey, many: TKey, vars?: Vars) =>
    ids.length === 1 ? t(one, { ...vars, name: nameOf(ids[0]) }) : t(many, { ...vars, count: ids.length });
  /** The current search as a smart-collection rule. Type chips become type: words, unless the query names types itself. */
  const currentRule = (): CollectionRule => searchRule(get());
  /** Forgets selection, the active asset, duplicate entries and cached slicings for assets that are gone. */
  const keepOnly = (s: State, has: (id: number) => boolean): Partial<State> => {
    const kept = s.activeId === null || has(s.activeId);
    return {
      selected: new Set([...s.selected].filter(has)),
      activeId: kept ? s.activeId : null,
      // Left open with nothing to show, the panel or full screen would pop up on the next click.
      peek: kept && s.peek,
      full: kept && s.full,
      dups: s.dups?.map((g) => ({ ...g, ids: g.ids.filter(has) })).filter((g) => g.ids.length > 1) ?? null,
      // SQLite can reuse a deleted asset's id, so a removed asset's slicing must not stick to a new one.
      sheets: Object.fromEntries(Object.entries(s.sheets).filter(([id]) => has(Number(id)))),
      notes: Object.fromEntries(Object.entries(s.notes).filter(([id]) => has(Number(id)))),
      palettes: s.palettes && new Map([...s.palettes].filter(([id]) => has(id))),
    };
  };
  /**
   * Patches `assets` with the deltas received so far, or reloads everything if one went missing or the first load
   * failed. True if it patched.
   */
  const applyIncoming = () => {
    if (loading || parked) return false;
    if (discardedThrough > seq) {
      discardedThrough = -1;
      void get().reload();
      return false;
    }
    if (seq < 0) {
      // Before the first load, deltas wait for it. A failed load clears `incoming`, so it doesn't retry itself forever.
      if (loadFailed && incoming.length) void get().reload();
      return false;
    }
    const next = deltasAfter(seq, incoming);
    if (!next) {
      void get().reload();
      return false;
    }
    incoming = [];
    if (!next.length) return false;
    seq = next[next.length - 1].seq;
    refreshLinkedThumbnails();
    set((s) => {
      const { assets, gone, changed } = applyDeltas(s.assets, next);
      const out: Partial<State> = gone.size ? { assets, ...keepOnly(s, (id) => !gone.has(id)) } : { assets };
      // A file's new version has no colours until it's analysed again, which with "keep analysed" off may be never.
      const palettes = out.palettes ?? s.palettes;
      if (changed.size && palettes) out.palettes = new Map([...palettes].filter(([id]) => !changed.has(id)));
      return out;
    });
    return true;
  };
  // A scan sends a delta per batch: apply the first right away, then at most once a second, or less often when an
  // update takes long to render (big libraries: every update re-sorts the whole list), so the UI stays responsive.
  let last = 0;
  let gap = 1000;
  let frameGeneration = 0;
  let parked = false;
  let deferredRows = 0;
  let discardedThrough = -1;
  let resumeChanges: (() => void) | undefined;
  // A gap requires a snapshot. Keep viewers and agents paused until it lands.
  const finishRestore = () => {
    if (parked || loading || !get().trayHidden) return;
    set({ trayHidden: false });
    resumeChanges?.();
    resumeChanges = undefined;
  };
  let queued: ReturnType<typeof setTimeout> | null = null;
  const flush = () => {
    if (queued || get().trayHidden) return;
    const wait = last + gap - Date.now();
    if (wait > 0) {
      queued = setTimeout(() => {
        queued = null;
        flush();
      }, wait);
      return;
    }
    last = Date.now();
    const start = performance.now();
    if (!applyIncoming()) return;
    // Two frames later the update has rendered; wait at least 4x that long before the next one.
    const generation = frameGeneration;
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (generation === frameGeneration) gap = Math.max(1000, 4 * (performance.now() - start));
    }));
  };

  return {
    ...prefs,
    trayHidden: false,
    setTrayHidden: (trayHidden) => {
      if (parked === trayHidden) return;
      parked = trayHidden;
      // A throttled animation frame is not a measure of foreground rendering cost.
      frameGeneration++;
      last = 0;
      gap = 1000;
      if (queued) clearTimeout(queued);
      queued = null;
      deferredRows = 0;
      if (trayHidden) set({ trayHidden });
      else {
        applyIncoming();
        finishRestore();
      }
    },
    summonActive: false,
    navigationReplay: 0,
    galleryLocation: null,
    replay: (visit, pack) => set((s) => ({
      ...noSimilar(), ...visit, ...folderState(visit.folder),
      shown: pack, selected: new Set(), activeId: null, resumeScroll: null, full: false, palette: false,
      navigationReplay: s.navigationReplay + 1,
    })),
    folderState: null,
    rememberFolder: (f) => get().editFolder(f, { type: "remember" }),
    editFolder: async (f, edit) => {
      const revision = loadedFolderRevision;
      const updated = await api.updateFolder(f, edit);
      // A watcher or reload may have moved this or another folder during
      // the edit. Neither the edit reply nor an overlapping read is enough.
      const state = get().folderState;
      if (!state) await refreshFolders();
      else if (revision !== folderRevision) void refreshFolders();
      else set({ folderState: mergePreference(state, updated, edit) });
      return updated;
    },
    beforeFilmstrip: "grid",
    workspaceId: null,
    archive: null,
    browseZip: (assetId, folder = "", revision = null, focus = null) =>
      set({ archive: { assetId, folder, revision, focus, offset: 0 } }),
    resume: null,
    resumeScroll: null,
    opening: true,
    openingError: null,
    startup: null,
    checks: {},
    roots: [],
    assets: [],
    collections: [],
    packRevision: 0,
    tagGroups: [],
    scanning: {},
    scanNotice: null,
    firstImportRoot: null,
    missing: {},
    view: prefs.startView === "resume" ? "library" : prefs.startView,
    kinds: [],
    folder: null,
    query: "",
    filters: noFilters,
    selected: new Set(),
    activeId: null,
    peek: false,
    full: false,
    fullscreen: false,
    narrow: !!narrowQuery?.matches,
    narrowOpen: false,
    palette: false,
    modal: null,
    missingVersion: 0,
    toast: null,
    sheets: {},
    notes: {},
    palettes: null,
    analysis: { done: 0, total: 0, running: false, paused: false, keep: false },
    meaning: { done: 0, total: 0, running: false, paused: false, on: false, installed: false, download: null, error: null, files: [], vcRuntime: true, downloaded: 0, model: "" },
    tagging: { assets: 0, requests: 0, finished: 0, canceling: false, error: null, last: null },
    suggestFor: null,
    similar: null,
    meaningQuery: null,
    looks: new Map(),
    meaningReady: false,
    shown: null,
    colSel: null,
    colNaming: null,
    dups: null,
    dupSel: null,
    expanded: new Set(),

    init: async () => {
      if (supportsTray && get().summonShortcut) void get().setSummonShortcut(get().summonShortcut).catch(get().setError);
      await api.onAssetsDelta((d) => {
        // Keep the native watcher running. Small bursts cost one UI update on return.
        // For a large import remember only the revision a fresh snapshot must cover.
        if (get().trayHidden) {
          deferredRows += Math.max(1, d.removed.length + d.upserted.length);
          if (deferredRows > 2048) {
            for (const item of incoming) discardedThrough = Math.max(discardedThrough, item.seq);
            discardedThrough = Math.max(discardedThrough, d.seq);
            incoming = [];
            return;
          }
        }
        incoming.push(d);
        flush();
      });
      await api.onFoldersChanged(() => void refreshFolders());
      await api.onScanProgress((p) =>
        set((s) => {
          // A fast add can emit before addRoot returns. Ignore late workers for removed roots.
          const id = p.rootId;
          if (!adding && !s.opening && !s.roots.some(r => r.id === id)) return s;
          const active = !p.done || p.status === "pending";
          const phase = active && p.done ? "queued" : p.phase;
          const count = active && p.done ? 0 : p.count;
          const previous = s.checks[id];
          if (active && previous?.status === "pending" && previous.phase === phase && s.scanning[id] === count) return s;
          const scanning = { ...s.scanning };
          if (active) scanning[id] = count;
          else delete scanning[id];
          if (active && previous?.status === "pending" && previous.phase === phase) return { scanning };
          const check = active ? { status: p.status, phase, stopping: previous?.stopping } : { status: p.status, phase, count };
          return { scanning, checks: { ...s.checks, [id]: check },
            missing: s.missing[id] === p.missing ? s.missing : { ...s.missing, [id]: p.missing } };
        }),
      );
      await api.onImageFeatures((colors) => {
        // Images analysed since can match the open "Find similar"; its results were a snapshot.
        similarAsk.again(({ id, max }) => void get().findSimilar(id, max));
        if (paletteBacklog) paletteBacklog.push(...colors);
        set((s) => {
          if (!s.palettes || paletteBacklog) return {};
          const palettes = new Map(s.palettes);
          for (const [id, c] of colors) palettes.set(id, toLab(c));
          return { palettes };
        });
      });
      await api.onAnalysisStatus((analysis) => set({ analysis }));
      api.analysisStatus().then((analysis) => set({ analysis }), get().setError);
      await api.onMeaningStatus((meaning) => {
        // Turned off: its results would go stale and every re-ask fail. Images indexed since can match the open search.
        if (!meaning.on && get().meaningQuery) set(noMeaning());
        else if (meaning.on && meaning.done !== get().meaning.done)
          meaningAsk.again((q) => {
            if (meaningOpening === null) void (typeof q === "number" ? get().findRelated(q) : get().findByMeaning(q));
          });
        // `looks:` scores too: dropped when it's turned off, asked again as the index grows (keeping the old ones meanwhile).
        if (!meaning.on) {
          looksAsked = new Map();
          if (get().looks.size) set({ looks: new Map() });
        } else if (meaning.done !== get().meaning.done && !looksAgain)
          looksAgain = setTimeout(() => {
            looksAgain = null;
            looksAsked = new Map();
            if (get().meaning.on) for (const p of wantedLooks()) askLook(p).catch(() => {});
          }, 2000);
        set({ meaning, meaningReady: true });
      });
      api.meaningStatus().then(
        (meaning) => { if (!get().meaningReady) set({ meaning, meaningReady: true }); },
        (error) => { set({ meaningReady: true }); get().setError(error); },
      );
      await api.onMeaningPreview((p) => {
        // The backend's version of the file wins, in case the list here hasn't caught up; the drawing only reads these fields.
        const a = { ...get().assets.find((x) => x.id === p.id), ...p, cacheStamp: p.mtime } as Asset;
        void (a.kind === "font" ? saveFontSample(a) : thumbnailFor(a)).finally(() => api.meaningDrawn(a.id).catch(() => {}));
      });
      api.meaningWindow().catch(get().setError);
      await api.onTaggingStatus((tagging) => set({ tagging }));
      api.taggingStatus().then((tagging) => set({ tagging }), get().setError);
      api
        .restoreResult()
        .then((r) => r && get().showToast(t("store.restored")), get().setError);
      let pending: ReturnType<typeof setTimeout> | null = null;
      let metadata = false;
      const changed = (visibilityChanged: boolean) => {
        // A burst can include both ordinary edits and a missing record returning.
        metadata ||= visibilityChanged;
        duplicateAsk.cancel();
        if (pending) clearTimeout(pending);
        if (get().trayHidden) {
          resumeChanges = () => changed(false);
          return;
        }
        pending = setTimeout(async () => {
          if (get().trayHidden) {
            resumeChanges = () => changed(false);
            return;
          }
          applyIncoming();
          if (get().folderState?.folders.length) void refreshFolders();
          if (metadata) {
            metadata = false;
            if (seq >= 0) set((s) => ({ missingVersion: s.missingVersion + 1 }));
            try {
              // A previously missing asset can return with notes and collection memberships.
              const [collections, notes] = await Promise.all([api.listCollections(), api.listNotes()]);
              set({ collections, notes });
            } catch (e) {
              get().setError(e);
            }
          }
          await get().findDuplicates(true);
        }, 150);
      };
      await api.onAssetsChanged(changed);
      await get().reload();
      // A first run has nothing new to announce: Home's "updated" note starts from this version.
      if (seq >= 0 && !get().roots.length && seenVersion() === null) getVersion().then(markSeen, () => {});
      void get().findDuplicates(true);
    },

    reload: async () => {
      loading++;
      const initial = get().opening;
      const previous = get().checks;
      try {
        // Keep the partial page separate. Searches, totals and agents only ever see
        // a complete snapshot. Deltas stay queued until that snapshot takes over.
        const [roots, page] = await Promise.all([api.listRoots(), get().opening
          ? api.startupPage(startupIds()).catch(() => null) : null]);
        if (page && get().opening) {
          set((s) => ({ roots, startup: page, ...rootChecks(roots, previous, s.checks, s.scanning) }));
        }
        const [snapshot, collections, notes, tagGroups, workspaceId] = await Promise.all([
          api.listAssets(), api.listCollections(), api.listNotes(), api.tagGroups(),
          initial && get().startView === "resume" ? api.workspaceId().catch(() => null) : null,
        ]);
        // Don't hand off to a snapshot already known to have missed a change.
        const list = initial && !deltasAfter(snapshot.seq, incoming) ? await api.listAssets() : snapshot;
        if (page && list.seq < page.seq) throw Error("Library revision moved backwards");
        seq = list.seq;
        if (!initial) refreshLinkedThumbnails();
        loadFailed = false;
        // The preview can have one selection. Don't build a full ID index for it.
        let ids: Set<number> | Map<number, Asset> | undefined;
        const current = get();
        const has = (id: number) => {
          if (page) {
            const saved = page.assets.find((a) => a.id === id);
            return !!saved && list.assets.some((a) => a.id === id && a.path === saved.path && a.rootId === saved.rootId);
          }
          if (!ids && current.trayHidden) {
            // A discarded delta may have removed and reused any cached ID, including
            // sheets and palettes for files that are no longer selected.
            const byId = new Map<number, Asset>();
            for (const asset of list.assets) byId.set(asset.id, asset);
            for (const old of current.assets) {
              const next = byId.get(old.id);
              if (next && (old.rootId !== next.rootId || old.path !== next.path)) byId.delete(old.id);
            }
            ids = byId;
          }
          if (!ids) {
            ids = new Set<number>();
            for (const asset of list.assets) ids.add(asset.id);
          }
          return ids.has(id);
        };
        // A deliberate click on the saved page takes precedence over last session.
        const restored = workspaceId && get().activeId === null
          ? readWorkspace(workspaceId, list.assets, roots, collections) : null;
        set((s) => ({
          roots,
          opening: false,
          openingError: null,
          startup: null,
          // A startup scan may have finished before onAssetsChanged was registered.
          missingVersion: s.missingVersion + 1,
          // A backup restore can bring other folders back.
          recentFolders: s.recentFolders.filter((f) => roots.some((r) => r.id === f.rootId)),
          ...rootChecks(roots, previous, s.checks, s.scanning),
          assets: list.assets,
          collections,
          tagGroups,
          colSel: collections.some((c) => c.id === s.colSel) ? s.colSel : (collections[0]?.id ?? null),
          ...keepOnly(s, has),
          notes,
          ...(initial ? { workspaceId } : {}),
          ...restored,
          ...folderState(restored?.folder),
        }));
      } catch (e) {
        // Keeping a gap would retry the failing load at once, forever. The next delta finds the gap (or no load) and retries.
        incoming = [];
        discardedThrough = -1;
        loadFailed = true;
        if (get().trayHidden) set({ activeId: null, selected: new Set(), peek: false, full: false });
        if (get().opening) set({ startup: null, openingError: errorText(e), selected: new Set(), activeId: null });
        else get().setError(e);
      } finally {
        loading--;
      }
      // Deltas that arrived during the load, minus the ones it already had.
      applyIncoming();
      finishRestore();
      if (initial && seq >= 0 && !loadFailed) startTiming("startup.ready", 0)?.(true);
      if (!loadFailed) void refreshFolders();
    },

    importFolder: async () => {
      const path = await api.pickFolder();
      if (!path) return;
      adding++;
      try {
        const root = await api.addRoot(path);
        const folder = { rootId: root.id, path: "" };
        set((s) => ({
          roots: [...s.roots, root],
          scanNotice: root.id,
          ...(s.checks[root.id] ? {} : {
            checks: { ...s.checks, [root.id]: { status: "pending", phase: "queued" } },
            scanning: { ...s.scanning, [root.id]: 0 },
          }),
          firstImportRoot: s.roots.length ? null : root.id,
          view: "library", folder, ...noSimilar(), ...folderState(folder),
        }));
      } catch (e) {
        get().setError(e);
      } finally {
        adding--;
      }
    },
    removeRoot: async (id) => {
      const root = get().roots.find((r) => r.id === id);
      if (!(await write(() => api.removeRoot(id)))) return;
      duplicateAsk.cancel();
      set((s) => {
        const scanning = { ...s.scanning };
        delete scanning[id];
        return { scanning, scanNotice: s.scanNotice === id ? null : s.scanNotice,
          folder: s.folder?.rootId === id ? null : s.folder, recentFolders: s.recentFolders.filter((f) => f.rootId !== id) };
      });
      await get().reload();
      void get().findDuplicates();
      if (root) get().showToast(t("store.rootRemoved", { path: root.path }));
    },
    rescan: async (id) => {
      if (id in get().scanning || enqueuing.has(id)) return;
      const { checks, scanNotice } = get();
      const task = Promise.resolve().then(() => api.rescan(id));
      enqueuing.set(id, task);
      set((s) => ({ scanNotice: id, scanning: { ...s.scanning, [id]: 0 },
        checks: { ...s.checks, [id]: { status: "pending", phase: "queued", enqueuing: true } } }));
      try {
        await task;
        // A snapshot that began during enqueue may still describe the previous scan.
        set((s) => s.checks[id]?.enqueuing
          ? { checks: { ...s.checks, [id]: { ...s.checks[id], enqueuing: false } } } : s);
      } catch (error) {
        set((s) => {
          if (!s.checks[id]?.enqueuing) return s;
          const scanning = { ...s.scanning };
          delete scanning[id];
          const restored = { ...s.checks };
          if (checks[id]) restored[id] = checks[id];
          else delete restored[id];
          return { scanning, checks: restored, scanNotice: s.scanNotice === id ? scanNotice : s.scanNotice };
        });
        get().setError(error);
      } finally {
        enqueuing.delete(id);
      }
    },
    stopScan: async (id) => {
      if (!(id in get().scanning) || get().checks[id]?.stopping) return;
      set((s) => ({ scanNotice: id,
        checks: { ...s.checks, [id]: { ...s.checks[id], status: "pending", stopping: true } } }));
      const queued = enqueuing.get(id);
      if (queued) await queued.catch(() => {});
      if (!get().checks[id]?.stopping) return;
      try {
        await api.cancelScan(id);
      } catch (error) {
        set((s) => s.checks[id]?.stopping
          ? { checks: { ...s.checks, [id]: { ...s.checks[id], stopping: false } } } : s);
        get().setError(error);
      }
    },
    relinkRoot: async (id, path) => {
      // Before the call: a small folder's scan can finish (and clear this) before the call returns.
      set((s) => ({ scanning: { ...s.scanning, [id]: 0 } }));
      if (!(await write(() => api.relinkRoot(id, path)))) {
        set((s) => {
          const scanning = { ...s.scanning };
          delete scanning[id];
          return { scanning };
        });
        return;
      }
      // Asset paths come from the root's path, so reload them before the rescan's changes arrive, and retry the
      // thumbnails that failed while the folder was unreachable.
      forgetThumbnails();
      await get().reload();
      void get().findDuplicates();
      get().showToast(t("store.relinked", { path }));
    },

    setError: (e) => {
      set({ toast: { id: ++toastSeq, message: errorText(e), error: true } });
      toastMs = 8000;
      get().holdToast(false);
    },
    showToast: (message, undo, action) => {
      set({ toast: { id: ++toastSeq, message, undo, action } });
      // An undo's own toast offers to redo it, and Ctrl+Z mustn't pick that up.
      // shortcut: a change saved while an undo is still running isn't offered to Ctrl+Z either; fine while undos take milliseconds.
      if (undo && !action && !undoing) lastUndo = undo;
      toastMs = 4500;
      get().holdToast(false);
    },
    dismissToast: () => set({ toast: null }),
    holdToast: (hold) => {
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = hold || !get().toast ? null : setTimeout(() => get().dismissToast(), toastMs);
    },
    undo: (run = lastUndo) => {
      // Once only: undoing a deleted collection twice would bring back two copies.
      if (run === lastUndo) lastUndo = undefined;
      if (!run) return;
      get().dismissToast();
      undoing++;
      Promise.resolve().then(run).catch(get().setError).finally(() => undoing--);
    },

    go: (view, extra = {}) => set({ view, full: false, palette: false, ...noSimilar(), ...extra, ...folderState(extra.folder) }),
    setQuery: (query) => set({ query }),
    toggleKind: (k) =>
      set((s) => ({ kinds: k === "all" ? [] : s.kinds.includes(k) ? s.kinds.filter((x) => x !== k) : [...s.kinds, k] })),
    setFolder: (folder) => set({ folder, ...noSimilar(), ...folderState(folder) }),
    setFilters: (f) => set((s) => ({ filters: { ...s.filters, ...f } })),
    clearFilters: () => set({ filters: noFilters, kinds: [], folder: null, query: "", ...noSimilar() }),
    setSort: (key) => {
      set((s) => ({ sort: { key, desc: s.sort.key === key ? !s.sort.desc : key === "mtime" || key === "size" } }));
      persist();
    },
    setLayout: (layout) => {
      set((s) => ({
        layout,
        beforeFilmstrip: layout === "filmstrip" ? filmstripOrigin(s.layout, s.beforeFilmstrip) : s.beforeFilmstrip,
        peek: layout === "filmstrip" || s.layout === "filmstrip" ? false : s.peek,
      }));
      persist();
    },
    setGroupBy: (groupBy) => {
      set({ groupBy });
      persist();
    },
    toggleGroup: (key) => {
      set(({ collapsedGroups: keys }) => ({
        collapsedGroups: keys.includes(key) ? keys.filter((k) => k !== key) : [...keys.slice(-511), key],
      }));
      persist();
    },
    setSubfolders: (subfolders) => {
      set({ subfolders });
      persist();
    },
    toggleExpanded: (key) =>
      set((s) => {
        const expanded = new Set(s.expanded);
        if (expanded.has(key)) expanded.delete(key);
        else expanded.add(key);
        return { expanded };
      }),
    setThumbSize: (thumbSize) => {
      set({ thumbSize });
      persist();
    },
    setTheme: (theme) => {
      applyTheme(theme, get().accent);
      set({ theme });
      persist();
    },
    setAccent: (accent) => {
      applyTheme(get().theme, accent);
      set({ accent });
      persist();
    },
    setLanguage: (language) => {
      set({ language });
      persist();
      location.reload();
    },
    setPixelated: (pixelated) => {
      set({ pixelated });
      persist();
    },
    setKindLabels: (kindLabels) => {
      set({ kindLabels });
      persist();
    },
    setStartView: (startView) => {
      set({ startView, workspaceId: null, resume: null, resumeScroll: null });
      persist();
      if (startView !== "resume") clearWorkspace();
      else void api.workspaceId().then((workspaceId) => {
        if (get().startView === "resume") set({ workspaceId });
      }, get().setError);
    },
    setCloseBehavior: (closeBehavior) => {
      set({ closeBehavior });
      persist();
    },
    setSummonShortcut: async (binding) => {
      const shortcut = binding.split("+").map((part) => part.trim()).join("+");
      try {
        await api.setSummonShortcut(shortcut);
      } catch (e) {
        if (e === "invalid_shortcut") throw new Error(t("settings.summon.invalid"));
        if (e === "shortcut_unavailable") throw new Error(t("settings.summon.unavailable", { shortcut }));
        throw e;
      }
      const changed = get().summonShortcut !== shortcut;
      set({ summonShortcut: shortcut, summonActive: !!shortcut });
      if (changed) persist();
    },
    setCheckUpdates: (checkUpdates) => {
      set({ checkUpdates });
      persist();
    },
    setAudioLoop: (audioLoop) => {
      set({ audioLoop });
      persist();
    },
    setHoverSound: (hoverSound) => {
      set({ hoverSound });
      persist();
    },
    setAi: (ai) => {
      set((s) => ({ ai: { ...s.ai, ...ai } }));
      persist();
    },
    toggleSidebar: () => {
      const { narrow, narrowOpen, sidebar } = get();
      if (narrow) return set({ narrowOpen: !narrowOpen });
      set({ sidebar: sidebar === "collapsed" ? "expanded" : "collapsed" });
      persist();
    },
    setFullscreen: (fullscreen) => {
      set({ fullscreen });
      getCurrentWindow()
        .setFullscreen(fullscreen)
        .catch((e) => {
          set({ fullscreen: !fullscreen });
          get().setError(e);
        });
    },

    // On a failed read the entry stays unknown, so a guess never overwrites a saved slicing.
    loadSheet: async (id) => {
      try {
        const sheet = await api.getSpriteSheet(id);
        set((st) => ({ sheets: { ...st.sheets, [id]: sheet } }));
      } catch (e) {
        get().setError(e);
      }
    },
    saveSheet: async (id, sheet) => {
      set((st) => ({ sheets: { ...st.sheets, [id]: sheet } }));
      try {
        await api.setSpriteSheet(id, sheet);
      } catch (e) {
        get().setError(e);
      }
    },

    loadPalettes: async () => {
      if (get().palettes || paletteBacklog) return;
      paletteBacklog = [];
      try {
        const rows = await api.imageColors();
        const palettes = new Map(rows.map(([id, c]) => [id, toLab(c)]));
        for (const [id, c] of paletteBacklog) palettes.set(id, toLab(c));
        set({ palettes });
      } catch (e) {
        get().setError(e);
      } finally {
        paletteBacklog = null;
      }
    },
    findSimilar: async (id, max = 10) => {
      const current = similarAsk.start({ id, max });
      try {
        const ids = await api.findSimilar(id, max);
        if (!current()) return;
        // A new image opens the library on its results; a new slider position or a refresh keeps the view as it is.
        const nav = get().similar?.id === id ? {} : { view: "library" as const, full: false, palette: false, query: "", kinds: [], folder: null };
        set({ ...nav, similar: { id, name: nameOf(id), max, ids }, shown: null, ...noMeaning() });
      } catch (e) {
        if (!current()) return;
        similarAsk.cancel(); // or every analysis batch would ask again and show the same error
        get().setError(e);
      }
    },
    clearSimilar: () => set(noSimilar()),
    findByMeaning: async (text, query) => {
      if (query !== undefined) meaningOpening = query;
      const current = meaningAsk.start(text);
      try {
        const scores = scoresOf(await api.meaningScores(text));
        if (!current()) return;
        const s = get();
        const opening = meaningOpening;
        meaningOpening = null;
        // From the library or favorites, the open folder, type chips and filters narrow the results.
        const nav =
          opening === null
            ? {}
            : { ...(s.view === "library" || s.view === "favorites" ? {} : { view: "library" as const, folder: null, kinds: [] }), full: false, palette: false, query: opening };
        similarAsk.cancel();
        set({ ...nav, meaningQuery: { text, scores }, similar: null, shown: null });
      } catch (e) {
        if (!current()) return;
        meaningOpening = null;
        meaningAsk.cancel(); // or every indexed batch would ask again and show the same error
        get().setError(e);
      }
    },
    findRelated: async (id) => {
      meaningOpening = null;
      const current = meaningAsk.start(id);
      try {
        const scores = scoresOf(await api.meaningRelated(id));
        if (!current()) return;
        // A new image opens its results, keeping the open folder, type chips and filters in the library or favorites; a
        // refresh as the index grows keeps the view as it is.
        const s = get();
        const nav =
          s.meaningQuery?.id === id
            ? {}
            : { ...(s.view === "library" || s.view === "favorites" ? {} : { view: "library" as const, folder: null, kinds: [] }), full: false, palette: false, query: "" };
        similarAsk.cancel();
        set({ ...nav, meaningQuery: { text: nameOf(id), id, scores }, similar: null, shown: null });
      } catch (e) {
        if (!current()) return;
        meaningAsk.cancel(); // or every indexed batch would ask again and show the same error
        get().setError(e);
      }
    },
    dropMeaningOpening: () => {
      if (meaningOpening === null) return false;
      meaningOpening = null;
      // The answer on its way is dropped; results already on screen keep growing with the index.
      const open = get().meaningQuery;
      if (open) meaningAsk.start(open.id ?? open.text);
      else meaningAsk.cancel();
      return true;
    },
    clearMeaning: () => set(noMeaning()),
    resolveLooks: async (by, phrases) => {
      looksWanted.set(by, phrases);
      const { meaning, looks } = get();
      if (!meaning.on || !meaning.installed || !phrases.length) return new Map();
      const scores = await Promise.all(phrases.map((p) => looks.get(p) ?? askLook(p)));
      return new Map(phrases.map((p, i) => [p, scores[i]]));
    },
    showAssets: (ids, by, packId) =>
      set({ ...noSimilar(), view: "library", full: false, palette: false, query: "", kinds: [], folder: null, filters: noFilters, shown: { ids, by, packId } }),

    select: (id, mode = "replace", order = []) =>
      set((s) => {
        if (mode === "toggle") {
          const selected = new Set(s.selected);
          if (selected.has(id)) selected.delete(id);
          else selected.add(id);
          return { selected, activeId: id };
        }
        if (mode === "range" && s.activeId !== null) {
          const a = order.indexOf(s.activeId);
          const b = order.indexOf(id);
          if (a >= 0 && b >= 0) {
            const [lo, hi] = a < b ? [a, b] : [b, a];
            return { selected: new Set(order.slice(lo, hi + 1)) };
          }
        }
        return { selected: new Set([id]), activeId: id, view: s.startup ? "library" : s.view };
      }),
    setSelected: (ids) => set({ selected: new Set(ids) }),
    setPeek: (peek) => set((s) => ({ peek: peek && s.activeId !== null, full: peek && s.full })),
    setFull: (full, assetId) => set((s) => {
      const activeId = assetId ?? s.activeId;
      return { activeId, full: full && activeId !== null, peek: s.peek || full };
    }),
    setPalette: (palette) => set({ palette }),
    setModal: (modal) => set({ modal, palette: false }),

    setFavorite: async (selection, favorite) => {
      // Only invert what this edit changed. Recompute on Undo too, since files can disappear.
      const wanted = new Set(selection);
      const ids = get().assets.filter((a) => wanted.has(a.id) && a.favorite !== favorite).map((a) => a.id);
      if (!ids.length) return;
      patchAssets(ids, (a) => ({ ...a, favorite }));
      if (!(await write(() => api.setFavorite(ids, favorite)))) return;
      get().showToast(
        favorite ? about(ids, "store.favoriteAdded", "store.favoriteAddedCount") : about(ids, "store.favoriteRemoved", "store.favoriteRemovedCount"),
        () => get().setFavorite(ids, !favorite),
      );
    },
    addTag: async (ids, raw) => {
      try {
        const tag = await api.addTag(ids, raw.replace(/^#/, ""));
        // Adding a tag Claude suggested takes the suggestion (the suggestion_taken trigger).
        patchAssets(ids, (a) => (a.tags.includes(tag) ? a : { ...a, tags: [...a.tags, tag].sort(), suggested: a.suggested.filter((x) => x !== tag) }));
      } catch (e) {
        get().setError(e);
      }
    },
    removeTag: async (ids, tag) => {
      patchAssets(ids, (a) => ({ ...a, tags: a.tags.filter((x) => x !== tag) }));
      await write(() => api.removeTag(ids, tag));
    },
    renameTags: (from, to) => {
      const tag = to.trim().toLowerCase();
      const known = get().assets.some((a) => a.tags.includes(tag)) || get().tagGroups.some((g) => g.tags.includes(tag));
      return tagChange(
        () => api.renameTags(from, to),
        () =>
          from.length > 1
            ? t("store.tagsMerged", { count: from.length, tag: `#${tag}` })
            : t(known ? "store.tagMerged" : "store.tagRenamed", { from: `#${from[0]}`, tag: `#${tag}` }),
      );
    },
    deleteTags: async (tags) => {
      const count = get().assets.filter((a) => a.tags.some((x) => tags.includes(x))).length;
      let rules = 0;
      await tagChange(
        async () => {
          const [snapshot, n] = await api.deleteTags(tags);
          rules = n;
          return snapshot;
        },
        () =>
          [
            tags.length === 1 ? t("store.tagDeleted", { tag: `#${tags[0]}`, count }) : t("store.tagsDeleted", { count: tags.length }),
            rules ? t("store.rulesKept", { count: rules }) : "",
          ]
            .filter(Boolean)
            .join(" "),
      );
    },
    newTagGroup: async () => {
      const words = new Set(get().tagGroups.map((g) => groupWord(g.name)));
      let name = t("store.newGroup");
      for (let i = 2; words.has(groupWord(name)); i++) name = t("store.newGroupNumbered", { number: i });
      try {
        const id = await api.createTagGroup(name);
        await refreshTags();
        return id;
      } catch (e) {
        get().setError(e);
        return null;
      }
    },
    renameTagGroup: async (id, name) => {
      try {
        await api.renameTagGroup(id, name);
        await refreshTags();
        return true;
      } catch (e) {
        get().setError(e);
        return false;
      }
    },
    deleteTagGroup: async (id) => {
      const name = get().tagGroups.find((g) => g.id === id)?.name ?? "";
      await tagChange(
        () => api.deleteTagGroup(id),
        () => t("store.groupDeleted", { name }),
      );
    },
    moveTagGroup: async (id, position) => {
      if (await write(() => api.moveTagGroup(id, position))) await refreshTags().catch(get().setError);
    },
    setTagGroup: async (tags, group) => {
      const name = get().tagGroups.find((g) => g.id === group)?.name;
      const one = tags.length === 1 ? `#${tags[0]}` : null;
      await tagChange(
        () => api.setTagGroup(tags, group),
        () =>
          name
            ? one
              ? t("store.tagMoved", { tag: one, group: name })
              : t("store.tagsMoved", { count: tags.length, group: name })
            : one
              ? t("store.tagUngrouped", { tag: one })
              : t("store.tagsUngrouped", { count: tags.length }),
      );
    },
    setSuggestFor: (suggestFor) => set({ suggestFor, palette: false }),
    acceptSuggestions: async (ids, tags) => {
      patchAssets(ids, (a) => {
        const picked = tags ? a.suggested.filter((x) => tags.includes(x)) : a.suggested;
        return { ...a, tags: [...new Set([...a.tags, ...picked])].sort(), suggested: a.suggested.filter((x) => !picked.includes(x)) };
      });
      await write(() => api.acceptSuggestions(ids, tags));
    },
    rejectSuggestions: async (ids, tags) => {
      patchAssets(ids, (a) => ({ ...a, suggested: tags ? a.suggested.filter((x) => !tags.includes(x)) : [] }));
      await write(() => api.rejectSuggestions(ids, tags));
    },
    cancelTagging: async () => {
      try {
        await api.cancelTagging();
        return true;
      } catch (e) {
        get().setError(e);
        return false;
      }
    },
    setRating: async (ids, rating) => {
      // Previous ratings, grouped, so Undo restores each asset's own.
      const wanted = new Set(ids);
      const before = new Map<number, number[]>();
      for (const a of get().assets) {
        if (!wanted.has(a.id)) continue;
        const group = before.get(a.rating);
        if (group) group.push(a.id);
        else before.set(a.rating, [a.id]);
      }
      patchAssets(ids, (a) => ({ ...a, rating }));
      if (!(await write(() => api.setRating(ids, rating)))) return;
      const message = rating
        ? about(ids, "store.rated", "store.ratedCount", { stars: "★".repeat(rating) })
        : about(ids, "store.ratingCleared", "store.ratingClearedCount");
      get().showToast(message, async () => {
        for (const [r, group] of before) {
          patchAssets(group, (a) => ({ ...a, rating: r }));
          if (!(await write(() => api.setRating(group, r)))) return;
        }
      });
    },
    setNote: async (id, note) => {
      const text = note.trim();
      if ((get().notes[id] ?? "") === text) return;
      // Optimistic, so the next edit is compared with this one and not with a save still in flight; saves run one at a
      // time in the order they were made, so the last edit is the one that sticks.
      set((s) => {
        const notes = { ...s.notes };
        if (text) notes[id] = text;
        else delete notes[id];
        return { notes };
      });
      const run = noteSaves.then(() => api.setNote(id, note));
      noteSaves = run.catch(() => {});
      await write(() => run);
    },

    newCollection: async () => {
      const names = new Set(get().collections.map((c) => c.name));
      let name = t("store.newCollection");
      for (let i = 2; names.has(name); i++) name = t("store.newCollectionNumbered", { number: i });
      try {
        const id = await api.createCollection(name);
        set({ collections: await api.listCollections(), colNaming: id });
        get().go("collections", { colSel: id });
      } catch (e) {
        get().setError(e);
      }
    },
    saveSmartCollection: async (name) => {
      try {
        const id = await api.createCollection(name, currentRule());
        set({ collections: await api.listCollections() });
        get().go("collections", { colSel: id });
        return true;
      } catch (e) {
        get().setError(e);
        return false;
      }
    },
    setCollectionRule: async (id, rule = currentRule()) => {
      const c = get().collections.find((x) => x.id === id);
      if (!c?.rule) return;
      const old = c.rule;
      set((s) => ({ collections: s.collections.map((x) => (x.id === id ? { ...x, rule } : x)) }));
      if (!(await write(() => api.setCollectionRule(id, rule)))) return;
      get().showToast(t("store.ruleUpdated", { name: c.name }), () => get().setCollectionRule(id, old));
    },
    renameCollection: async (id, name) => {
      try {
        const clean = await api.renameCollection(id, name);
        set((s) => ({ collections: s.collections.map((c) => (c.id === id ? { ...c, name: clean } : c)) }));
        return true;
      } catch (e) {
        get().setError(e);
        return false;
      }
    },
    deleteCollection: async (id) => {
      const c = get().collections.find((x) => x.id === id);
      if (!c) return;
      set((s) => ({ collections: s.collections.filter((x) => x.id !== id) }));
      if (!(await write(() => api.deleteCollection(id)))) return;
      await get().reload();
      get().showToast(t("store.collectionDeleted", { name: c.name }), async () => {
        const nid = await api.createCollection(c.name, c.rule);
        if (c.assetIds.length) await api.setInCollection(nid, c.assetIds, true);
        await get().reload();
        set({ colSel: nid });
      });
    },
    setInCollection: async (collection, selection, member) => {
      const current = get().collections.find((c) => c.id === collection);
      if (!current || current.rule) return;
      const { name } = current;
      const members = new Set(current.assetIds);
      const wanted = new Set(selection);
      const ids = get().assets.filter((a) => wanted.has(a.id) && members.has(a.id) !== member).map((a) => a.id);
      if (!ids.length) return;
      for (const id of ids) {
        if (member) members.add(id);
        else members.delete(id);
      }
      set((s) => ({
        collections: s.collections.map((c) => (c.id === collection ? { ...c, assetIds: [...members] } : c)),
      }));
      if (!(await write(() => api.setInCollection(collection, ids, member)))) return;
      get().showToast(
        member
          ? about(ids, "store.addedTo", "store.addedToCount", { collection: name })
          : about(ids, "store.removedFrom", "store.removedFromCount", { collection: name }),
        () => get().setInCollection(collection, ids, !member),
      );
    },

    findDuplicates: async (background = false) => {
      const current = duplicateAsk.start();
      try {
        const dups = await api.findDuplicates(background && get().view !== "duplicates");
        if (current() && dups) set({ dups });
      } catch (e) {
        if (current()) get().setError(e);
      }
    },
    ignoreDuplicate: async (hash) => {
      duplicateAsk.cancel();
      set((s) => ({ dups: s.dups?.filter((g) => g.hash !== hash) ?? null }));
      if (!(await write(() => api.setDuplicateIgnored(hash, true)))) {
        // The reload doesn't fetch duplicates: bring the hidden group back.
        await get().findDuplicates();
        return;
      }
      get().showToast(t("store.notDuplicates"), async () => {
        await api.setDuplicateIgnored(hash, false);
        await get().findDuplicates();
      });
    },
    trashDuplicates: async (keep, remove) => {
      duplicateAsk.cancel();
      const message = about(remove, "store.trashed", "store.trashedCount");
      try {
        try {
          await api.trashDuplicates(keep, remove);
        } finally {
          // A partial batch can also transfer a saved grid. Drop cached null
          // before reading so a failed refresh cannot enable automatic guessing.
          set((s) => {
            const sheets = { ...s.sheets };
            delete sheets[keep];
            return { sheets };
          });
          await get().loadSheet(keep);
        }
        await get().reload();
        await get().findDuplicates();
        get().showToast(message);
      } catch (e) {
        get().setError(e);
        await get().reload();
        // A partial batch may already have removed copies.
        await get().findDuplicates();
      }
    },
  };
});

/** The sidebar shows as a rail of icons. */
export const sidebarRail = (s: Pick<State, "narrow" | "narrowOpen" | "sidebar">) => (s.narrow ? !s.narrowOpen : s.sidebar === "collapsed");
