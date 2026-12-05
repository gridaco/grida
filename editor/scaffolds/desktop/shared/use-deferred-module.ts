"use client";

import { useEffect, useState } from "react";

/** Load a renderer module after mount so sibling UI can continue rendering. */
export function useDeferredModule<T extends object>(
  load: () => Promise<T>,
  failureMessage: string
): T | "error" | undefined {
  const [module, setModule] = useState<T | "error">();
  useEffect(() => {
    let active = true;
    // The loader returns the whole import promise, including asset preload.
    void load().then(
      (loaded) => {
        if (active) setModule(loaded);
      },
      (error: unknown) => {
        if (!active) return;
        console.error(failureMessage, error);
        setModule("error");
      }
    );
    return () => {
      active = false;
    };
  }, [load, failureMessage]);
  return module;
}
