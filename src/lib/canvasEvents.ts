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
  /** The agent that drew, when one did, by id. */
  botId: string | null;
  added: string[];
  /** What it changed that was already there. */
  edited: string[];
  removed: number;
  /** The change itself, by the id that takes it back. */
  change: string | null;
  n: number;
}

const latest = new Map<string, CanvasChange>();
const listeners = new Set<() => void>();
let count = 0;

/** A frame off the stream, kept if it is about a canvas. */
export function noteCanvasFrame(frame: { kind?: unknown; id?: unknown; by?: unknown; botId?: unknown; added?: unknown; edited?: unknown; removed?: unknown; change?: unknown }): CanvasChange | null {
  const ids = (list: unknown) => (Array.isArray(list) ? list.filter((a): a is string => typeof a === "string") : []);
  if (frame.kind !== "canvas" || typeof frame.id !== "string") return null;
  const change: CanvasChange = {
    id: frame.id,
    by: typeof frame.by === "string" ? frame.by : "",
    botId: typeof frame.botId === "string" ? frame.botId : null,
    added: ids(frame.added),
    edited: ids(frame.edited),
    removed: typeof frame.removed === "number" ? frame.removed : 0,
    change: typeof frame.change === "string" ? frame.change : null,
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
