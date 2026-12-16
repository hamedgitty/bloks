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
// Pictures on a canvas are kept beside it, one file each, never inside the
// scene: a scene is saved on every pause, and a photograph in it would be
// sent every time.
//
// On disk, in the workspace's data folder:
//   canvases/<id>.json          the scene, its name and its times
//   canvases/<id>.files/<file>  each picture on it, as its bytes
import { randomBytes } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import { isRecord, readSaved, writeFileAtomic } from "./atomic-write.ts";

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
  | { kind: "text"; text: string; x?: number; y?: number; ref?: string }
  | { kind: "box" | "ellipse" | "diamond"; text?: string; w?: number; h?: number; color?: string; x?: number; y?: number; ref?: string }
  | { kind: "arrow"; from: string; to: string; text?: string; ref?: string }
  | { kind: "image"; fileId: string; mime: string; width: number; height: number; artifact?: { botId: string; name: string }; x?: number; y?: number; ref?: string }
  | { kind: "file"; title: string; detail: string; link: string; artifact: { botId: string; name: string }; x?: number; y?: number; ref?: string };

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

/** Where a line from a box's centre toward a point leaves the box. */
function edge(box: Box, toward: { x: number; y: number }): { x: number; y: number } {
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const dx = toward.x - cx;
  const dy = toward.y - cy;
  if (!dx && !dy) return { x: cx, y: cy };
  const scale = Math.min(dx ? box.width / 2 / Math.abs(dx) : Infinity, dy ? box.height / 2 / Math.abs(dy) : Infinity);
  return { x: cx + dx * scale, y: cy + dy * scale };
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
export function buildElements(existing: readonly SceneElement[], items: readonly AddItem[], now: number): { added: SceneElement[]; touched: SceneElement[]; ids: Array<{ ref?: string; id: string; kind: string }> } {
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

  for (const item of items) {
    let made: SceneElement[];
    if (item.kind === "note") {
      const width = 260;
      const lines = wrapWords(item.text, width - PAD * 2);
      const height = Math.max(120, lines.length * FONT_SIZE * LINE_HEIGHT + 40);
      const spot = place(item, width, height);
      const fill = NOTE_COLORS[item.color ?? "yellow"] ?? NOTE_COLORS.yellow;
      made = labelled(base("rectangle", spot.x, spot.y, width, height, now, { backgroundColor: fill, roundness: { type: 3 }, strokeWidth: 1 }), item.text, now);
    } else if (item.kind === "text") {
      const lines = item.text.split("\n");
      const spot = place(item, Math.max(...lines.map((l) => l.length)) * CHAR, lines.length * FONT_SIZE * LINE_HEIGHT);
      made = [textOf(lines, item.text, spot.x, spot.y, now)];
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
      const a = boxOf(from);
      const b = boxOf(to);
      const start = edge(a, { x: b.x + b.width / 2, y: b.y + b.height / 2 });
      const end = edge(b, { x: a.x + a.width / 2, y: a.y + a.height / 2 });
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const arrow = base("arrow", start.x, start.y, Math.abs(dx), Math.abs(dy), now, {
        points: [
          [0, 0],
          [Math.round(dx), Math.round(dy)],
        ],
        lastCommittedPoint: null,
        startBinding: { elementId: from.id, focus: 0, gap: 6 },
        endBinding: { elementId: to.id, focus: 0, gap: 6 },
        startArrowhead: null,
        endArrowhead: "arrow",
        elbowed: false,
        roundness: { type: 2 },
      });
      made = [arrow];
      if (item.text?.trim()) {
        const lines = wrapWords(item.text, 200);
        const label = textOf(lines, item.text, start.x + dx / 2 - 100, start.y + dy / 2 - (lines.length * FONT_SIZE * LINE_HEIGHT) / 2, now, {
          containerId: arrow.id,
          textAlign: "center",
          verticalAlign: "middle",
        });
        arrow.boundElements = [{ id: label.id, type: "text" }];
        made.push(label);
      }
      // the two ends are told, so dragging either one brings the arrow
      for (const end of [from, to]) {
        const was = touched.get(end.id) ?? end;
        const bound = Array.isArray(was.boundElements) ? (was.boundElements as Array<{ id: string; type: string }>) : [];
        const next = { ...was, boundElements: [...bound, { id: arrow.id, type: "arrow" }] };
        if (added.includes(was)) {
          // made in this call: changed in place, still its first version
          Object.assign(was, next);
        } else {
          touched.set(end.id, { ...next, version: was.version + 1, versionNonce: seed(), updated: now });
        }
      }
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
    for (const element of made) {
      added.push(element);
      byId.set(element.id, element);
    }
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
    case "image":
    case "file": {
      const name = typeof raw.name === "string" ? raw.name.trim().replace(/^\/+/, "") : "";
      if (!name) return { error: `${kind} needs the name of a file in your files, as \`bloks library\` lists it` };
      return { file: { name, ...pos } };
    }
    default:
      return { error: `${kind || "that"} is not something a canvas takes: note, text, box, ellipse, diamond, arrow, image or file` };
  }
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
  const shown = live(doc.elements);
  const labels = new Map<string, string>();
  for (const e of shown) {
    if (e.type === "text" && typeof e.containerId === "string") labels.set(e.containerId, String(e.text ?? ""));
  }
  const lines = [`Canvas "${doc.name}" (${doc.id}): ${shown.filter((e) => !(e.type === "text" && e.containerId)).length} things on it, last changed ${new Date(doc.updatedAt).toISOString()}.`];
  for (const e of shown) {
    if (e.type === "text" && e.containerId) continue;
    const b = boxOf(e);
    const where = `at ${Math.round(b.x)},${Math.round(b.y)}`;
    const words = wordsOf(e, labels);
    const said = words ? ` ${quote(words)}` : "";
    if (e.type === "arrow" || e.type === "line") {
      const from = (e.startBinding as { elementId?: string } | null)?.elementId;
      const to = (e.endBinding as { elementId?: string } | null)?.elementId;
      const joins = from || to ? ` from ${from ?? "nothing"} to ${to ?? "nothing"}` : "";
      lines.push(`- ${e.type} ${e.id}${said}${joins}`);
      continue;
    }
    const artifact = isRecord(e.customData) && isRecord(e.customData.artifact) ? (e.customData.artifact as { botId?: string; name?: string }) : null;
    // a card that opens a file is a file here, whatever shape it is drawn as
    const kind = artifact && e.type !== "image" ? "file" : e.type === "rectangle" && typeof e.backgroundColor === "string" && Object.values(NOTE_COLORS).includes(e.backgroundColor) && labels.has(e.id) ? "note" : e.type;
    const file = artifact?.name ? ` file ${quote(artifact.name)}` : "";
    lines.push(`- ${kind} ${e.id}${said}${file} ${where}, ${Math.round(b.width)}x${Math.round(b.height)}`);
  }
  return lines.join("\n");
}

// ── kept on disk ───────────────────────────────────────────────────────

export class CanvasStore {
  readonly root: string;
  private readonly now: () => number;
  /** Scenes read since the server started, by id. A canvas is small
   * enough to keep, and the window asks for one every few seconds while
   * an agent is drawing on it. */
  private cache = new Map<string, CanvasDoc>();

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
    return { id: doc.id, name: doc.name, createdAt: doc.createdAt, updatedAt: doc.updatedAt, elements: live(doc.elements).filter((e) => !(e.type === "text" && e.containerId)).length };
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
      const id = name.endsWith(".json") ? name.slice(0, -5) : "";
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
    this.cache.delete(id);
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
  add(id: string, items: readonly AddItem[]): { doc: CanvasDoc; ids: Array<{ ref?: string; id: string; kind: string }> } | null {
    const doc = this.get(id);
    if (!doc) return null;
    if (live(doc.elements).length + items.length * 2 > MAX_ELEMENTS) throw new AddRefused(`a canvas holds up to ${MAX_ELEMENTS} things`);
    const now = this.now();
    const built = buildElements(doc.elements, items, now);
    const touched = new Map(built.touched.map((e) => [e.id, e] as const));
    const next: CanvasDoc = { ...doc, elements: [...doc.elements.map((e) => touched.get(e.id) ?? e), ...built.added], updatedAt: now };
    this.write(next);
    return { doc: next, ids: built.ids };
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
