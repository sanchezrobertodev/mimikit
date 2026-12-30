// Limits apply to automatic thumbnails only. The full viewer is a separate, explicit action.
export const MAX_GLB_BYTES = 128 * 1024 * 1024;
const MAX_GEOMETRY_BYTES = 192 * 1024 * 1024;
const components: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };

type Resource = { uri?: string };
type Meshopt = { count: number; byteStride: number };
type Glb = {
  buffers?: Resource[];
  images?: Resource[];
  textures?: unknown[];
  extensionsUsed?: string[];
  accessors?: { count: number; type: string }[];
  bufferViews?: { byteLength: number; extensions?: Record<string, Meshopt> }[];
};

/** Inspect the loader's JSON before it allocates geometry or requests any dependencies. */
export function glbRoute(json: Glb): "worker" | "fallback" | "skip" {
  if ((json.images?.length ?? 0) > 64 || (json.textures?.length ?? 0) > 64) return "skip";
  // A small compressed file may expand into many times its disk footprint.
  let views = 0;
  for (const view of json.bufferViews ?? []) {
    const bytes = view.byteLength;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || (views += bytes) > MAX_GEOMETRY_BYTES) return "skip";
    const ext = view.extensions?.EXT_meshopt_compression ?? view.extensions?.KHR_meshopt_compression;
    if (ext && ext.count * ext.byteStride !== bytes) return "skip";
  }
  let expanded = 0;
  for (const { count, type } of json.accessors ?? []) {
    // Allow for conversion to floats, including sparse accessors with no backing view.
    const bytes = count * components[type] * 4;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || (expanded += bytes) > MAX_GEOMETRY_BYTES) return "skip";
  }
  // Keep external resources on the original dependency-tracked path. The specialized
  // Draco and Basis decoders also have their own worker setup there.
  const linked = (item: Resource) => item.uri !== undefined;
  if (json.images?.some(linked) || json.buffers?.some(linked) ||
      json.extensionsUsed?.some((name) => name === "KHR_draco_mesh_compression" || name === "KHR_texture_basisu")) return "fallback";
  return "worker";
}
