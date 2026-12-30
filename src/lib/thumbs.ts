// Thumbnails, scheduled so the cards on screen load first (see scheduler.ts) and cached per file version.

import type { WebGLRenderer } from "three";
import { api, assetUrl, type PreviewLookup } from "../api";
import type { Asset } from "../types";
import { holdFont } from "./fonts";
import { previewKey } from "./browsing";
import { renderHtmlThumbnail } from "./htmlThumbnails";
import { requestGlbThumbnail } from "./modelThumb.ts";
import { createScheduler } from "./scheduler.ts";

type Job = { a: Asset; lookup: PreviewLookup };
const decoder = (run: (job: Job, signal: AbortSignal) => Promise<string | null>, concurrency: number) =>
  createScheduler((job: Job, signal) => run(job, signal).catch(() => null), concurrency, 0);
const images = decoder(({ a, lookup }) => api.thumbnail(a, lookup.generation), 8);
const videos = decoder(renderVideoThumb, 2);
const models = decoder(renderModelThumb, 1);
const samples = decoder(renderFontSample, 2);

type Pending = { a: Asset; signal: AbortSignal; resolve: (value: PreviewLookup | null) => void };
let pending: Pending[] = [];
async function flush() {
  const batch = pending;
  pending = [];
  const live = batch.filter((item) => !item.signal.aborted);
  for (const item of batch) if (item.signal.aborted) item.resolve(null);
  for (let i = 0; i < live.length; i += 64) {
    const group = live.slice(i, i + 64);
    const results = await api.thumbnailLookup(group.map((item) => item.a)).catch(() => []);
    group.forEach((item, index) => item.resolve(results[index] ?? null));
  }
}

const isModel = (a: Asset) => a.kind === "model" && a.ext !== "blend";
let linkedRevision = 0;
const subscribers = new Set<() => void>();
export const subscribeLinked = (notify: () => void) => {
  subscribers.add(notify);
  return () => { subscribers.delete(notify); };
};
export const linkedVersion = () => linkedRevision;
export function refreshLinkedThumbnails() {
  cards.clear(null);
  linkedRevision++;
  subscribers.forEach((notify) => notify());
}
const version = (a: Asset) => JSON.stringify([a.path, a.id, a.cacheStamp ?? a.mtime, a.size, isModel(a) ? linkedRevision : 0]);

function lookupThumbnail(a: Asset, signal: AbortSignal) {
  return new Promise<PreviewLookup | null>((resolve) => {
    if (!pending.length) queueMicrotask(flush);
    pending.push({ a, signal, resolve });
  });
}

async function lookupAndRender(a: Asset, signal: AbortSignal) {
  const key = version(a);
  const lookup = await lookupThumbnail(a, signal);
  if (!lookup || signal.aborted || version(a) !== key) return null;
  if (lookup.path) return lookup.path;
  const queue = isModel(a) ? models : a.kind === "video" ? videos : a.kind === "font" ? samples : images;
  return new Promise<string | null>((resolve) => {
    const withdraw = queue.request(key, { a, lookup }, resolve);
    signal.addEventListener("abort", () => { withdraw(); resolve(null); }, { once: true });
  });
}

// Only retain paths. Charge their decoded RGBA footprint to cap the working set, even for very small PNGs.
const thumbs = createScheduler(lookupAndRender, 64, 32 * 1024 * 1024, (a) =>
  Math.max(32 * 1024, a.kind === "font" ? 256 * 96 * 4 : Math.min(256, a.width || 256) * Math.min(256, a.height || 256) * 4));

export function requestThumbnail(a: Asset, onReady: (path: string | null) => void): () => void {
  return thumbs.request(version(a), a, onReady);
}

// Share catalog batches, but never send document cards to drag icons or tagging.
// Limit the PNG payload per batch and render only two misses at a time.
type Card = string | false | null;
const documents = createScheduler<Job, Card>(renderHtmlThumbnail, 2, 0);
const cards = createScheduler(async (a: Asset, signal): Promise<Card> => {
  if (!a.size || a.size > 1024 * 1024) return false;
  const lookup = await lookupThumbnail(a, signal);
  if (!lookup || signal.aborted) return null;
  if (lookup.card) return lookup.card;
  return new Promise<Card>((resolve) => {
    const withdraw = documents.request(previewKey(a), { a, lookup }, resolve);
    signal.addEventListener("abort", () => { withdraw(); resolve(null); }, { once: true });
  });
}, 12, 64);

export function requestHtmlThumbnail(asset: Asset, ready: (src: string | null) => void) {
  return cards.request(previewKey(asset), asset, result => ready(result || null));
}

export function forgetThumbnails() {
  cards.clear(null);
  thumbs.clear(null);
  for (const queue of [images, videos, models, samples]) queue.clear(null);
}

export const saveFontSample = async (a: Asset) => !!(await thumbnailFor(a));

/** Promise form, for one-off uses like the drag icon. */
export function thumbnailFor(a: Asset): Promise<string | null> {
  return new Promise((resolve) => {
    requestThumbnail(a, resolve);
  });
}

// One shared offscreen renderer for model thumbnails (models run one at a time).
let renderer: WebGLRenderer | null = null;

async function renderModelThumb({ a, lookup }: Job, signal: AbortSignal): Promise<string | null> {
  if (a.ext === "glb") {
    const png = await requestGlbThumbnail(assetUrl(a), a.size, signal);
    if (signal.aborted || png === null) return null;
    if (png) return api.saveThumbnail(a, lookup, png, []);
  }
  // Loaded on the first model thumbnail so three.js stays out of the startup bundle.
  const [THREE, { addLights, dispose, frame, loadModel }] = await Promise.all([import("three"), import("./models")]);
  // A lost context (a GPU reset, or too many 3D views open) draws nothing: start over with a new renderer.
  if (renderer?.getContext().isContextLost()) {
    renderer.dispose();
    renderer = null;
  }
  renderer ??= new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setSize(256, 256, false);
  const scene = new THREE.Scene();
  addLights(scene);
  const camera = new THREE.PerspectiveCamera(35, 1);
  if (signal.aborted) return null;
  const paths = new Set<string>();
  const { object } = await loadModel({ ...a, relPath: lookup.relPath ?? a.relPath }, renderer, paths);
  try {
    if (signal.aborted) return null;
    scene.add(object);
    frame(camera, object);
    renderer.render(scene, camera);
    if (renderer.getContext().isContextLost()) throw new Error("WebGL context lost");
    const blob = await new Promise<Blob | null>((r) => renderer!.domElement.toBlob(r, "image/png"));
    if (!blob) return null;
    const png = new Uint8Array(await blob.arrayBuffer());
    return signal.aborted ? null : api.saveThumbnail(a, lookup, png, [...paths]);
  } finally {
    dispose(object);
  }
}

const VIDEO_TIMEOUT_MS = 15000;

/** Grabs a frame ~10% in (at most 1 s) with a hidden <video>; null on an unsupported codec, an error or a timeout. */
function renderVideoThumb({ a, lookup }: Job, signal: AbortSignal): Promise<string | null> {
  const v = document.createElement("video");
  v.muted = true;
  v.preload = "auto";
  v.crossOrigin = "anonymous"; // the asset protocol is another origin; without this the canvas can't be read
  const next = (event: string) =>
    new Promise<void>((resolve, reject) => {
      v.addEventListener(event, () => resolve(), { once: true });
      v.addEventListener("error", () => reject(v.error), { once: true });
    });
  const grab = (async () => {
    const loaded = next("loadeddata");
    v.src = assetUrl(a);
    await loaded;
    if (!v.videoWidth || !v.videoHeight) return null;
    const seeked = next("seeked");
    v.currentTime = Math.min(1, (v.duration || 0) * 0.1);
    await seeked;
    const scale = Math.min(1, 256 / Math.max(v.videoWidth, v.videoHeight));
    const canvas = document.createElement("canvas");
    canvas.width = Math.round(v.videoWidth * scale);
    canvas.height = Math.round(v.videoHeight * scale);
    canvas.getContext("2d")!.drawImage(v, 0, 0, canvas.width, canvas.height);
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
    const png = blob && new Uint8Array(await blob.arrayBuffer());
    return png && !signal.aborted ? api.saveThumbnail(a, lookup, png) : null;
  })();
  let timer: ReturnType<typeof setTimeout>;
  const timeout = new Promise<null>((r) => {
    timer = setTimeout(() => r(null), VIDEO_TIMEOUT_MS);
    signal.addEventListener("abort", () => r(null), { once: true });
  });
  return Promise.race([grab, timeout])
    .catch(() => null)
    .finally(() => {
      // Frees the decoder right away instead of at garbage collection.
      clearTimeout(timer);
      v.removeAttribute("src");
      v.load();
    });
}

/** The AI sample stays distinct from the live, scalable font on a card. */
function renderFontSample({ a, lookup }: Job, signal: AbortSignal): Promise<string | null> {
  return new Promise((resolve) => {
    const release = holdFont(a, assetUrl(a), (family) => {
      void (async () => {
        if (!family || signal.aborted) return null;
        const canvas = document.createElement("canvas");
        canvas.width = 256;
        canvas.height = 96;
        const ctx = canvas.getContext("2d")!;
        ctx.fillStyle = "#fff";
        ctx.fillRect(0, 0, 256, 96);
        ctx.fillStyle = "#111";
        ctx.textBaseline = "middle";
        ctx.font = `28px "${family}"`;
        ctx.fillText("Aa Bb 123", 12, 30);
        ctx.font = `20px "${family}"`;
        ctx.fillText("The quick brown fox", 12, 70);
        const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, "image/png"));
        if (!blob) return null;
        const png = new Uint8Array(await blob.arrayBuffer());
        return signal.aborted ? null : api.saveThumbnail(a, lookup, png);
      })()
        .catch(() => null)
        .then((ok) => {
          release();
          resolve(ok);
        });
    });
  });
}
