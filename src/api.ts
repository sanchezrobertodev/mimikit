import { Channel, convertFileSrc, invoke } from "@tauri-apps/api/core";
import { getVersion } from "@tauri-apps/api/app";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import { relaunch } from "@tauri-apps/plugin-process";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { startDrag } from "@crabnebula/tauri-plugin-drag";
import type { Swatch } from "./lib/colors";
import type { ArchiveLocation } from "./types";
import type { FolderFilter } from "./types";
import type { FolderEdit, FolderPreference, FolderState } from "./lib/folderState";
import { startTiming, timedRequest } from "./lib/timings";
import { unpackAssets, type AssetSnapshot, type AssetsDelta } from "./lib/delta";
import { t, translateError } from "./lib/i18n";
import type { AiPrefs } from "./lib/prefs";
import type { TaggingStatus, TagModel } from "./lib/tagging";
import type { AnalysisStatus, Asset, Collection, CollectionRule, DupGroup, MeaningStatus, Notes, Root, ScanProgress, SpriteSheet, TagGroup, TagSnapshot, TextPreview } from "./types";

export type RefreshMode = "smart" | "verify" | "manual";

export interface ArchiveHit {
  assetId: number;
  rootId: number;
  revision: string;
  ordinal: number;
  container: string;
  path: string;
  kind: Asset["kind"];
}

export interface ArchiveStatus {
  busy: boolean;
  paused: boolean;
  done: number;
  total: number;
  failed: number;
  revision: number;
  manual: boolean;
  offline: number;
  incomplete: boolean;
}

export type ArchiveCursor = [number, number] | null;
export type ArchivePage = { hits: ArchiveHit[]; more: boolean; skipped: number };

export interface ArchiveEntry {
  name: string;
  ordinal: number | null;
  size: number;
  preview: "folder" | "image" | "document" | "unsupported" | "large";
}

export interface ExtractionPlan {
  token: string;
  rows: { ordinal: number; path: string; size: number; skip: "unsafe" | "conflict" | null }[];
  total: number;
  available: number;
}

export interface ExtractionResult {
  completed: number[];
  error: string | null;
  batch: string | null;
}

export interface PendingImport { batch: string; archive: string }
export interface PackOrigin { archive: string; revision: string; purchase: string }
export interface ImportReview {
  archive: string;
  revision: string;
  folder: string;
  items: { ordinal: number; name: string; id: number | null; image: boolean }[];
  documents: { ordinal: number; name: string; license: boolean; text: string | null }[];
  incomplete: boolean;
}
export interface ImportChoice {
  details: PackDetails;
  ids: number[];
  purchase: string;
  license: string;
  attribution: string;
  documentId: number | null;
}

export interface ArchiveFolder {
  revision: string;
  offset: number;
  total: number;
  skipped: number;
  entries: ArchiveEntry[];
}

export interface Project {
  id: number;
  path: string;
}

export type FileComparison = "matches" | "changed" | "missing" | "unavailable";

export interface ProjectItem {
  assetId: number | null;
  path: string;
  missing: boolean;
}

export interface ProjectReceipt {
  destination: string;
  id: number;
  sourceId: number;
  sourcePath: string;
  relativePath: string;
  fingerprint: string;
  copiedAt: number;
}

export interface LicenseRecord {
  packId: number | null;
  assetId: number | null;
  license: string;
  attribution: string;
  reviewed: boolean;
  tags: string;
  documentId: number | null;
  documentStamp: number | null;
  documentSize: number | null;
  stale: boolean;
}

export interface PackDetails {
  title: string;
  creator: string;
  sourceUrl: string;
  version: string;
  coverId: number | null;
}

export interface Pack extends PackDetails {
  id: number;
  rootId: number | null;
  folder: string;
  assetIds: number[];
}

export type CompareInput = { type: "zip" | "pack"; id: number } | { type: "folder"; root: number; path: string };
export interface Difference {
  kind: "equal" | "renamed" | "changed" | "left" | "right" | "unknown";
  left: string | null;
  right: string | null;
}

export interface MissingAsset {
  id: number;
  path: string;
  size: number;
  protected: boolean;
}

export type MissingFilter = { root: number | null; query: string; protected: boolean | null };
export type MissingCursor = [number, number] | null;
export type MissingPage = { rows: MissingAsset[]; next: MissingCursor; revision: string };
export type MissingPreview = { token: string; selected: number; eligible: number; protected: number; unavailable: number };

export interface CopyPlan {
  token: string;
  entries: { id: number; source: string; target: string | null; error: string | null; renamed: boolean; size: number; required: boolean }[];
  bundle: { folder: string; problems: string[]; warnings: string[] } | null;
}

export interface AppUpdate {
  version: string;
  currentVersion: string;
  date: string | null;
  notes: string | null;
}

export interface DownloadProgress {
  downloaded: number;
  total: number | null;
}

/** The update found by the last check, kept for installing. */
let pendingUpdate: Update | null = null;

export interface PreviewLookup { card?: string; path: string | null; relPath?: string; generation: number; seq: number }
const source = (a: Asset) => ({ id: a.id, size: a.size, stamp: a.cacheStamp ?? a.mtime, path: a.path });

export interface StorageReport {
  thumbnails: number; previews: number; database: number; backups: number;
  limit: number; path: string; custom: boolean; previous: boolean; fallback: boolean; compactable: number; reclaimed: number;
}
export type CleanupMode = "orphans" | "trim" | "clear";
export interface StorageReview { count: number; bytes: number; protected: number; token: string }

export const api = {
  setSummonShortcut: (binding: string) => invoke<void>("set_summon_shortcut", { binding }),
  hideToTray: () => invoke<void>("hide_to_tray", { showLabel: t("settings.closeWindow.show"), quitLabel: t("settings.closeWindow.quit") }),
  archiveFolder: (session: string, first: boolean, location: ArchiveLocation) =>
    invoke<ArchiveFolder>("archive_folder", { session, first, location }),
  archiveValid: (session: string) => invoke<boolean>("archive_valid", { session }),
  archiveClose: (session: string) => invoke<void>("archive_close", { session }),
  archivePlan: (session: string, dest: string, ordinals: number[]) =>
    invoke<ExtractionPlan>("archive_plan", { session, dest, ordinals }),
  archiveExtract: (session: string, token: string, review: boolean) =>
    invoke<ExtractionResult>("archive_extract", { session, token, review }),
  pendingImports: () => invoke<PendingImport[]>("pending_imports"),
  reviewImport: (batch: string) => invoke<ImportReview>("review_import", { batch }),
  dismissImport: (batch: string) => invoke<void>("dismiss_import", { batch }),
  acceptImport: (batch: string, input: ImportChoice) => invoke<number>("accept_import", { batch, input }),
  packOrigin: (id: number) => invoke<PackOrigin | null>("pack_origin", { id }),
  archivePreview: (session: string, request: string, ordinal: number, large: boolean) =>
    invoke<string>("archive_preview", { session, request, ordinal, large }).then(fileUrl),
  archiveDocument: (session: string, request: string, revision: string, ordinal: number, relative: string | null) =>
    invoke<{ ordinal: number; path: string; text: string | null }>("archive_document", { session, request, revision, ordinal, relative }),
  archiveCancelPreview: (session: string, request: string) => invoke<void>("archive_cancel_preview", { session, request }),
  archiveAction: (action: "start" | "cancel" | "retry" | "rebuild") => invoke<void>("archive_action", { action }),
  archiveStatus: () => invoke<ArchiveStatus>("archive_status"),
  archiveSearch: (query: string, filter: string, after: ArchiveCursor) =>
    invoke<ArchivePage>("archive_search", { query, filter, after }),
  listLicenses: () => invoke<LicenseRecord[]>("list_licenses"),
  saveLicense: (record: LicenseRecord, clear = false) => invoke<void>("save_license", { record, clear }),
  writeCredits: (dir: string, markdown: boolean, contents: string) => invoke<string>("write_credits", { dir, markdown, contents }),
  listProjects: () => invoke<Project[]>("list_projects"),
  registerProject: (path: string) => invoke<number>("register_project", { path }),
  relinkProject: (project: number, path: string, combine = false) => invoke<boolean>("relink_project", { project, path, combine }),
  projectItems: (project: number, exports: boolean) => invoke<ProjectItem[]>("project_items", { project, exports }),
  setShortlist: (project: number, ids: number[], add: boolean) => invoke<void>("set_shortlist", { project, ids, add }),
  forgetProject: (id: number) => invoke<void>("forget_project", { id }),
  checkGodot: (project: number) =>
    invoke<{ godot: boolean; partial: boolean; checked: number; references: Record<string, string[]> }>("check_godot", { project }),
  compareExport: (project: number, receipt: number) =>
    invoke<{ source: FileComparison; destination: FileComparison }>("compare_export", { project, receipt }),
  projectHistory: (id: number, before?: number) => invoke<ProjectReceipt[]>("project_history", { id, before }),
  listPacks: () => invoke<Pack[]>("list_packs"),
  comparePacks: (left: CompareInput, right: CompareInput, token: string) =>
    invoke<Difference[]>("compare_packs", { left, right, token }),
  createPack: (rootId: number, folder: string, details: PackDetails) => invoke<number>("create_pack", { rootId, folder, details }),
  updatePack: (id: number, details: PackDetails, purchase?: string) =>
    invoke<void>("update_pack", { id, details, purchase: purchase ?? null }),
  deletePack: (id: number) => invoke<void>("delete_pack", { id }),
  listRoots: () => invoke<Root[]>("list_roots"),
  folderState: () => invoke<FolderState>("folder_state"),
  updateFolder: ({ rootId, path }: FolderFilter, edit: FolderEdit) =>
    invoke<FolderPreference>("update_folder", { rootId, path, edit }),
  workspaceId: () => invoke<string>("workspace_id"),
  startupPage: async (hints: number[]) => {
    const page = await timedRequest("startup.page", invoke<{
      list: AssetSnapshot; counts: Record<number, number>; thumbnails: Record<number, string>;
    } | null>("startup_page", { hints }));
    return page && { ...unpackAssets(page.list), counts: page.counts, thumbnails: page.thumbnails };
  },
  missingCount: () => timedRequest("missing.count", invoke<number>("missing_count")),
  missingPage: (filter: MissingFilter, after: MissingCursor) =>
    timedRequest("missing.request", invoke<MissingPage>("missing_page", { filter, after })),
  previewMissing: (selection: { filter: MissingFilter; revision: string; all: boolean; ids: number[] }) =>
    invoke<MissingPreview>("preview_missing", { selection }),
  cancelMissing: (token: string) => invoke<void>("cancel_missing", { token }),
  forgetMissing: (token: string) => invoke<{ removed: number; backup: string }>("forget_missing", { token }),
  relinkAsset: (id: number, a: Asset) => invoke<void>("relink_asset", {
    id, target: a.id, path: a.path, stamp: a.cacheStamp ?? a.mtime,
  }),
  addRoot: (path: string) => invoke<Root>("add_root", { path }),
  removeRoot: (id: number) => invoke<void>("remove_root", { id }),
  /** How many of a sample of the folder's files are at `path`. */
  checkRelink: (id: number, path: string) => invoke<{ found: number; checked: number }>("check_relink", { id, path }),
  relinkRoot: (id: number, path: string) => invoke<Root>("relink_root", { id, path }),
  rescan: (id: number) => invoke<void>("rescan", { id }),
  cancelScan: (id: number) => invoke<void>("cancel_scan", { id }),
  prioritizeRoot: (id: number | null) => invoke<void>("prioritize_root", { id }),
  /** Every asset, with the number of the last delta it includes. */
  listAssets: () => timedRequest("snapshot.request", invoke<AssetSnapshot>("list_assets")).then((snapshot) => {
    const finish = startTiming("snapshot.unpack");
    const list = unpackAssets(snapshot);
    finish?.();
    return list;
  }),
  thumbnailLookup: (assets: Asset[]) =>
    invoke<(PreviewLookup | null)[]>("thumbnail_lookup", { sources: assets.map(source) }),
  thumbnail: (a: Asset, generation: number) => invoke<string>("thumbnail", { source: source(a), generation }),
  saveThumbnail: (a: Asset, { generation, seq }: PreviewLookup, png: Uint8Array, paths: string[] = []) =>
    invoke<string>("save_thumbnail", { source: source(a), generation, seq, paths, png: Array.from(png) }),
  preview: (id: number) => invoke<string>("preview", { id }),
  environmentPixels: (a: Asset) => invoke<ArrayBuffer>("environment_pixels", { source: source(a) }),
  inspectLayers: (a: Asset, flips: number[]) => invoke<ArrayBuffer>("inspect_layers", { source: source(a), flips }),
  /** A WAV copy of a sound the webview can't play (AIFF), converted by the backend on first request. */
  playableAudio: (id: number) => invoke<string>("playable_audio", { id }),
  /** An Aseprite file's frame durations in ms, and a PNG of its frames side by side (null for a single frame). */
  asepriteFrames: (id: number) => invoke<{ durations: number[]; strip: string | null }>("aseprite_frames", { id }),
  readText: (id: number, expected?: Asset) =>
    invoke<TextPreview>("read_text", { id, source: expected ? source(expected) : null }),
  htmlImages: (expected: Asset, base: string | null, refs: string[], small: boolean) =>
    invoke<{ images: (string | null)[]; paths: string[] }>("html_images", { source: source(expected), base, refs, small }),
  runBrowser: (expected: Asset, text: string, session: string, onReady: () => void) =>
    invoke<void>("run_browser", { source: source(expected), text, session, ready: new Channel(onReady) }),
  stopBrowser: (session: string) => invoke<void>("stop_browser", { session }),
  readPdf: (id: number) => invoke<ArrayBuffer>("read_pdf", { id }),
  documentReference: (id: number, relative: string) => invoke<Asset>("document_reference", { id, relative }),
  setFavorite: (ids: number[], favorite: boolean) => invoke<void>("set_favorite", { ids, favorite }),
  setRating: (ids: number[], rating: number) => invoke<void>("set_rating", { ids, rating }),
  listNotes: () => invoke<Notes>("list_notes"),
  /** Returns the note as stored: trimmed, or null when cleared. */
  setNote: (id: number, note: string) => invoke<string | null>("set_note", { id, note }),
  addTag: (ids: number[], tag: string) => invoke<string>("add_tag", { ids, tag }),
  removeTag: (ids: number[], tag: string) => invoke<void>("remove_tag", { ids, tag }),
  tagGroups: () => invoke<TagGroup[]>("tag_groups"),
  createTagGroup: (name: string) => invoke<number>("create_tag_group", { name }),
  /** Returns the name as stored (trimmed). */
  renameTagGroup: (id: number, name: string) => invoke<string>("rename_tag_group", { id, name }),
  /** Its tags become ungrouped. */
  deleteTagGroup: (id: number) => invoke<TagSnapshot>("delete_tag_group", { id }),
  moveTagGroup: (id: number, position: number) => invoke<void>("move_tag_group", { id, position }),
  /** Puts tags in a group, or with null makes them ungrouped. */
  setTagGroup: (tags: string[], group: number | null) => invoke<TagSnapshot>("set_tag_group", { tags, group }),
  /** Renames tags in the whole library, or merges them into `to` when it exists; changed assets come as deltas. */
  renameTags: (from: string[], to: string) => invoke<TagSnapshot>("rename_tags", { from, to }),
  /** Deletes tags from every asset; returns the snapshot and how many smart collections still name them. */
  deleteTags: (tags: string[]) => invoke<[TagSnapshot, number]>("delete_tags", { tags }),
  /** Undoes a tag change: puts back what its snapshot saved. */
  restoreTags: (snapshot: TagSnapshot) => invoke<void>("restore_tags", { snapshot }),
  getSpriteSheet: (id: number) => invoke<SpriteSheet | null>("get_sprite_sheet", { id }),
  setSpriteSheet: (id: number, sheet: SpriteSheet) => invoke<void>("set_sprite_sheet", { id, sheet }),
  listCollections: () => invoke<Collection[]>("list_collections"),
  createCollection: (name: string, rule: CollectionRule | null = null) => invoke<number>("create_collection", { name, rule }),
  setCollectionRule: (id: number, rule: CollectionRule) => invoke<void>("set_collection_rule", { id, rule }),
  deleteCollection: (id: number) => invoke<void>("delete_collection", { id }),
  setInCollection: (collection: number, ids: number[], member: boolean) =>
    invoke<void>("set_in_collection", { collection, ids, member }),
  renameCollection: (id: number, name: string) => invoke<string>("rename_collection", { id, name }),
  previewCopy: (ids: number[], dest: string, tree: boolean, models = false) => invoke<CopyPlan>("preview_copy", { ids, dest, tree, models }),
  copyCollection: (ids: number[], dest: string, tree = false, token?: string, models = false, credits?: string) =>
    invoke<{ copied: number; failed: string[]; canceled: boolean }>("copy_collection", { ids, dest, tree, token, models, credits }),
  cancelCopy: (token: string) => invoke<void>("cancel_copy", { token }),
  /** Cuts a sprite sheet's frames into PNGs in `dest` (a multi-frame Aseprite file's own frames, ignoring the grid); existing files are never replaced. */
  exportFrames: (id: number, cols: number, rows: number, skipEmpty: boolean, dest: string) =>
    invoke<{ written: number; failed: string[]; first: string | null }>("export_frames", { id, cols, rows, skipEmpty, dest }),
  findDuplicates: (background = false) =>
    timedRequest("duplicates.request", invoke<DupGroup[] | null>("find_duplicates", { background })),
  /** Dominant colours of every analysed image; later ones come with onImageFeatures. */
  imageColors: () => invoke<[number, Swatch[]][]>("image_colors"),
  /** Analysed images whose hash is within `maxDistance` bits of `id`'s, closest first. */
  findSimilar: (id: number, maxDistance: number) => invoke<number[]>("find_similar", { id, maxDistance }),
  analysisStatus: () => invoke<AnalysisStatus>("analysis_status"),
  /** Analyses every image that isn't yet (or resumes a paused pass); progress comes with onAnalysisStatus. */
  analyseImages: () => invoke<void>("analyse_images"),
  pauseAnalysis: (paused: boolean) => invoke<void>("pause_analysis", { paused }),
  /** Stops the pass; what it analysed so far is kept. */
  cancelAnalysis: () => invoke<void>("cancel_analysis"),
  setKeepAnalysed: (on: boolean) => invoke<void>("set_keep_analysed", { on }),
  meaningStatus: () => invoke<MeaningStatus>("meaning_status"),
  /** Turns search by meaning on: downloads what's missing, then indexes every asset it can; progress comes with onMeaningStatus. */
  meaningEnable: () => invoke<void>("meaning_enable"),
  pauseMeaning: (paused: boolean) => invoke<void>("meaning_pause", { paused }),
  /** Stops the download or the pass; what's downloaded and indexed so far is kept. */
  cancelMeaning: () => invoke<void>("meaning_cancel"),
  /** Turns it off; `deleteFiles` also deletes the model and the index. */
  meaningDisable: (deleteFiles: boolean) => invoke<void>("meaning_disable", { delete: deleteFiles }),
  /** Every indexed asset's score for `text`: little-endian pairs of an i32 id and an f32 score. */
  meaningScores: (text: string) => invoke<ArrayBuffer>("meaning_scores", { text }),
  /** Find related: every other indexed asset's score for asset `id`, as in meaningScores. */
  meaningRelated: (id: number) => invoke<ArrayBuffer>("meaning_related", { id }),
  /** The window draws the previews search by meaning asks for (onMeaningPreview) from now on. */
  meaningWindow: () => invoke<void>("meaning_window"),
  /** Answers onMeaningPreview: asset `id`'s preview is drawn, or couldn't be. */
  meaningDrawn: (id: number) => invoke<void>("meaning_drawn", { id }),
  setDuplicateIgnored: (hash: string, ignored: boolean) => invoke<void>("set_duplicate_ignored", { hash, ignored }),
  reviewDuplicates: (keep: number, remove: number[]) =>
    invoke<{ references: string[]; gridConflict: boolean; protected: boolean }>("review_duplicates", { keep, remove }),
  trashDuplicates: (keep: number, remove: number[]) => invoke<number>("trash_duplicates", { keep, remove }),
  reveal: (id: number) => invoke<void>("reveal", { id }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  revealFolder: (rootId: number, relative: string) => invoke<void>("reveal_folder", { rootId, relative }),
  openDefault: (id: number) => invoke<void>("open_default", { id }),
  blendInfo: (id: number) => invoke<{ version: string; related: Asset[]; workbench: {revision: string; cached: string | null} | null }>("blend_info", { id }),
  generateBlendPreview: (id: number, request: string, revision: string, trusted: boolean) =>
    invoke<string>("generate_blend_preview", { id, request, revision, trusted }),
  cancelBlendPreview: (request: string) => invoke<void>("cancel_blend_preview", { request }),
  blendCompanion: (id: number, other: number) => invoke<Asset>("blend_companion", { id, other }),
  previewApp: (id: number, action: "get" | "open" | "choose" | "clear" | "blender" | "choose-blender") =>
    invoke<string | null>("preview_app", { id, action }),
  dragIcon: () => invoke<string>("drag_icon"),
  /** Folder names skipped while scanning, on top of the built-in ones (hidden folders, node_modules, sidecars). */
  ignoredFolders: () => invoke<string[]>("ignored_folders"),
  refreshMode: () => invoke<RefreshMode>("refresh_mode"),
  setRefreshMode: (mode: RefreshMode) => invoke<void>("set_refresh_mode", { mode }),
  /** Saves the list and returns it cleaned; takes effect on the next rescan. */
  setIgnoredFolders: (names: string[]) => invoke<string[]>("set_ignored_folders", { names }),
  storageReport: () => invoke<StorageReport>("storage_report"),
  storageLimit: (limit: number) => invoke<StorageReport>("storage_limit", { limit }),
  storageReview: (mode: CleanupMode) => invoke<StorageReview>("storage_review", { mode }),
  storageApply: (mode: CleanupMode, token: string) => invoke<StorageReport>("storage_apply", { mode, token }),
  relocateCache: (parent: string | null) => invoke<void>("relocate_cache", { parent }),
  compactLibrary: () => invoke<StorageReport>("compact_library"),
  /** Saves a copy of the library (not the asset files) into `dest`; returns the new file's path. */
  backupLibrary: (dest: string) => invoke<string>("backup_library", { dest }),
  /** Folder of the automatic backups and the copies saved before a restore. */
  backupsFolder: () => invoke<string>("backups_folder"),
  /** Checks the backup, then restarts the app to replace the library with it. The current one is saved first. */
  restoreLibrary: (path: string) => invoke<void>("restore_library", { path }),
  /** True once after a launch that restored a backup; rejects if restoring failed. */
  restoreResult: () => invoke<boolean>("restore_result"),
  pickBackup: async (defaultPath: string) => {
    const picked = await open({
      title: t("api.restoreTitle"),
      defaultPath,
      multiple: false,
      directory: false,
      filters: [{ name: t("api.backupFilter"), extensions: ["db"] }],
    });
    return typeof picked === "string" ? picked : null;
  },
  openLink: (link: "releases" | "source" | "first-export" | "bug-report" | "feature-request" | "ko-fi" | "anthropic-keys" | "vc-redist") =>
    invoke<void>("open_link", { link }),
  /** Whether an Anthropic API key is stored. The key itself never comes to the window. */
  apiKeyStatus: () => invoke<boolean>("api_key_status"),
  setApiKey: (key: string) => invoke<void>("set_api_key", { key }),
  removeApiKey: () => invoke<void>("remove_api_key"),
  /** Ask: Claude turns `words` into a search, following `prompt` (lib/ask.ts). Check the query before running it. */
  askSearch: (prompt: string, words: string, { model, effort }: AiPrefs) =>
    invoke<{ query: string; inputTokens: number; outputTokens: number }>("ask_search", { prompt, words, model, effort }),
  /** Suggest tags: sends `ids` to Claude in batches, following `prompt` (lib/tagging.ts); returns how many went. */
  suggestTags: (prompt: string, ids: number[], model: TagModel, batch: boolean) =>
    invoke<number>("suggest_tags", { prompt, ids, model, effort: "low", batch }),
  /** Of `ids`, the ones Claude was already asked about (this version of the file) or that wait in a batch. */
  taggingAsked: (ids: number[]) => invoke<number[]>("tagging_asked", { ids }),
  taggingStatus: () => invoke<TaggingStatus>("tagging_status"),
  cancelTagging: () => invoke<void>("cancel_tagging"),
  /** Makes suggestions of `ids` real tags: those named in `tags`, or all of them. */
  acceptSuggestions: (ids: number[], tags?: string[]) => invoke<void>("accept_suggestions", { ids, tags: tags ?? null }),
  rejectSuggestions: (ids: number[], tags?: string[]) => invoke<void>("reject_suggestions", { ids, tags: tags ?? null }),
  aiTagCount: () => invoke<number>("ai_tag_count"),
  /** Removes every tag accepted from a suggestion; returns how many. */
  removeAiTags: () => invoke<number>("remove_ai_tags"),
  pickFolder: async (title = t("api.importTitle")) => {
    const picked = await open({ directory: true, multiple: false, title });
    return typeof picked === "string" ? picked : null;
  },
  /** Background changes drained. Only visibility transitions need notes, collections and counts. */
  onAssetsChanged: (cb: (metadataChanged: boolean) => void): Promise<UnlistenFn> => listen<boolean>("assets-changed", (e) => cb(e.payload)),
  onFoldersChanged: (cb: () => void): Promise<UnlistenFn> => listen("folders-changed", cb),
  onAssetsDelta: (cb: (d: AssetsDelta) => void): Promise<UnlistenFn> => listen<AssetsDelta>("assets-delta", (e) => cb(e.payload)),
  /** Images were analysed (by a pass, or as their thumbnails were shown): their colours. */
  onImageFeatures: (cb: (colors: [number, Swatch[]][]) => void): Promise<UnlistenFn> =>
    listen<[number, Swatch[]][]>("image-features", (e) => cb(e.payload)),
  onAnalysisStatus: (cb: (s: AnalysisStatus) => void): Promise<UnlistenFn> => listen<AnalysisStatus>("analysis-status", (e) => cb(e.payload)),
  onMeaningStatus: (cb: (s: MeaningStatus) => void): Promise<UnlistenFn> => listen<MeaningStatus>("meaning-status", (e) => cb(e.payload)),
  /** Search by meaning wants the preview of a model, video or font it's indexing: draw it, then meaningDrawn. */
  onMeaningPreview: (cb: (a: Pick<Asset, "id" | "path" | "ext" | "kind" | "size" | "mtime">) => void): Promise<UnlistenFn> =>
    listen<Pick<Asset, "id" | "path" | "ext" | "kind" | "size" | "mtime">>("meaning-preview", (e) => cb(e.payload)),
  onTaggingStatus: (cb: (s: TaggingStatus) => void): Promise<UnlistenFn> => listen<TaggingStatus>("tagging-status", (e) => cb(e.payload)),
  /** Requests finished so far in a Suggest tags run sent right away. */
  onTaggingDirect: (cb: (done: number) => void): Promise<UnlistenFn> => listen<number>("tagging-direct", (e) => cb(e.payload)),
  onScanProgress: (cb: (p: ScanProgress) => void): Promise<UnlistenFn> =>
    listen<ScanProgress>("scan-progress", (e) => cb(e.payload)),
  /** Package-managed installations have no updater UI, cache or network requests. */
  appUpdateTarget: async () =>
    (await invoke<boolean>("app_updates_supported")) ? { installed: await getVersion(), platform: navigator.platform } : null,
  /** Asks the release feed for a newer, signed version of Mimikit. null when up to date. */
  checkAppUpdate: async (): Promise<AppUpdate | null> => {
    void pendingUpdate?.close().catch(() => {});
    pendingUpdate = null;
    // In tauri-plugin-updater 2.14.0 check() constructs Update with timeout: None.
    // Keep downloadAndInstall's options separate so slow downloads can finish.
    const update = await timedRequest("update.request", check({ timeout: 8000 }));
    pendingUpdate = update;
    if (!update) return null;
    return { version: update.version, currentVersion: update.currentVersion, date: update.date ?? null, notes: update.body ?? null };
  },
  /** Downloads, verifies and installs the pending update, then restarts. On Windows the installer closes the app itself. */
  installAppUpdate: async (onProgress: (p: DownloadProgress) => void) => {
    if (!pendingUpdate) throw new Error(t("api.noUpdate"));
    const progress: DownloadProgress = { downloaded: 0, total: null };
    await pendingUpdate.downloadAndInstall((e) => {
      if (e.event === "Started") progress.total = e.data.contentLength ?? null;
      else if (e.event === "Progress") progress.downloaded += e.data.chunkLength;
      onProgress({ ...progress });
    });
    await relaunch();
  },
  /** Copy-mode drag, so dropping onto a folder never moves the original. */
  drag: async (ids: number[], icon: string) => startDrag({ item: await invoke<string[]>("drag_sources", { ids }), icon, mode: "copy" }),
};

/**
 * Asset-protocol URL for a local file, keeping "/" between path segments so relative references inside the file
 * (glTF buffers, OBJ materials, FBX textures) resolve against its folder.
 */
export function fileUrl(path: string): string {
  const base = convertFileSrc("");
  const norm = path.replaceAll("\\", "/");
  const segments = norm.split("/").map(encodeURIComponent);
  // A leading "/" (macOS/Linux) must survive as %2F: the protocol drops the first "/" of the URL path.
  return norm.startsWith("/") ? base + "%2F" + segments.slice(1).join("/") : base + segments.join("/");
}

/** {@link fileUrl} for this version of an asset, so the webview loads it again after the file changes. */
export const assetUrl = (a: Asset) => `${fileUrl(a.path)}?v=${a.cacheStamp ?? a.mtime}-${a.size}`;

/** Where a sound plays from: its file, or for AIFF (kind::needs_wav) a WAV copy the webview can play. */
export const audioUrl = async (a: Asset) =>
  a.ext === "aif" || a.ext === "aiff" ? convertFileSrc(await api.playableAudio(a.id)) : fileUrl(a.path);

/** An error as text for the user; backend messages in the UI language when locales/en/errors.json knows them. */
export function errorText(e: unknown): string {
  if (typeof e === "string") return translateError(e);
  if (e instanceof Error) return translateError(e.message);
  return JSON.stringify(e);
}
