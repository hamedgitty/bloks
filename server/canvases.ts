// Canvases: boards the person and their agents draw on together.
//
// A canvas is an Excalidraw scene (the app draws it, src/components/canvas),
// kept here as the scene's elements plus its name and when it was made and
// last changed. The person's window saves what they draw a moment after
// they stop; an agent adds to it with `bloks canvas add`, and reads it back
// with `bloks canvas read`, which says what is on it in a few lines before
// handing over the elements themselves.
//
// Two of them can change one canvas at once, so a save is never "here is
// the whole canvas now". Every element carries a version that goes up with
// each change to it, and a save is merged into what is kept element by
// element: the higher version wins, and the same version is settled by the
// element's own random nonce, the way Excalidraw settles it between two
// windows. A note an agent added while the person was dragging a box is
// kept, and so is the box where they left it. Last write per element wins;
// nothing finer is needed for a board two or three hands share.
//
// A deleted element stays as a tombstone (Excalidraw marks it deleted and
// bumps its version), so a window that had not heard of the deletion yet
// cannot bring it back. The oldest tombstones go once there are many.
//
// What an agent draws carries its name, and each change an agent makes is
// kept with what was there before it, so the person can take back the last
// thing an agent did without losing anything they drew since.
//
// Pictures on a canvas are kept beside it, one file each, never inside the
// scene: a scene is saved on every pause, and a photograph in it would be
// sent every time.
//
// On disk, in the workspace's data folder:
//   canvases/<id>.json          the scene, its name and its times
//   canvases/<id>.files/<file>  each picture on it, as its bytes
//   canvases/<id>.undo.json     what agents last changed, to take it back
import { randomBytes } from "node:crypto";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { isRecord, readSaved, writeFileAtomic } from "./atomic-write.ts";
import { layoutDiagram, readFlow, type Direction, type Place } from "./canvas-layout.ts";

/** One element of a scene, as Excalidraw writes it. Only the fields the
 * merge and the summary read are named; the rest travel as they are. */
export interface SceneElement {
  id: string;
  type: string;
  version: number;
  versionNonce: number;
  isDeleted?: boolean;
  [field: string]: unknown;
}

export interface CanvasFile {
  mimeType: string;
  created: number;
  size: number;
}

export interface CanvasMeta {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  /** Elements on it now, deleted ones not counted. */
  elements: number;
  /** The agents whose drawing is on it, the one with the most first. */
  authors: Author[];
  /** The last thing an agent changed here, while it can be taken back. */
  undo?: { id: string; by: string; botId: string; at: number };
}

/** The agent a thing on a canvas was drawn by. */
export interface Author {
  id: string;
  name: string;
}

export interface CanvasDoc {
  id: string;
  name: string;
  createdAt: number;
  updatedAt: number;
  elements: SceneElement[];
  /** The little of the view that belongs to the canvas, not the window. */
  appState: { viewBackgroundColor?: string };
  files: Record<string, CanvasFile>;
}

const ID = /^cv-[a-z0-9]{8,32}$/;
/** Excalidraw's element and file ids: nanoid's alphabet. */
const ELEMENT_ID = /^[\w-]{1,80}$/;
export const MAX_NAME = 80;
/** A board with more than this is a database, and a slow one. */
export const MAX_ELEMENTS = 10_000;
/** Tombstones kept for windows that have not heard of a deletion yet. */
export const MAX_TOMBSTONES = 2_000;
/** Most elements an agent adds at once. */
export const MAX_ADD = 50;
/** One picture on a canvas. */
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
const IMAGE_MIME = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;

export const isCanvasId = (id: unknown): id is string => typeof id === "string" && ID.test(id);
export const isFileId = (id: unknown): id is string => typeof id === "string" && ELEMENT_ID.test(id);

/** A name as a canvas keeps it: one line, trimmed, not too long. */
export function canvasName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return name ? name.slice(0, MAX_NAME) : null;
}

/** An element as a save may carry it, or null: an object with an id, a
 * type and a version, which is all the merge needs to be right. */
export function cleanElement(raw: unknown): SceneElement | null {
  if (!isRecord(raw)) return null;
  const { id, type, version, versionNonce } = raw;
  if (typeof id !== "string" || !ELEMENT_ID.test(id)) return null;
  if (typeof type !== "string" || !/^[a-z]{1,24}$/.test(type) || type === "selection") return null;
  if (typeof version !== "number" || !Number.isFinite(version) || version < 0) return null;
  const nonce = typeof versionNonce === "number" && Number.isFinite(versionNonce) ? versionNonce : 0;
  return { ...raw, id, type, version, versionNonce: nonce } as SceneElement;
}

/** Whether `incoming` is the later of two copies of one element. */
export function wins(incoming: SceneElement, kept: SceneElement): boolean {
  if (incoming.version !== kept.version) return incoming.version > kept.version;
  // the same version written twice: the lower nonce, as Excalidraw's own
  // reconciliation picks, so every side lands on the same copy
  return incoming.versionNonce < kept.versionNonce;
}

/**
 * Two lists of elements as one: every element either side has, the later
 * copy of each, in the order the kept list had them with new ones after.
 * Says whether anything kept changed.
 */
export function mergeElements(kept: readonly SceneElement[], incoming: readonly SceneElement[]): { elements: SceneElement[]; changed: boolean } {
  const byId = new Map(kept.map((e) => [e.id, e] as const));
  const fresh = new Map<string, SceneElement>();
  let changed = false;
  for (const element of incoming) {
    const was = byId.get(element.id) ?? fresh.get(element.id);
    if (was && !wins(element, was)) continue;
    if (byId.has(element.id)) byId.set(element.id, element);
    else fresh.set(element.id, element);
    changed = true;
  }
  const elements = [...kept.map((e) => byId.get(e.id)!), ...fresh.values()];
  return { elements: pruneTombstones(elements), changed };
}

/** Keeps the newest MAX_TOMBSTONES deleted elements, by when each was
 * last changed, and every live one. */
function pruneTombstones(elements: SceneElement[]): SceneElement[] {
  const dead = elements.filter((e) => e.isDeleted);
  if (dead.length <= MAX_TOMBSTONES) return elements;
  const updated = (e: SceneElement) => (typeof e.updated === "number" ? e.updated : 0);
  const keep = new Set(dead.sort((a, b) => updated(b) - updated(a)).slice(0, MAX_TOMBSTONES).map((e) => e.id));
  return elements.filter((e) => !e.isDeleted || keep.has(e.id));
}

const live = (elements: readonly SceneElement[]) => elements.filter((e) => !e.isDeleted);

/** Who drew an element, when an agent did: `customData.by`, which
 * Excalidraw carries along untouched. */
export function authorOf(e: SceneElement): Author | null {
  const by = isRecord(e.customData) && isRecord(e.customData.by) ? e.customData.by : null;
  return by && typeof by.id === "string" && typeof by.name === "string" && by.id ? { id: by.id.slice(0, 80), name: by.name.slice(0, 80) } : null;
}

// ── what an agent adds ─────────────────────────────────────────────────

/** The colours a note may be, by the name an agent writes. Excalidraw's
 * own light fills, so they read the same in its dark mode. */
export const NOTE_COLORS: Record<string, string> = {
  yellow: "#ffec99",
  blue: "#a5d8ff",
  green: "#b2f2bb",
  red: "#ffc9c9",
  purple: "#d0bfff",
  orange: "#ffd8a8",
  grey: "#e9ecef",
  white: "#ffffff",
};

const INK = "#1e1e1e";
const FONT_SIZE = 20;
const LINE_HEIGHT = 1.25;
/** What a board is called, written over it. */
const TITLE_SIZE = 36;
/** Excalifont, the hand-drawn face a new Excalidraw text gets. */
const FONT = 5;
/** Room between a box's edge and its words, as Excalidraw keeps it. */
const PAD = 5;
/** About how wide a character of the hand-drawn face is at 20px. The
 * window measures the real width when it draws the canvas; this only has
 * to be near enough that a note is the right size until then. */
const CHAR = 11.5;

/** What an agent asked to add, one thing at a time. */
export type AddItem =
  | { kind: "note"; text: string; color?: string; x?: number; y?: number; ref?: string }
  | { kind: "text"; text: string; size?: number; x?: number; y?: number; ref?: string }
  | { kind: "box" | "ellipse" | "diamond"; text?: string; w?: number; h?: number; color?: string; x?: number; y?: number; ref?: string }
  | { kind: "arrow"; from: string; to: string; text?: string; ref?: string }
  | { kind: "diagram"; nodes: DiagramNode[]; edges: Array<{ from: string; to: string; text?: string }>; direction: Direction; x?: number; y?: number; ref?: string }
  | { kind: "board"; columns: Array<{ title: string; color?: string; cards: string[] }>; x?: number; y?: number; ref?: string }
  | { kind: "image"; fileId: string; mime: string; width: number; height: number; artifact?: { botId: string; name: string }; x?: number; y?: number; ref?: string }
  | { kind: "file"; title: string; detail: string; link: string; artifact: { botId: string; name: string }; x?: number; y?: number; ref?: string };

export interface DiagramNode {
  id: string;
  text: string;
  shape: "box" | "ellipse" | "diamond";
  color?: string;
}

/** Most things in one diagram, and most arrows; and most columns and
 * cards on one board. Past these it is not a drawing anybody reads. */
export const MAX_NODES = 60;
const MAX_EDGES = 120;
const MAX_COLUMNS = 10;
const MAX_CARDS = 60;

const newId = () => randomBytes(12).toString("base64url").replace(/[^\w-]/g, "").slice(0, 20);
const seed = () => randomBytes(4).readUInt32BE(0) % 2_000_000_000;

function base(type: string, x: number, y: number, width: number, height: number, now: number, extra: Record<string, unknown> = {}): SceneElement {
  return {
    id: newId(),
    type,
    x: Math.round(x),
    y: Math.round(y),
    width: Math.round(width),
    height: Math.round(height),
    angle: 0,
    strokeColor: INK,
    backgroundColor: "transparent",
    fillStyle: "solid",
    strokeWidth: 2,
    strokeStyle: "solid",
    roughness: 1,
    opacity: 100,
    groupIds: [],
    frameId: null,
    index: null,
    roundness: null,
    seed: seed(),
    version: 1,
    versionNonce: seed(),
    isDeleted: false,
    boundElements: null,
    updated: now,
    link: null,
    locked: false,
    ...extra,
  };
}

/** Words broken into lines no wider than `width`, by whole words where a
 * word fits, as Excalidraw wraps a box's words. */
export function wrapWords(text: string, width: number): string[] {
  const per = Math.max(4, Math.floor(width / CHAR));
  const lines: string[] = [];
  for (const paragraph of text.split("\n")) {
    let line = "";
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const parts = word.length > per ? (word.match(new RegExp(`.{1,${per}}`, "g")) ?? [word]) : [word];
      for (const part of parts) {
        if (!line) line = part;
        else if (line.length + 1 + part.length <= per) line += ` ${part}`;
        else {
          lines.push(line);
          line = part;
        }
      }
    }
    lines.push(line);
  }
  return lines;
}

function textOf(lines: string[], original: string, x: number, y: number, now: number, extra: Record<string, unknown> = {}): SceneElement {
  const width = Math.max(...lines.map((l) => l.length), 1) * CHAR;
  const height = lines.length * FONT_SIZE * LINE_HEIGHT;
  return base("text", x, y, width, height, now, {
    text: lines.join("\n"),
    originalText: original,
    fontSize: FONT_SIZE,
    fontFamily: FONT,
    textAlign: "left",
    verticalAlign: "top",
    containerId: null,
    autoResize: true,
    lineHeight: LINE_HEIGHT,
    ...extra,
  });
}

/** A shape with its words inside it, bound the way Excalidraw binds a
 * label, so moving the shape moves the words. */
function labelled(shape: SceneElement, words: string, now: number): SceneElement[] {
  if (!words.trim()) return [shape];
  const width = (shape.width as number) - PAD * 2;
  const lines = wrapWords(words, width);
  const height = lines.length * FONT_SIZE * LINE_HEIGHT;
  const label = textOf(lines, words, (shape.x as number) + PAD, (shape.y as number) + ((shape.height as number) - height) / 2, now, {
    containerId: shape.id,
    textAlign: "center",
    verticalAlign: "middle",
    width,
  });
  shape.boundElements = [{ id: label.id, type: "text" }];
  return [shape, label];
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

const boxOf = (e: SceneElement): Box => ({ x: Number(e.x) || 0, y: Number(e.y) || 0, width: Number(e.width) || 0, height: Number(e.height) || 0 });

/** Air between a thing and the end of an arrow at it. */
const GAP = 6;

const middleOf = (box: Box): Place => ({ x: box.x + box.width / 2, y: box.y + box.height / 2 });

/** Where a line from a thing's centre toward a point leaves it, by the
 * thing's own outline, with a little air left before it. */
function edge(of: SceneElement, toward: Place): Place {
  const box = boxOf(of);
  const c = middleOf(box);
  const dx = toward.x - c.x;
  const dy = toward.y - c.y;
  const length = Math.hypot(dx, dy);
  if (!length) return c;
  const [w, h] = [Math.max(1, box.width / 2), Math.max(1, box.height / 2)];
  const out =
    of.type === "ellipse"
      ? 1 / Math.hypot(dx / w, dy / h)
      : of.type === "diamond"
        ? 1 / (Math.abs(dx) / w + Math.abs(dy) / h)
        : Math.min(dx ? w / Math.abs(dx) : Infinity, dy ? h / Math.abs(dy) : Infinity);
  // never past the point it is heading for, however close that is
  const scale = Math.min(out + GAP / length, Math.max(out, 0.98));
  return { x: c.x + dx * scale, y: c.y + dy * scale };
}

/** An arrow's way from one thing to another through the points it bends
 * at, as Excalidraw keeps it: a corner, a size, and points from there. */
function route(from: SceneElement, to: SceneElement, bends: readonly Place[] = []) {
  const start = edge(from, bends[0] ?? middleOf(boxOf(to)));
  const end = edge(to, bends[bends.length - 1] ?? middleOf(boxOf(from)));
  const way = [start, ...bends, end];
  const points = way.map((p) => [Math.round(p.x - start.x), Math.round(p.y - start.y)] as [number, number]);
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  return { x: Math.round(start.x), y: Math.round(start.y), width: Math.max(...xs) - Math.min(...xs), height: Math.max(...ys) - Math.min(...ys), points };
}

/** The middle of an arrow, where its words sit: its middle point, or
 * halfway along the middle stretch. */
function midway(at: { x: number; y: number; points: ReadonlyArray<readonly [number, number]> }): Place {
  const n = at.points.length;
  const [a, b] = n % 2 ? [at.points[(n - 1) / 2], at.points[(n - 1) / 2]] : [at.points[n / 2 - 1], at.points[n / 2]];
  return { x: at.x + (a[0] + b[0]) / 2, y: at.y + (a[1] + b[1]) / 2 };
}

/** An arrow from one thing to another, with its words when it has some. */
function joined(from: SceneElement, to: SceneElement, words: string | undefined, bends: readonly Place[], now: number): SceneElement[] {
  const way = route(from, to, bends);
  const arrow = base("arrow", way.x, way.y, way.width, way.height, now, {
    points: way.points,
    lastCommittedPoint: null,
    startBinding: { elementId: from.id, focus: 0, gap: GAP },
    endBinding: { elementId: to.id, focus: 0, gap: GAP },
    startArrowhead: null,
    endArrowhead: "arrow",
    elbowed: false,
    roundness: { type: 2 },
  });
  if (!words?.trim()) return [arrow];
  const lines = wrapWords(words, 200);
  const middle = midway(way);
  const label = textOf(lines, words, 0, 0, now, { containerId: arrow.id, textAlign: "center", verticalAlign: "middle" });
  label.x = Math.round(middle.x - (label.width as number) / 2);
  label.y = Math.round(middle.y - (label.height as number) / 2);
  arrow.boundElements = [{ id: label.id, type: "text" }];
  return [arrow, label];
}

/** How big a shape in a diagram is for its words. */
function nodeSize(node: DiagramNode): { width: number; height: number } {
  const longest = Math.max(...node.text.split(/\s+/).map((w) => w.length), 1) * CHAR;
  const all = Math.max(...node.text.split("\n").map((l) => l.length), 1) * CHAR;
  let width = Math.min(Math.max(longest, Math.min(all, 210)) + 40, 320);
  // the corners of these two hold no words, so both are drawn bigger
  if (node.shape === "ellipse") width *= 1.25;
  if (node.shape === "diamond") width *= 1.5;
  const inside = node.shape === "box" ? width - PAD * 2 : width * (node.shape === "diamond" ? 0.5 : 0.7);
  const lines = wrapWords(node.text, inside).length * FONT_SIZE * LINE_HEIGHT;
  const height = node.shape === "box" ? lines + 36 : node.shape === "ellipse" ? lines * 1.4 + 40 : lines * 2 + 50;
  return { width: Math.round(Math.max(120, width)), height: Math.round(Math.max(64, height)) };
}

/** The empty space below what is on the canvas, where new things go
 * when the agent did not say where. */
function freeSpot(elements: readonly SceneElement[]): { x: number; y: number } {
  const shown = live(elements).filter((e) => e.type !== "arrow" && e.type !== "line" && !(e.type === "text" && e.containerId));
  if (!shown.length) return { x: 0, y: 0 };
  let minX = Infinity;
  let maxY = -Infinity;
  for (const e of shown) {
    const b = boxOf(e);
    minX = Math.min(minX, b.x);
    maxY = Math.max(maxY, b.y + b.height);
  }
  return { x: Math.round(minX), y: Math.round(maxY + 80) };
}

/** A position the agent gave, or none: numbers on the canvas, kept in
 * bounds a person could scroll to. */
const at = (n: unknown): number | undefined => (typeof n === "number" && Number.isFinite(n) ? Math.max(-1e6, Math.min(1e6, n)) : undefined);

export class AddRefused extends Error {}

/**
 * Turns what an agent asked to add into elements on the canvas: new ones
 * appended, and the shapes an arrow joins told about it. An arrow names
 * what it joins by an element id already on the canvas, or by the `ref`
 * of something added earlier in the same call. Things given no place go
 * in a row below whatever is there, four to a row.
 */
export function buildElements(existing: readonly SceneElement[], items: readonly AddItem[], now: number, by?: Author): { added: SceneElement[]; touched: SceneElement[]; ids: Array<{ ref?: string; id: string; kind: string }> } {
  const byId = new Map(live(existing).map((e) => [e.id, e] as const));
  const byRef = new Map<string, SceneElement>();
  const added: SceneElement[] = [];
  const touched = new Map<string, SceneElement>();
  const ids: Array<{ ref?: string; id: string; kind: string }> = [];
  const origin = freeSpot(existing);
  let cursor = { x: origin.x, y: origin.y, row: 0, tallest: 0 };
  const place = (item: { x?: number; y?: number }, width: number, height: number) => {
    const x = at(item.x);
    const y = at(item.y);
    if (x !== undefined && y !== undefined) return { x, y };
    const spot = { x: cursor.x, y: cursor.y };
    cursor = { ...cursor, x: cursor.x + width + 40, row: cursor.row + 1, tallest: Math.max(cursor.tallest, height) };
    if (cursor.row >= 4) cursor = { x: origin.x, y: cursor.y + cursor.tallest + 60, row: 0, tallest: 0 };
    return spot;
  };
  const find = (name: string): SceneElement | null => byRef.get(name) ?? byId.get(name) ?? null;
  /** A thing told about an arrow at it, so dragging it brings the arrow. */
  const tell = (end: SceneElement, arrow: SceneElement) => {
    const was = touched.get(end.id) ?? end;
    const bound = Array.isArray(was.boundElements) ? (was.boundElements as Array<{ id: string; type: string }>) : [];
    const next = { ...was, boundElements: [...bound, { id: arrow.id, type: "arrow" }] };
    // made in this call: changed in place, still its first version
    if (added.includes(was)) Object.assign(was, next);
    else touched.set(end.id, { ...next, version: was.version + 1, versionNonce: seed(), updated: now });
  };
  const keep = (made: SceneElement[]) => {
    for (const element of made) {
      if (by) element.customData = { ...(isRecord(element.customData) ? element.customData : {}), by: { id: by.id, name: by.name } };
      added.push(element);
      byId.set(element.id, element);
    }
  };
  /** Moves the row new things go in below one that was as tall as this. */
  const below = (height: number) => {
    cursor = { x: origin.x, y: cursor.y + Math.max(cursor.tallest, height) + 80, row: 0, tallest: 0 };
  };

  for (const item of items) {
    let made: SceneElement[];
    if (item.kind === "diagram") {
      const sizes = item.nodes.map((n) => ({ id: n.id, ...nodeSize(n) }));
      const laid = layoutDiagram(sizes, item.edges.map((e) => ({ from: e.from, to: e.to, labelled: Boolean(e.text) })), item.direction);
      const given = at(item.x) !== undefined && at(item.y) !== undefined;
      if (!given && cursor.row) below(0);
      const corner = given ? { x: at(item.x)!, y: at(item.y)! } : { x: cursor.x, y: cursor.y };
      const shapes = new Map<string, SceneElement>();
      for (const [n, node] of item.nodes.entries()) {
        const spot = laid.places.get(node.id)!;
        const type = node.shape === "box" ? "rectangle" : node.shape;
        const fill = NOTE_COLORS[node.color ?? "white"] ?? NOTE_COLORS.white;
        const shape = base(type, corner.x + spot.x, corner.y + spot.y, sizes[n].width, sizes[n].height, now, { backgroundColor: fill, roundness: { type: type === "rectangle" ? 3 : 2 } });
        keep(labelled(shape, node.text, now));
        shapes.set(node.id, shape);
        if (!byRef.has(node.id)) byRef.set(node.id, shape);
        ids.push({ ref: node.id, id: shape.id, kind: node.shape });
      }
      for (const [i, e] of item.edges.entries()) {
        const [from, to] = [shapes.get(e.from)!, shapes.get(e.to)!];
        const arrow = joined(from, to, e.text, laid.bends[i].map((p) => ({ x: corner.x + p.x, y: corner.y + p.y })), now);
        keep(arrow);
        tell(from, arrow[0]);
        tell(to, arrow[0]);
        ids.push({ id: arrow[0].id, kind: "arrow" });
      }
      if (!given) below(laid.height);
      continue;
    }
    if (item.kind === "board") {
      const given = at(item.x) !== undefined && at(item.y) !== undefined;
      if (!given && cursor.row) below(0);
      const corner = given ? { x: at(item.x)!, y: at(item.y)! } : { x: cursor.x, y: cursor.y };
      const width = 240;
      let tallest = 0;
      for (const [n, column] of item.columns.entries()) {
        const x = corner.x + n * (width + 32);
        const title = textOf(wrapWords(column.title, width), column.title, x, corner.y, now, { fontSize: 24, height: 30 });
        keep([title]);
        ids.push({ id: title.id, kind: "text" });
        let y = corner.y + 52;
        for (const card of column.cards) {
          const lines = wrapWords(card, width - PAD * 2);
          const height = Math.max(72, lines.length * FONT_SIZE * LINE_HEIGHT + 32);
          const fill = NOTE_COLORS[column.color ?? "yellow"] ?? NOTE_COLORS.yellow;
          const note = base("rectangle", x, y, width, height, now, { backgroundColor: fill, roundness: { type: 3 }, strokeWidth: 1 });
          keep(labelled(note, card, now));
          ids.push({ id: note.id, kind: "note" });
          y += height + 16;
        }
        tallest = Math.max(tallest, y - corner.y);
      }
      if (!given) below(tallest);
      continue;
    }
    if (item.kind === "note") {
      const width = 260;
      const lines = wrapWords(item.text, width - PAD * 2);
      const height = Math.max(120, lines.length * FONT_SIZE * LINE_HEIGHT + 40);
      const spot = place(item, width, height);
      const fill = NOTE_COLORS[item.color ?? "yellow"] ?? NOTE_COLORS.yellow;
      made = labelled(base("rectangle", spot.x, spot.y, width, height, now, { backgroundColor: fill, roundness: { type: 3 }, strokeWidth: 1 }), item.text, now);
    } else if (item.kind === "text") {
      const lines = item.text.split("\n");
      const size = item.size ?? FONT_SIZE;
      const width = (Math.max(...lines.map((l) => l.length)) * CHAR * size) / FONT_SIZE;
      const height = lines.length * size * LINE_HEIGHT;
      const spot = place(item, width, height);
      made = [textOf(lines, item.text, spot.x, spot.y, now, { fontSize: size, width, height })];
    } else if (item.kind === "box" || item.kind === "ellipse" || item.kind === "diamond") {
      const width = Math.max(40, Math.min(2000, item.w ?? 220));
      const height = Math.max(40, Math.min(2000, item.h ?? 100));
      const spot = place(item, width, height);
      const fill = item.color ? (NOTE_COLORS[item.color] ?? "transparent") : "transparent";
      const shape = item.kind === "box" ? "rectangle" : item.kind;
      made = labelled(base(shape, spot.x, spot.y, width, height, now, { backgroundColor: fill, roundness: shape === "rectangle" ? { type: 3 } : { type: 2 } }), item.text ?? "", now);
    } else if (item.kind === "arrow") {
      const from = find(item.from);
      const to = find(item.to);
      if (!from) throw new AddRefused(`there is nothing called ${item.from} on this canvas to start an arrow at. Use an element id from \`bloks canvas read\`, or the ref of something added in the same call`);
      if (!to) throw new AddRefused(`there is nothing called ${item.to} on this canvas to point an arrow at. Use an element id from \`bloks canvas read\`, or the ref of something added in the same call`);
      if (from.id === to.id) throw new AddRefused("an arrow joins two different things");
      made = joined(from, to, item.text, [], now);
      const arrow = made[0];
      tell(from, arrow);
      tell(to, arrow);
    } else if (item.kind === "image") {
      // as big as it is, up to a size that leaves room around it
      const scale = Math.min(1, 480 / Math.max(item.width, item.height, 1));
      const width = Math.max(16, item.width * scale);
      const height = Math.max(16, item.height * scale);
      const spot = place(item, width, height);
      made = [
        base("image", spot.x, spot.y, width, height, now, {
          fileId: item.fileId,
          status: "saved",
          scale: [1, 1],
          crop: null,
          strokeColor: "transparent",
          ...(item.artifact ? { customData: { artifact: item.artifact } } : {}),
        }),
      ];
    } else if (item.kind === "file") {
      // a file that is not a picture: a card with its name, which opens it
      const spot = place(item, 280, 90);
      const card = base("rectangle", spot.x, spot.y, 280, 90, now, {
        backgroundColor: NOTE_COLORS.grey,
        roundness: { type: 3 },
        strokeWidth: 1,
        link: item.link,
        customData: { artifact: item.artifact },
      });
      made = labelled(card, `${item.title}\n${item.detail}`, now);
    } else {
      continue;
    }
    keep(made);
    const head = made[0];
    if (item.ref) byRef.set(item.ref, head);
    ids.push({ ...(item.ref ? { ref: item.ref } : {}), id: head.id, kind: item.kind });
  }
  return { added, touched: [...touched.values()], ids };
}

/** One item of an agent's add, read from what it sent: the kind and the
 * fields it takes, checked, or a sentence saying what is wrong. Pictures
 * and files are resolved by the caller, which knows the agent's folder. */
export function readItem(raw: unknown): { item: Exclude<AddItem, { kind: "image" | "file" }> } | { file: { name: string; x?: number; y?: number; ref?: string } } | { error: string } {
  if (!isRecord(raw)) return { error: "each thing to add is an object, like {\"kind\":\"note\",\"text\":\"...\"}" };
  const kind = typeof raw.kind === "string" ? raw.kind.toLowerCase() : "";
  const text = typeof raw.text === "string" ? raw.text.slice(0, 4000) : undefined;
  const ref = typeof raw.ref === "string" && /^[\w-]{1,40}$/.test(raw.ref) ? raw.ref : undefined;
  const x = at(raw.x);
  const y = at(raw.y);
  const pos = { ...(x !== undefined ? { x } : {}), ...(y !== undefined ? { y } : {}), ...(ref ? { ref } : {}) };
  const color = typeof raw.color === "string" ? raw.color.toLowerCase() : undefined;
  if (color && !(color in NOTE_COLORS)) return { error: `${color} is not a colour a canvas takes: ${Object.keys(NOTE_COLORS).join(", ")}` };
  switch (kind) {
    case "title":
      if (!text?.trim()) return { error: "a title needs some text" };
      return { item: { kind: "text", text, size: TITLE_SIZE, ...pos } };
    case "note":
    case "text":
      if (!text?.trim()) return { error: `a ${kind} needs some text` };
      return { item: kind === "note" ? { kind, text, ...(color ? { color } : {}), ...pos } : { kind, text, ...pos } };
    case "box":
    case "rect":
    case "rectangle":
    case "ellipse":
    case "diamond": {
      const w = at(raw.w ?? raw.width);
      const h = at(raw.h ?? raw.height);
      const shape = kind === "ellipse" || kind === "diamond" ? kind : "box";
      return { item: { kind: shape, ...(text ? { text } : {}), ...(w !== undefined ? { w } : {}), ...(h !== undefined ? { h } : {}), ...(color ? { color } : {}), ...pos } };
    }
    case "arrow": {
      const from = typeof raw.from === "string" ? raw.from.trim() : "";
      const to = typeof raw.to === "string" ? raw.to.trim() : "";
      if (!from || !to) return { error: "an arrow needs from and to: the ids of two things on the canvas, or refs of things added in the same call" };
      return { item: { kind: "arrow", from, to, ...(text ? { text } : {}), ...(ref ? { ref } : {}) } };
    }
    case "diagram":
    case "flow": {
      const read = readDiagram(raw);
      return "error" in read ? read : { item: { kind: "diagram", ...read, ...pos } };
    }
    case "board":
    case "columns": {
      const read = readBoard(raw);
      return "error" in read ? read : { item: { kind: "board", ...read, ...pos } };
    }
    case "image":
    case "file": {
      const name = typeof raw.name === "string" ? raw.name.trim().replace(/^\/+/, "") : "";
      if (!name) return { error: `${kind} needs the name of a file in your files, as \`bloks library\` lists it` };
      return { file: { name, ...pos } };
    }
    default:
      return { error: `${kind || "that"} is not something a canvas takes: title, note, text, box, ellipse, diamond, arrow, diagram, board, image or file` };
  }
}

/** A diagram as an agent says it: a line of words with > between them, or
 * the things and what joins them. */
function readDiagram(raw: Record<string, unknown>): { nodes: DiagramNode[]; edges: Array<{ from: string; to: string; text?: string }>; direction: Direction } | { error: string } {
  const direction: Direction = raw.direction === "down" ? "down" : "right";
  if (typeof raw.text === "string" && !Array.isArray(raw.nodes)) {
    const flow = readFlow(raw.text.slice(0, 8000));
    if (!flow) return { error: 'a diagram says what leads to what, like "Landing page > Sign up > First task", with a semicolon between lines' };
    if (flow.nodes.length > MAX_NODES || flow.edges.length > MAX_EDGES) return { error: `a diagram holds up to ${MAX_NODES} things and ${MAX_EDGES} arrows` };
    return { nodes: flow.nodes.map((n) => ({ ...n, text: n.text.slice(0, 300), shape: "box" as const })), edges: flow.edges, direction };
  }
  if (!Array.isArray(raw.nodes) || !raw.nodes.length) return { error: 'a diagram needs nodes, like [{"id":"a","text":"Sign up"}], and edges, like [{"from":"a","to":"b"}]' };
  if (raw.nodes.length > MAX_NODES) return { error: `a diagram holds up to ${MAX_NODES} things` };
  const nodes: DiagramNode[] = [];
  const names = new Set<string>();
  for (const n of raw.nodes) {
    const id = isRecord(n) && typeof n.id === "string" ? n.id.trim() : "";
    const text = isRecord(n) && typeof n.text === "string" ? n.text.trim().slice(0, 300) : "";
    if (!/^[\w-]{1,40}$/.test(id) || !text) return { error: "each node of a diagram has an id (letters, numbers, - and _) and its text" };
    if (names.has(id)) return { error: `two nodes are called ${id}: each needs its own id` };
    names.add(id);
    const node = n as Record<string, unknown>;
    const color = typeof node.color === "string" ? node.color.toLowerCase() : undefined;
    if (color && !(color in NOTE_COLORS)) return { error: `${color} is not a colour a canvas takes: ${Object.keys(NOTE_COLORS).join(", ")}` };
    const shape = node.shape === "ellipse" || node.shape === "diamond" ? node.shape : "box";
    nodes.push({ id, text, shape, ...(color ? { color } : {}) });
  }
  const said = Array.isArray(raw.edges) ? raw.edges : [];
  if (said.length > MAX_EDGES) return { error: `a diagram holds up to ${MAX_EDGES} arrows` };
  const edges: Array<{ from: string; to: string; text?: string }> = [];
  for (const e of said) {
    const from = isRecord(e) && typeof e.from === "string" ? e.from.trim() : "";
    const to = isRecord(e) && typeof e.to === "string" ? e.to.trim() : "";
    if (!names.has(from) || !names.has(to)) return { error: `an edge joins two of the diagram's nodes by their ids; ${names.has(from) ? to || "nothing" : from || "nothing"} is not one of them` };
    if (from === to) return { error: `${from} cannot lead to itself: an arrow joins two different things` };
    const text = isRecord(e) && typeof e.text === "string" ? e.text.trim().slice(0, 200) : "";
    edges.push({ from, to, ...(text ? { text } : {}) });
  }
  return { nodes, edges, direction };
}

/** A board of columns: each a title and the cards under it. */
function readBoard(raw: Record<string, unknown>): { columns: Array<{ title: string; color?: string; cards: string[] }> } | { error: string } {
  if (!Array.isArray(raw.columns) || !raw.columns.length) return { error: 'a board needs columns, like [{"title":"Now","cards":["Write the post"]}]' };
  if (raw.columns.length > MAX_COLUMNS) return { error: `a board holds up to ${MAX_COLUMNS} columns` };
  const columns: Array<{ title: string; color?: string; cards: string[] }> = [];
  let cards = 0;
  for (const c of raw.columns) {
    const title = isRecord(c) && typeof c.title === "string" ? c.title.replace(/\s+/g, " ").trim().slice(0, 80) : "";
    if (!title) return { error: "each column of a board needs a title" };
    const column = c as Record<string, unknown>;
    const color = typeof column.color === "string" ? column.color.toLowerCase() : undefined;
    if (color && !(color in NOTE_COLORS)) return { error: `${color} is not a colour a canvas takes: ${Object.keys(NOTE_COLORS).join(", ")}` };
    const said = (Array.isArray(column.cards) ? column.cards : []).filter((x): x is string => typeof x === "string" && Boolean(x.trim())).map((x) => x.trim().slice(0, 600));
    cards += said.length;
    if (cards > MAX_CARDS) return { error: `a board holds up to ${MAX_CARDS} cards` };
    columns.push({ title, cards: said, ...(color ? { color } : {}) });
  }
  return { columns };
}

// ── what an agent changes ──────────────────────────────────────────────

/** A change an agent asks for to one thing already on a canvas. */
export interface EditItem {
  id: string;
  text?: string;
  color?: string;
  x?: number;
  y?: number;
  w?: number;
  h?: number;
}

export function readEdit(raw: unknown): EditItem | { error: string } {
  if (!isRecord(raw)) return { error: 'each change is an object, like {"id":"...","text":"..."}' };
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  if (!ELEMENT_ID.test(id)) return { error: "each change needs the id of the thing it changes, from `bloks canvas read`" };
  const color = typeof raw.color === "string" ? raw.color.toLowerCase() : undefined;
  if (color && !(color in NOTE_COLORS)) return { error: `${color} is not a colour a canvas takes: ${Object.keys(NOTE_COLORS).join(", ")}` };
  const text = typeof raw.text === "string" ? raw.text.slice(0, 4000) : undefined;
  if (text !== undefined && !text.trim()) return { error: "words cannot be changed to nothing: remove the thing instead" };
  const side = (n: unknown) => (at(n) === undefined ? undefined : Math.max(20, Math.min(4000, at(n)!)));
  const edit: EditItem = { id };
  if (text !== undefined) edit.text = text;
  if (color) edit.color = color;
  if (at(raw.x) !== undefined) edit.x = at(raw.x);
  if (at(raw.y) !== undefined) edit.y = at(raw.y);
  if (side(raw.w ?? raw.width) !== undefined) edit.w = side(raw.w ?? raw.width);
  if (side(raw.h ?? raw.height) !== undefined) edit.h = side(raw.h ?? raw.height);
  if (Object.keys(edit).length === 1) return { error: `say what to change about ${id}: its text, color, x and y, or w and h` };
  return edit;
}

const SHAPES = new Set(["rectangle", "ellipse", "diamond"]);

/** A scene being changed by hand here: each element taken out once,
 * changed, and put back as its next version. */
class Changing {
  readonly changed = new Map<string, SceneElement>();
  private readonly byId: Map<string, SceneElement>;
  private readonly now: number;
  constructor(elements: readonly SceneElement[], now: number) {
    this.byId = new Map(live(elements).map((e) => [e.id, e] as const));
    this.now = now;
  }
  see(id: string): SceneElement | null {
    const e = this.changed.get(id) ?? this.byId.get(id);
    return e && !e.isDeleted ? e : null;
  }
  set(id: string, fields: Record<string, unknown>) {
    const was = this.see(id);
    if (!was) return;
    const first = this.byId.get(id)!;
    this.changed.set(id, { ...was, ...fields, version: first.version + 1, versionNonce: seed(), updated: this.now });
  }
  label(id: string): SceneElement | null {
    const bound = this.see(id)?.boundElements;
    for (const b of Array.isArray(bound) ? (bound as Array<{ id?: string; type?: string }>) : []) {
      const e = b?.type === "text" && typeof b.id === "string" ? this.see(b.id) : null;
      if (e) return e;
    }
    // a scene saved by hand may know a label only from the label's side
    for (const e of this.byId.values()) if (e.type === "text" && e.containerId === id) return this.see(e.id);
    return null;
  }
  arrowsAt(id: string): SceneElement[] {
    const out: SceneElement[] = [];
    for (const e of this.byId.values()) {
      if (e.type !== "arrow") continue;
      const arrow = this.see(e.id);
      if (arrow && (endOf(arrow, "startBinding") === id || endOf(arrow, "endBinding") === id)) out.push(arrow);
    }
    return out;
  }
}

const endOf = (arrow: SceneElement, end: "startBinding" | "endBinding"): string | null => {
  const b = arrow[end];
  return isRecord(b) && typeof b.elementId === "string" ? b.elementId : null;
};

/**
 * Changes things already on a canvas: their words, colour, place and
 * size. A shape's words move and wrap with it, it grows when they no
 * longer fit, and arrows at it are drawn to where it is now. A thing the
 * person locked is left alone, and saying so is the refusal.
 */
export function editElements(elements: readonly SceneElement[], edits: readonly EditItem[], now: number): SceneElement[] {
  const scene = new Changing(elements, now);
  for (const edit of edits) {
    const e = scene.see(edit.id);
    if (!e) throw new AddRefused(`there is nothing called ${edit.id} on this canvas. \`bloks canvas read\` lists what is`);
    if (e.type === "text" && typeof e.containerId === "string" && scene.see(e.containerId)) throw new AddRefused(`${edit.id} is the words in ${e.containerId}: change that one's text instead`);
    if (e.locked) throw new AddRefused(`the person locked ${edit.id}, so it stays as it is`);
    if (e.type === "arrow" || e.type === "line") {
      if (edit.x !== undefined || edit.y !== undefined || edit.w !== undefined || edit.h !== undefined) throw new AddRefused(`${edit.id} is an ${e.type}: move the things it joins and it follows`);
      if (edit.text !== undefined) {
        const label = scene.label(e.id);
        if (!label) throw new AddRefused(`${edit.id} has no words to change. Remove it and add an arrow with words`);
        rewrite(scene, label, edit.text, 200, null);
        const points = Array.isArray(e.points) ? (e.points as Array<[number, number]>) : [];
        if (points.length > 1) centre(scene, label.id, midway({ x: Number(e.x) || 0, y: Number(e.y) || 0, points }));
      }
      continue;
    }
    if (e.type === "text") {
      const lines = edit.text === undefined ? null : edit.text.split("\n");
      const size = Number(e.fontSize) || FONT_SIZE;
      scene.set(e.id, {
        ...(edit.x !== undefined ? { x: Math.round(edit.x) } : {}),
        ...(edit.y !== undefined ? { y: Math.round(edit.y) } : {}),
        ...(lines ? { text: lines.join("\n"), originalText: edit.text, width: Math.round((Math.max(...lines.map((l) => l.length), 1) * CHAR * size) / FONT_SIZE), height: Math.round(lines.length * size * LINE_HEIGHT), autoResize: true } : {}),
      });
      follow(scene, e.id);
      continue;
    }
    const next: Record<string, unknown> = {};
    if (edit.x !== undefined) next.x = Math.round(edit.x);
    if (edit.y !== undefined) next.y = Math.round(edit.y);
    if (edit.w !== undefined) next.width = Math.round(edit.w);
    if (edit.h !== undefined) next.height = Math.round(edit.h);
    if (edit.color !== undefined && SHAPES.has(e.type)) next.backgroundColor = NOTE_COLORS[edit.color];
    if (edit.color !== undefined && SHAPES.has(e.type)) next.fillStyle = "solid";
    if (edit.text !== undefined && !SHAPES.has(e.type)) throw new AddRefused(`${edit.id} is a ${e.type}, which holds no words`);
    scene.set(e.id, next);
    const label = scene.label(e.id);
    const width = (Number(scene.see(e.id)!.width) || 0) * (e.type === "diamond" ? 0.5 : e.type === "ellipse" ? 0.7 : 1) - PAD * 2;
    if (label) {
      rewrite(scene, label, edit.text ?? String(label.originalText ?? label.text ?? ""), width, e.id);
    } else if (edit.text !== undefined) {
      // a shape that had no words yet gets them
      const shape = { ...scene.see(e.id)! };
      const [, words] = labelled(shape, edit.text, now);
      if (words) {
        const by = authorOf(e);
        if (by) words.customData = { by };
        scene.changed.set(words.id, words);
        const others = Array.isArray(e.boundElements) ? e.boundElements : [];
        scene.set(e.id, { boundElements: [...others, { id: words.id, type: "text" }] });
      }
    }
    follow(scene, e.id);
  }
  return [...scene.changed.values()];
}

/** New words on a label, wrapped to `width`; the shape it is in grows
 * when they are taller than it, and they sit in its middle. */
function rewrite(scene: Changing, label: SceneElement, words: string, width: number, inside: string | null) {
  const size = Number(label.fontSize) || FONT_SIZE;
  const lines = wrapWords(words, Math.max(20, (width * FONT_SIZE) / size));
  const height = Math.round(lines.length * size * LINE_HEIGHT);
  scene.set(label.id, { text: lines.join("\n"), originalText: words, height, width: Math.round((Math.max(...lines.map((l) => l.length), 1) * CHAR * size) / FONT_SIZE) });
  if (!inside) return;
  const shape = scene.see(inside)!;
  const room = shape.type === "diamond" ? 2 : shape.type === "ellipse" ? 1.4 : 1;
  const needs = Math.round(height * room + PAD * 4);
  if ((Number(shape.height) || 0) < needs) scene.set(inside, { height: needs });
  centre(scene, label.id, middleOf(boxOf(scene.see(inside)!)));
}

function centre(scene: Changing, id: string, on: Place) {
  const e = scene.see(id)!;
  scene.set(id, { x: Math.round(on.x - (Number(e.width) || 0) / 2), y: Math.round(on.y - (Number(e.height) || 0) / 2) });
}

/** The arrows at a thing that moved, drawn to where it is now. */
function follow(scene: Changing, id: string) {
  for (const arrow of scene.arrowsAt(id)) {
    if (arrow.locked || arrow.elbowed) continue;
    const from = scene.see(endOf(arrow, "startBinding") ?? "");
    const to = scene.see(endOf(arrow, "endBinding") ?? "");
    const points = Array.isArray(arrow.points) ? (arrow.points as Array<[number, number]>) : [];
    // one loose end is where the person left it; only both ends held is
    // an arrow that can be drawn again from what it joins
    if (!from || !to || points.length < 2) continue;
    const [ax, ay] = [Number(arrow.x) || 0, Number(arrow.y) || 0];
    const way = route(from, to, points.slice(1, -1).map((p) => ({ x: ax + p[0], y: ay + p[1] })));
    scene.set(arrow.id, way);
    const label = scene.label(arrow.id);
    if (label) centre(scene, label.id, midway(way));
  }
}

/**
 * Takes things off a canvas for an agent: only what agents drew, never
 * what the person did. A shape's words go with it, and so does an arrow
 * an agent drew to it; an arrow of the person's stays, let go at that end.
 */
export function eraseElements(elements: readonly SceneElement[], ids: readonly string[], now: number): SceneElement[] {
  const scene = new Changing(elements, now);
  const going: string[] = [];
  for (const id of ids) {
    const e = scene.see(id);
    if (!e) throw new AddRefused(`there is nothing called ${id} on this canvas. \`bloks canvas read\` lists what is`);
    if (e.type === "text" && typeof e.containerId === "string" && scene.see(e.containerId)) throw new AddRefused(`${id} is the words in ${e.containerId}: remove that one instead`);
    if (e.locked) throw new AddRefused(`the person locked ${id}, so it stays`);
    if (!authorOf(e)) throw new AddRefused(`${id} is the person's own drawing. An agent removes only what agents drew; ask them to delete it`);
    going.push(id);
  }
  for (const id of going) {
    for (const arrow of scene.arrowsAt(id)) {
      if (going.includes(arrow.id)) continue;
      if (authorOf(arrow) && !arrow.locked) {
        const label = scene.label(arrow.id);
        unbind(scene, arrow, id);
        scene.set(arrow.id, { isDeleted: true });
        if (label) scene.set(label.id, { isDeleted: true });
      } else {
        scene.set(arrow.id, { ...(endOf(arrow, "startBinding") === id ? { startBinding: null } : {}), ...(endOf(arrow, "endBinding") === id ? { endBinding: null } : {}) });
      }
    }
    const e = scene.see(id);
    if (!e) continue;
    const label = scene.label(id);
    if (e.type === "arrow") unbind(scene, e, null);
    scene.set(id, { isDeleted: true });
    if (label) scene.set(label.id, { isDeleted: true });
  }
  return [...scene.changed.values()];
}

/** What an arrow joined no longer holds it, but for `except`, which is
 * going too. */
function unbind(scene: Changing, arrow: SceneElement, except: string | null) {
  for (const end of ["startBinding", "endBinding"] as const) {
    const id = endOf(arrow, end);
    const held = id && id !== except ? scene.see(id) : null;
    if (!held || !Array.isArray(held.boundElements)) continue;
    scene.set(held.id, { boundElements: (held.boundElements as Array<{ id: string }>).filter((b) => b.id !== arrow.id) });
  }
}

/** One change an agent made, and what was there before it. */
export interface AgentChange {
  id: string;
  at: number;
  by: string;
  botId: string;
  /** What it added, as it was added. */
  added: SceneElement[];
  /** What it changed or removed: each as it was, and as it left it. */
  changed: Array<{ was: SceneElement; now: SceneElement }>;
}

/** Changes kept to be taken back. More than a few back, and what was
 * there before is no longer what anybody means by undo. */
export const MAX_UNDO = 12;

/** Whether an element still says and sits where a change left it. Not by
 * its version: a window that only opens a canvas moves those on. */
function untouched(current: SceneElement, left: SceneElement): boolean {
  if (Boolean(current.isDeleted) !== Boolean(left.isDeleted)) return false;
  if (current.backgroundColor !== left.backgroundColor) return false;
  const words = (e: SceneElement) => String(e.originalText ?? e.text ?? "").trim();
  if (words(current) !== words(left)) return false;
  // words are measured again by the window that draws them, and an arrow
  // follows what it joins, so only a shape's own place is held to
  if (current.type === "text" || current.type === "arrow" || current.type === "line") return true;
  const near = (a: unknown, b: unknown) => Math.abs((Number(a) || 0) - (Number(b) || 0)) <= 2;
  return near(current.x, left.x) && near(current.y, left.y) && near(current.width, left.width) && near(current.height, left.height);
}

/**
 * A canvas with one agent's change taken back: what it added goes, and
 * what it changed or removed is as it was. Anything the person has moved,
 * recoloured or reworded since stays the way they left it.
 */
export function undoChange(elements: readonly SceneElement[], change: AgentChange, now: number): SceneElement[] {
  const byId = new Map(elements.map((e) => [e.id, e] as const));
  const next: SceneElement[] = [];
  const stays = new Set<string>();
  for (const left of change.added) {
    const current = byId.get(left.id);
    if (current && !current.isDeleted && !untouched(current, left)) {
      stays.add(left.id);
      if (typeof left.containerId === "string") stays.add(left.containerId);
    }
  }
  // the words of a shape that stays, stay
  for (const left of change.added) if (typeof left.containerId === "string" && stays.has(left.containerId)) stays.add(left.id);
  const gone = new Set<string>();
  for (const left of change.added) {
    const current = byId.get(left.id);
    if (!current || current.isDeleted || stays.has(left.id)) continue;
    gone.add(left.id);
    next.push({ ...current, isDeleted: true, version: current.version + 1, versionNonce: seed(), updated: now });
  }
  for (const { was, now: left } of change.changed) {
    const current = byId.get(was.id);
    if (!current || !untouched(current, left)) continue;
    // an arrow drawn to it since is still held by it
    const bound = [...(Array.isArray(was.boundElements) ? was.boundElements : []), ...(Array.isArray(current.boundElements) ? current.boundElements : [])] as Array<{ id: string; type: string }>;
    const seen = new Set<string>();
    const boundElements = bound.filter((b) => b && !gone.has(b.id) && !seen.has(b.id) && seen.add(b.id));
    next.push({ ...was, boundElements: boundElements.length ? boundElements : null, index: current.index, version: current.version + 1, versionNonce: seed(), updated: now });
  }
  return next;
}

// ── what an agent reads ────────────────────────────────────────────────

/** The words on an element, its own or its label's. */
function wordsOf(element: SceneElement, labels: Map<string, string>): string {
  if (element.type === "text") return String(element.text ?? "");
  if (element.type === "frame") return String(element.name ?? "");
  return labels.get(element.id) ?? "";
}

const quote = (text: string) => JSON.stringify(text.replace(/\s+/g, " ").trim().slice(0, 160));

/**
 * What is on a canvas, a line each, for an agent to read before it looks
 * at any element: what kind of thing, its id, its words, where it is, and
 * for an arrow what it joins. Labels are said with the shape they sit in,
 * not again on their own.
 */
export function summarize(doc: CanvasDoc): string {
  const lines = linesOf(doc);
  return [`Canvas "${doc.name}" (${doc.id}): ${lines.length} things on it, last changed ${new Date(doc.updatedAt).toISOString()}.`, ...lines].join("\n");
}

/** Most things picked on a canvas that a message about them names. */
export const MAX_PICKED = 40;

/** What an agent is told when the person writes to it from a canvas:
 * which one, and what they had picked on it, read now, so it is what is
 * there and not what a window said was. */
export function aboutCanvas(doc: CanvasDoc, picked: readonly string[] = []): string {
  const ids = new Set(picked.slice(0, MAX_PICKED));
  // the words in a shape are picked with it, and are its line already
  for (const e of doc.elements) if (ids.has(e.id) && e.type === "text" && typeof e.containerId === "string") ids.add(e.containerId);
  const lines = ids.size ? linesOf(doc, ids) : [];
  return (
    `About the canvas "${doc.name}" (${doc.id}), which the person has open in front of them. ` +
    `\`bloks canvas read ${doc.id}\` says what is on it. When the answer is something to draw or change there, do it with \`bloks canvas\` and they see it at once.` +
    (lines.length ? `\nThey picked ${lines.length === 1 ? "this on it" : `these ${lines.length} things on it`}, and mean ${lines.length === 1 ? "it" : "them"}:\n${lines.join("\n")}` : "")
  );
}

/** A line for each thing on a canvas, or for the ones named. */
function linesOf(doc: CanvasDoc, only?: ReadonlySet<string>): string[] {
  const shown = live(doc.elements);
  const labels = new Map<string, string>();
  for (const e of shown) {
    if (e.type === "text" && typeof e.containerId === "string") labels.set(e.containerId, String(e.text ?? ""));
  }
  const lines: string[] = [];
  for (const e of shown) {
    if ((e.type === "text" && e.containerId) || (only && !only.has(e.id))) continue;
    const b = boxOf(e);
    const where = `at ${Math.round(b.x)},${Math.round(b.y)}`;
    const words = wordsOf(e, labels);
    const said = words ? ` ${quote(words)}` : "";
    const by = authorOf(e);
    const whose = `${by ? `, drawn by ${by.name}` : ""}${e.locked ? ", locked by the person" : ""}`;
    if (e.type === "arrow" || e.type === "line") {
      const from = (e.startBinding as { elementId?: string } | null)?.elementId;
      const to = (e.endBinding as { elementId?: string } | null)?.elementId;
      const joins = from || to ? ` from ${from ?? "nothing"} to ${to ?? "nothing"}` : "";
      lines.push(`- ${e.type} ${e.id}${said}${joins}${whose}`);
      continue;
    }
    const artifact = isRecord(e.customData) && isRecord(e.customData.artifact) ? (e.customData.artifact as { botId?: string; name?: string }) : null;
    // a card that opens a file is a file here, whatever shape it is drawn as
    const kind = artifact && e.type !== "image" ? "file" : e.type === "rectangle" && typeof e.backgroundColor === "string" && Object.values(NOTE_COLORS).includes(e.backgroundColor) && labels.has(e.id) ? "note" : e.type;
    const file = artifact?.name ? ` file ${quote(artifact.name)}` : "";
    lines.push(`- ${kind} ${e.id}${said}${file} ${where}, ${Math.round(b.width)}x${Math.round(b.height)}${whose}`);
  }
  return lines;
}

// ── kept on disk ───────────────────────────────────────────────────────

export class CanvasStore {
  readonly root: string;
  private readonly now: () => number;
  /** Scenes read since the server started, by id. A canvas is small
   * enough to keep, and the window asks for one every few seconds while
   * an agent is drawing on it. */
  private cache = new Map<string, CanvasDoc>();
  private undo = new Map<string, AgentChange[]>();

  constructor(root: string, now: () => number = Date.now) {
    this.root = root;
    this.now = now;
  }

  private file(id: string) {
    return join(this.root, `${id}.json`);
  }

  private filesDir(id: string) {
    return join(this.root, `${id}.files`);
  }

  private undoFile(id: string) {
    return join(this.root, `${id}.undo.json`);
  }

  /** What agents last changed here, the newest last. */
  private changes(id: string): AgentChange[] {
    const cached = this.undo.get(id);
    if (cached) return cached;
    const saved = readSaved<unknown>(this.undoFile(id), [], Array.isArray) as unknown[];
    const changes = saved.map(cleanChange).filter((c): c is AgentChange => c !== null);
    this.undo.set(id, changes);
    return changes;
  }

  private keepChanges(id: string, changes: AgentChange[]) {
    this.undo.set(id, changes);
    if (changes.length) writeFileAtomic(this.undoFile(id), JSON.stringify(changes), 0o600);
    else rmSync(this.undoFile(id), { force: true });
  }

  get(id: string): CanvasDoc | null {
    if (!isCanvasId(id)) return null;
    const cached = this.cache.get(id);
    if (cached) return cached;
    const saved = readSaved<Record<string, unknown> | null>(this.file(id), null, (v) => v === null || isRecord(v));
    if (!saved) return null;
    const doc: CanvasDoc = {
      id,
      name: canvasName(saved.name) ?? "Canvas",
      createdAt: typeof saved.createdAt === "number" ? saved.createdAt : 0,
      updatedAt: typeof saved.updatedAt === "number" ? saved.updatedAt : 0,
      elements: (Array.isArray(saved.elements) ? saved.elements : []).map(cleanElement).filter((e): e is SceneElement => e !== null),
      appState: isRecord(saved.appState) && typeof saved.appState.viewBackgroundColor === "string" ? { viewBackgroundColor: saved.appState.viewBackgroundColor } : {},
      files: cleanFiles(saved.files),
    };
    this.cache.set(id, doc);
    return doc;
  }

  private write(doc: CanvasDoc) {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file(doc.id), JSON.stringify(doc), 0o600);
    this.cache.set(doc.id, doc);
  }

  meta(doc: CanvasDoc): CanvasMeta {
    const shown = live(doc.elements).filter((e) => !(e.type === "text" && e.containerId));
    const drew = new Map<string, { author: Author; count: number }>();
    for (const e of shown) {
      const author = authorOf(e);
      if (author) drew.set(author.id, { author, count: (drew.get(author.id)?.count ?? 0) + 1 });
    }
    const last = this.changes(doc.id).at(-1);
    return {
      id: doc.id,
      name: doc.name,
      createdAt: doc.createdAt,
      updatedAt: doc.updatedAt,
      elements: shown.length,
      authors: [...drew.values()].sort((a, b) => b.count - a.count).map((d) => d.author),
      ...(last ? { undo: { id: last.id, by: last.by, botId: last.botId, at: last.at } } : {}),
    };
  }

  /** Every canvas, the one changed last first. */
  list(): CanvasMeta[] {
    let names: string[] = [];
    try {
      names = readdirSync(this.root);
    } catch {
      return [];
    }
    const found: CanvasMeta[] = [];
    for (const name of names) {
      const id = name.endsWith(".json") ? name.slice(0, -5) : ""; // "<id>.undo" is not an id
      if (!isCanvasId(id)) continue;
      try {
        const doc = this.get(id);
        if (doc) found.push(this.meta(doc));
      } catch {
        // one canvas that cannot be read is not a Library that cannot open
      }
    }
    return found.sort((a, b) => b.updatedAt - a.updatedAt);
  }

  exists(id: string): boolean {
    return isCanvasId(id) && (this.cache.has(id) || statOk(this.file(id)));
  }

  create(name: string): CanvasDoc {
    const now = this.now();
    const doc: CanvasDoc = { id: `cv-${randomBytes(8).toString("hex")}`, name, createdAt: now, updatedAt: now, elements: [], appState: {}, files: {} };
    this.write(doc);
    return doc;
  }

  /** A copy of a canvas under a name of its own, its pictures with it. */
  duplicate(id: string, name: string): CanvasDoc | null {
    const doc = this.get(id);
    if (!doc) return null;
    const now = this.now();
    const copy: CanvasDoc = { ...doc, id: `cv-${randomBytes(8).toString("hex")}`, name, createdAt: now, updatedAt: now, elements: live(doc.elements) };
    if (Object.keys(doc.files).length && dirOk(this.filesDir(id))) cpSync(this.filesDir(id), this.filesDir(copy.id), { recursive: true });
    this.write(copy);
    return copy;
  }

  rename(id: string, name: string): CanvasDoc | null {
    const doc = this.get(id);
    if (!doc) return null;
    const next = { ...doc, name, updatedAt: this.now() };
    this.write(next);
    return next;
  }

  remove(id: string): boolean {
    if (!this.get(id)) return false;
    rmSync(this.file(id), { force: true });
    rmSync(this.filesDir(id), { recursive: true, force: true });
    rmSync(this.undoFile(id), { force: true });
    this.cache.delete(id);
    this.undo.delete(id);
    return true;
  }

  /** A window's save, merged into what is kept (mergeElements). Null
   * when there is no such canvas; changed says whether it was news. */
  save(id: string, incoming: readonly SceneElement[], appState?: { viewBackgroundColor?: string }): { doc: CanvasDoc; changed: boolean } | null {
    const doc = this.get(id);
    if (!doc) return null;
    const merged = mergeElements(doc.elements, incoming);
    const background = appState?.viewBackgroundColor;
    const backgroundChanged = typeof background === "string" && /^#[0-9a-f]{3,8}$|^transparent$/i.test(background) && background !== doc.appState.viewBackgroundColor;
    if (!merged.changed && !backgroundChanged) return { doc, changed: false };
    if (live(merged.elements).length > MAX_ELEMENTS) throw new AddRefused(`a canvas holds up to ${MAX_ELEMENTS} things`);
    const next: CanvasDoc = {
      ...doc,
      elements: merged.elements,
      appState: backgroundChanged ? { ...doc.appState, viewBackgroundColor: background } : doc.appState,
      updatedAt: this.now(),
    };
    this.write(next);
    return { doc: next, changed: true };
  }

  /** What an agent asked to add, made and kept (buildElements). */
  add(id: string, items: readonly AddItem[], by?: Author): { doc: CanvasDoc; ids: Array<{ ref?: string; id: string; kind: string }> } | null {
    const doc = this.get(id);
    if (!doc) return null;
    const now = this.now();
    const built = buildElements(doc.elements, items, now, by);
    if (live(doc.elements).length + built.added.length > MAX_ELEMENTS) throw new AddRefused(`a canvas holds up to ${MAX_ELEMENTS} things`);
    return { doc: this.apply(doc, [...built.touched, ...built.added], now, by), ids: built.ids };
  }

  /** What an agent asked to change about what is there (editElements). */
  edit(id: string, edits: readonly EditItem[], by?: Author): CanvasDoc | null {
    const doc = this.get(id);
    if (!doc) return null;
    const now = this.now();
    return this.apply(doc, editElements(doc.elements, edits, now), now, by);
  }

  /** What an agent asked to take off (eraseElements). */
  erase(id: string, ids: readonly string[], by?: Author): CanvasDoc | null {
    const doc = this.get(id);
    if (!doc) return null;
    const now = this.now();
    return this.apply(doc, eraseElements(doc.elements, ids, now), now, by);
  }

  /** Takes back a change an agent made, the last one unless one is named,
   * and says which it was. Null when there is none to take back. */
  takeBack(id: string, changeId?: string): { doc: CanvasDoc; change: AgentChange } | null {
    const doc = this.get(id);
    if (!doc) return null;
    const changes = this.changes(id);
    const change = changeId ? changes.find((c) => c.id === changeId) : changes.at(-1);
    if (!change) return null;
    const now = this.now();
    const next = this.apply(doc, undoChange(doc.elements, change, now), now);
    this.keepChanges(id, changes.filter((c) => c.id !== change.id));
    return { doc: next, change };
  }

  /** New and changed elements put into the scene, and kept to be taken
   * back when an agent made them. */
  private apply(doc: CanvasDoc, changed: readonly SceneElement[], now: number, by?: Author): CanvasDoc {
    const was = new Map(doc.elements.map((e) => [e.id, e] as const));
    const news = new Map(changed.map((e) => [e.id, e] as const));
    const next: CanvasDoc = {
      ...doc,
      elements: pruneTombstones([...doc.elements.map((e) => news.get(e.id) ?? e), ...changed.filter((e) => !was.has(e.id))]),
      updatedAt: now,
    };
    this.write(next);
    if (by && changed.length) {
      const change: AgentChange = {
        id: `ch-${randomBytes(6).toString("hex")}`,
        at: now,
        by: by.name,
        botId: by.id,
        added: changed.filter((e) => !was.has(e.id)),
        changed: changed.flatMap((e) => (was.has(e.id) ? [{ was: was.get(e.id)!, now: e }] : [])),
      };
      this.keepChanges(doc.id, [...this.changes(doc.id), change].slice(-MAX_UNDO));
    }
    return next;
  }

  /** A picture put on the canvas, kept beside it. */
  putFile(id: string, fileId: string, mimeType: string, bytes: Uint8Array): CanvasDoc | null {
    const doc = this.get(id);
    if (!doc || !isFileId(fileId) || !IMAGE_MIME.test(mimeType) || bytes.length > MAX_FILE_BYTES) return null;
    const dir = this.filesDir(id);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileAtomic(join(dir, fileId), bytes, 0o600);
    const next: CanvasDoc = { ...doc, files: { ...doc.files, [fileId]: { mimeType, created: this.now(), size: bytes.length } } };
    this.write(next);
    return next;
  }

  /** A picture's bytes and type, or null. */
  readFile(id: string, fileId: string): { bytes: Buffer; mimeType: string } | null {
    const doc = this.get(id);
    const meta = doc && isFileId(fileId) ? doc.files[fileId] : undefined;
    if (!meta) return null;
    try {
      return { bytes: readFileSync(join(this.filesDir(id), fileId)), mimeType: meta.mimeType };
    } catch {
      return null;
    }
  }
}

function statOk(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function dirOk(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

function cleanChange(raw: unknown): AgentChange | null {
  if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.by !== "string") return null;
  const elements = (list: unknown) => (Array.isArray(list) ? list : []).map(cleanElement).filter((e): e is SceneElement => e !== null);
  const changed = (Array.isArray(raw.changed) ? raw.changed : []).flatMap((c) => {
    const [was, now] = isRecord(c) ? [cleanElement(c.was), cleanElement(c.now)] : [null, null];
    return was && now ? [{ was, now }] : [];
  });
  return { id: raw.id, by: raw.by, botId: typeof raw.botId === "string" ? raw.botId : "", at: Number(raw.at) || 0, added: elements(raw.added), changed };
}

function cleanFiles(raw: unknown): Record<string, CanvasFile> {
  const out: Record<string, CanvasFile> = {};
  if (!isRecord(raw)) return out;
  for (const [id, value] of Object.entries(raw)) {
    if (!isFileId(id) || !isRecord(value) || typeof value.mimeType !== "string" || !IMAGE_MIME.test(value.mimeType)) continue;
    out[id] = { mimeType: value.mimeType, created: Number(value.created) || 0, size: Number(value.size) || 0 };
  }
  return out;
}

export const isCanvasImage = (mime: string) => IMAGE_MIME.test(mime);
