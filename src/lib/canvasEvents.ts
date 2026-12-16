// What the stream says about canvases (server/library-routes.ts), for an
// open canvas to act on: which one changed, who changed it and, when an
// agent added to it, what. The store hears the frame; the canvas on
// screen reads the newest one for its own id, once each (`n`).
//
// No React here except the hook at the end; the tests read the rest.
import { useSyncExternalStore } from "react";

export interface CanvasChange {
  id: string;
  /** "you" for the person's own save, or the agent's name. */
  by: string;
  added: string[];
  n: number;
}

const latest = new Map<string, CanvasChange>();
const listeners = new Set<() => void>();
let count = 0;

/** A frame off the stream, kept if it is about a canvas. */
export function noteCanvasFrame(frame: { kind?: unknown; id?: unknown; by?: unknown; added?: unknown }): CanvasChange | null {
  if (frame.kind !== "canvas" || typeof frame.id !== "string") return null;
  const change: CanvasChange = {
    id: frame.id,
    by: typeof frame.by === "string" ? frame.by : "",
    added: Array.isArray(frame.added) ? frame.added.filter((a): a is string => typeof a === "string") : [],
    n: ++count,
  };
  latest.set(frame.id, change);
  for (const listener of listeners) listener();
  return change;
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/** The newest change the stream said of one canvas, or null. */
export function useCanvasChange(id: string | null): CanvasChange | null {
  return useSyncExternalStore(subscribe, () => (id ? (latest.get(id) ?? null) : null), () => null);
}
