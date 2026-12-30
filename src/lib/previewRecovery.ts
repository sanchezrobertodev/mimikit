/** A rejected React.lazy import remains rejected for the lifetime of that module. */
export class PreviewImportFailure extends Error {
  constructor(cause: unknown) {
    super("Viewer module could not be loaded", { cause });
  }
}

export async function previewImport<T>(promise: Promise<T>) {
  try {
    return await promise;
  } catch (error) {
    throw new PreviewImportFailure(error);
  }
}

export function previewRecovery(error: unknown): "reload" | "retry" {
  if (error instanceof PreviewImportFailure) return "reload";
  // Covers transitive lazy imports in format-specific viewers too.
  return error instanceof Error && /dynamically imported module|importing a module script failed|unable to preload css/i.test(error.message)
    ? "reload" : "retry";
}
