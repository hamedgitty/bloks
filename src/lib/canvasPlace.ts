// Where a canvas is looked at from: all of it in view the first time, and
// after that where the person left it, on this device, separately for the
// page and for the side panel, which are different sizes of window onto
// the same board.
//
// Numbers in, numbers out, so the tests read all of it.

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What stands over the board's edges, which nothing should open under. */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** A place on the board, in the middle of the window, and how near. */
export interface Spot {
  x: number;
  y: number;
  zoom: number;
}

/** The board's own numbers for a view. */
export interface Scroll {
  scrollX: number;
  scrollY: number;
  zoom: number;
}

const NEAREST = 1;
const FURTHEST = 0.1;

export function boundsOf(elements: ReadonlyArray<{ x: number; y: number; width: number; height: number; isDeleted?: boolean }>): Box | null {
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const e of elements) {
    if (e.isDeleted) continue;
    left = Math.min(left, e.x);
    top = Math.min(top, e.y);
    right = Math.max(right, e.x + e.width);
    bottom = Math.max(bottom, e.y + e.height);
  }
  return Number.isFinite(left) ? { x: left, y: top, width: right - left, height: bottom - top } : null;
}

/** All of it in view, no nearer than its own size: a board with one note
 * on it shows a note, not a wall of yellow. */
export function fit(box: Box | null, size: { width: number; height: number }, insets: Insets): Scroll {
  const room = { width: Math.max(80, size.width - insets.left - insets.right), height: Math.max(80, size.height - insets.top - insets.bottom) };
  const middle = { x: insets.left + room.width / 2, y: insets.top + room.height / 2 };
  if (!box) return { scrollX: middle.x, scrollY: middle.y, zoom: 1 };
  const zoom = Math.min(NEAREST, Math.max(FURTHEST, Math.min(room.width / Math.max(1, box.width), room.height / Math.max(1, box.height))));
  return { scrollX: middle.x / zoom - (box.x + box.width / 2), scrollY: middle.y / zoom - (box.y + box.height / 2), zoom };
}

export function spotOf(view: Scroll, size: { width: number; height: number }): Spot {
  return { x: size.width / 2 / view.zoom - view.scrollX, y: size.height / 2 / view.zoom - view.scrollY, zoom: view.zoom };
}

export function scrollTo(spot: Spot, size: { width: number; height: number }): Scroll {
  return { scrollX: size.width / 2 / spot.zoom - spot.x, scrollY: size.height / 2 / spot.zoom - spot.y, zoom: spot.zoom };
}

/** Whether anything on the board is in view from there. */
export function shows(view: Scroll, size: { width: number; height: number }, elements: ReadonlyArray<{ x: number; y: number; width: number; height: number; isDeleted?: boolean }>): boolean {
  const [left, top] = [-view.scrollX, -view.scrollY];
  const [right, bottom] = [left + size.width / view.zoom, top + size.height / view.zoom];
  return elements.some((e) => !e.isDeleted && e.x < right && e.x + e.width > left && e.y < bottom && e.y + e.height > top);
}

const KEY = "bloks-canvas-places";
/** Canvases whose place is remembered, the ones looked at last. */
const KEPT = 40;

export type Surface = "page" | "panel";

function kept(): Array<[string, Spot]> {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw.filter((r): r is [string, Spot] => {
      const spot = Array.isArray(r) ? (r[1] as Partial<Spot> | null) : null;
      return typeof r?.[0] === "string" && Boolean(spot) && [spot!.x, spot!.y, spot!.zoom].every((n) => typeof n === "number" && Number.isFinite(n)) && spot!.zoom! >= 0.05 && spot!.zoom! <= 40;
    });
  } catch {
    return [];
  }
}

export function lastSpot(canvasId: string, surface: Surface): Spot | null {
  return kept().find(([key]) => key === `${canvasId}/${surface}`)?.[1] ?? null;
}

export function keepSpot(canvasId: string, surface: Surface, spot: Spot) {
  const key = `${canvasId}/${surface}`;
  const round = (n: number) => Math.round(n * 1000) / 1000;
  const next = [[key, { x: round(spot.x), y: round(spot.y), zoom: round(spot.zoom) }], ...kept().filter(([k]) => k !== key)].slice(0, KEPT);
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* storage refused: it opens with everything in view */
  }
}

/** The little of an element that centring its words needs. */
interface Holding {
  id: string;
  type: string;
  x: number;
  y: number;
  width: number;
  height: number;
  containerId?: string | null;
  textAlign?: string;
  verticalAlign?: string;
}

/**
 * Words back in the middle of the shape they are in, after being measured
 * again. Words that wrapped into another line keep the corner they had, and
 * so sit low or to one side of a shape that has not moved. An arrow's label
 * is left alone: it belongs to a point along the arrow, not to its box.
 */
export function centred<T extends Holding>(elements: readonly T[]): T[] {
  const byId = new Map(elements.map((e) => [e.id, e] as const));
  return elements.map((e) => {
    const box = e.type === "text" && e.containerId ? byId.get(e.containerId) : undefined;
    if (!box || box.type === "arrow" || box.type === "line") return e;
    const x = e.textAlign === "center" ? box.x + (box.width - e.width) / 2 : e.x;
    const y = e.verticalAlign === "middle" ? box.y + (box.height - e.height) / 2 : e.y;
    return Math.abs(x - e.x) < 0.5 && Math.abs(y - e.y) < 0.5 ? e : { ...e, x, y };
  });
}
