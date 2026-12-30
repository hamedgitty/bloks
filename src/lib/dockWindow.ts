// The address a side dock panel's own window loads, read back by the page
// (src/components/dock/DockWindow.tsx, electron/dock-window.mjs). No React
// and no page: the tests read it.
import type { TraceAsk } from "./traceView.ts";

export type DockWindowPanel = "docs" | "changes" | "tasks" | "browser" | "computer" | "trace";
const PANELS: readonly string[] = ["docs", "changes", "tasks", "browser", "computer", "trace"];

export interface DockWindowFor {
  panel: DockWindowPanel;
  botId: string;
  laneId: string;
  /** The turn a timeline was opened on, or when it was; absent for the
   * newest one. */
  ask?: TraceAsk;
}

const ID = /^[\w-]{1,64}$/;

/** What a dock window is asked with: a panel, whose, and for a timeline
 * the turn that was on it. */
export function dockWindowAsk(panel: DockWindowPanel, botId: string, laneId: string, ask: TraceAsk = {}): Omit<DockWindowFor, "ask"> & { turnId?: string; from?: number; to?: number } {
  return {
    panel,
    botId,
    laneId,
    ...(panel === "trace" && ask.turnId ? { turnId: ask.turnId } : {}),
    ...(panel === "trace" && ask.window ? { from: Math.floor(ask.window.from), to: Math.ceil(ask.window.to) } : {}),
  };
}

/** The same as an address, for a browser tab's popup. The desktop app
 * writes its own, checked again on its side (electron/dock-window.mjs). */
export function dockWindowAddress(target: ReturnType<typeof dockWindowAsk>): string {
  const q = new URLSearchParams({ dock: target.panel, agent: target.botId, lane: target.laneId });
  if (target.turnId) q.set("turn", target.turnId);
  if (target.from !== undefined && target.to !== undefined) {
    q.set("from", String(target.from));
    q.set("to", String(target.to));
  }
  return q.toString();
}

/** What a dock window was opened for, if the address names it. */
export function dockWindowFor(search: string): DockWindowFor | null {
  const q = new URLSearchParams(search);
  const panel = q.get("dock") ?? "";
  const botId = q.get("agent") ?? "";
  const laneId = q.get("lane") ?? "";
  if (!PANELS.includes(panel)) return null;
  if (!ID.test(botId) || !ID.test(laneId)) return null;
  const target = { panel: panel as DockWindowPanel, botId, laneId };
  if (panel !== "trace") return target;
  const turnId = q.get("turn");
  if (turnId !== null && !ID.test(turnId)) return null;
  const from = Number(q.get("from"));
  const to = Number(q.get("to"));
  const window = q.has("from") && Number.isSafeInteger(from) && Number.isSafeInteger(to) && from > 0 && from <= to ? { from, to } : null;
  if (q.has("from") && !window) return null;
  return turnId || window ? { ...target, ask: { ...(turnId ? { turnId } : {}), ...(window ? { window } : {}) } } : target;
}
