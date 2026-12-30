import library from "linkedom/worker?raw";
import guest from "./guest.js?raw";
import { startEngine, Unsupported, type Step } from "./engine";

// One worker and interpreter per run. The UI terminates the entire worker on Stop or timeout.
let step: Awaited<ReturnType<typeof startEngine>> | undefined;
self.onmessage = async ({ data }: MessageEvent<Step & { source?: string; imageKeys?: string[] }>) => {
  try {
    const { source, imageKeys, ...input } = data;
    if (source !== undefined) step = await startEngine(source, library, guest, input, imageKeys);
    if (!step) throw Error("not running");
    self.postMessage({ output: step(input) });
  } catch (error) {
    self.postMessage({ error: error instanceof Unsupported ? "runBlocked" : "runFailed" });
  }
};
