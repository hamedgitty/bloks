// The Library as the server lists it (server/library-routes.ts), read
// again whenever the stream says it changed: a file carded in a
// conversation, a star, a collection, a canvas made, renamed or drawn on.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, useStore } from "@/state/store";
import type { LibraryData } from "@/lib/library";

export function useLibrary(): { data: LibraryData | null; failed: boolean; reload: () => void } {
  const { state } = useStore();
  const tick = state.ticks.library ?? 0;
  const [data, setData] = useState<LibraryData | null>(null);
  const [failed, setFailed] = useState(false);
  const [asked, setAsked] = useState(0);
  // only the newest answer is drawn: a slow read never replaces a newer one
  const latest = useRef(0);
  useEffect(() => {
    const n = ++latest.current;
    api("/api/library")
      .then((got: LibraryData) => {
        if (n !== latest.current) return;
        setData({ agents: got.agents ?? [], collections: got.collections ?? [], files: got.files ?? [], canvases: got.canvases ?? [] });
        setFailed(false);
      })
      .catch(() => n === latest.current && setFailed(true));
  }, [tick, asked]);
  const reload = useCallback(() => setAsked((n) => n + 1), []);
  return { data, failed, reload };
}
