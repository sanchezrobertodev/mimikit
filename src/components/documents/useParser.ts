import { useEffect, useState } from "react";

// A new asset, a closed viewer or a long parse terminates the entire worker.
export function useParser<T>(create: () => Worker, text: string, ext: string) {
  const [result, save] = useState<T | null>();
  useEffect(() => {
    save(undefined);
    let worker: Worker;
    try {
      worker = create();
    } catch {
      save(null);
      return;
    }
    let live = true;
    const stop = () => {
      live = false;
      clearTimeout(timer);
      worker.terminate();
    };
    const finish = (value: T | null) => {
      if (live) save(value);
      stop();
    };
    const timer = window.setTimeout(() => finish(null), 2500);
    worker.onmessage = (e) => finish(e.data);
    worker.onerror = () => finish(null);
    worker.postMessage(ext ? { text, ext } : text);
    return stop;
  }, [create, text, ext]);
  return result;
}
