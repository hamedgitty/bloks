// The Library as the page reads it (src/components/library): what the
// server lists (server/library-routes.ts), sorted, filtered and searched
// here, so a person typing in the search box never waits on a request.
//
// No React and no page in this file; the tests read it.

export interface LibraryOrigin {
  threadId: string;
  messageId: string;
  at: number;
}

export interface LibraryFile {
  kind: "file";
  key: string;
  botId: string;
  agent: string;
  name: string;
  mime: string;
  size: number;
  modifiedAt: number;
  href: string;
  starred: boolean;
  collections: string[];
  origin?: LibraryOrigin;
  preview?: string;
}

export interface LibraryCanvas {
  kind: "canvas";
  key: string;
  id: string;
  name: string;
  createdAt: number;
  modifiedAt: number;
  elements: number;
  /** The agents who drew on it, the one with the most first. */
  authors: Array<{ id: string; name: string }>;
  /** The last thing an agent changed on it, while it can be taken back. */
  undo?: { id: string; by: string; botId: string; at: number };
  starred: boolean;
  collections: string[];
}

/** A canvas as a picture of itself (server/canvas-preview.ts), good for as
 * long as the canvas is unchanged. */
export const canvasPicture = (canvas: { id: string; modifiedAt: number }, theme: "light" | "dark") => `/api/canvases/${canvas.id}/preview?theme=${theme}&v=${canvas.modifiedAt}`;

export type LibraryItem = LibraryFile | LibraryCanvas;

export interface LibraryCollection {
  id: string;
  name: string;
  createdAt: number;
}

export interface LibraryData {
  agents: Array<{ id: string; name: string }>;
  collections: LibraryCollection[];
  files: LibraryFile[];
  canvases: LibraryCanvas[];
}

/** The kinds of thing a person filters by: what it is to them, not its
 * file type. */
export type ItemType = "document" | "sheet" | "slides" | "page" | "image" | "video" | "canvas" | "other";
export const ITEM_TYPES: readonly ItemType[] = ["document", "sheet", "slides", "page", "image", "video", "canvas", "other"];

export function typeOf(item: LibraryItem): ItemType {
  if (item.kind === "canvas") return "canvas";
  const ext = item.name.split(".").pop()?.toLowerCase() ?? "";
  if (item.mime.startsWith("image/")) return "image";
  if (item.mime.startsWith("video/")) return "video";
  if (item.mime === "text/html") return "page";
  if (ext === "csv" || ext === "tsv" || ext === "xlsx" || ext === "xls" || ext === "numbers") return "sheet";
  if (ext === "pptx" || ext === "key") return "slides";
  if (["pdf", "md", "markdown", "txt", "docx", "doc", "rtf", "json", "log", "pages"].includes(ext)) return "document";
  return "other";
}

export type SortKey = "recent" | "name" | "type" | "agent" | "size";
export const SORT_KEYS: readonly SortKey[] = ["recent", "name", "type", "agent", "size"];

/** Where the person is looking: everything, what they starred, the
 * canvases, or one collection of theirs. */
export type Shelf = { kind: "all" } | { kind: "starred" } | { kind: "canvases" } | { kind: "collection"; id: string };

export interface View {
  shelf: Shelf;
  sort: SortKey;
  /** An agent's id, or null for every agent. */
  agent: string | null;
  type: ItemType | null;
  search: string;
}

export const DEFAULT_VIEW: View = { shelf: { kind: "all" }, sort: "recent", agent: null, type: null, search: "" };

/** A name as the person reads it: the last part of a path. */
export const titleOf = (item: LibraryItem) => (item.kind === "canvas" ? item.name : item.name.split("/").pop() || item.name);

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });

function compare(sort: SortKey, a: LibraryItem, b: LibraryItem): number {
  const byName = collator.compare(titleOf(a), titleOf(b));
  switch (sort) {
    case "name":
      return byName || b.modifiedAt - a.modifiedAt;
    case "type":
      return ITEM_TYPES.indexOf(typeOf(a)) - ITEM_TYPES.indexOf(typeOf(b)) || byName;
    case "agent": {
      // canvases are everybody's, after every agent's files
      const agentOf = (item: LibraryItem) => (item.kind === "file" ? item.agent : null);
      const [x, y] = [agentOf(a), agentOf(b)];
      if (x === null || y === null) return x === y ? b.modifiedAt - a.modifiedAt : x === null ? 1 : -1;
      return collator.compare(x, y) || b.modifiedAt - a.modifiedAt;
    }
    case "size": {
      const sizeOf = (item: LibraryItem) => (item.kind === "file" ? item.size : -1);
      return sizeOf(b) - sizeOf(a) || byName;
    }
    default:
      return b.modifiedAt - a.modifiedAt || byName;
  }
}

/** Every word typed is somewhere in the name, or in the agent's name. */
function matches(item: LibraryItem, search: string): boolean {
  const words = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  const hay = `${item.name} ${item.kind === "file" ? item.agent : ""}`.toLowerCase();
  return words.every((w) => hay.includes(w));
}

function onShelf(item: LibraryItem, shelf: Shelf): boolean {
  switch (shelf.kind) {
    case "starred":
      return item.starred;
    case "canvases":
      return item.kind === "canvas";
    case "collection":
      return item.collections.includes(shelf.id);
    default:
      return true;
  }
}

/** What the page shows for a view: the shelf, then the filters, sorted. */
export function itemsFor(data: Pick<LibraryData, "files" | "canvases">, view: View): LibraryItem[] {
  const all: LibraryItem[] = [...data.files, ...data.canvases];
  return all
    .filter((item) => onShelf(item, view.shelf))
    .filter((item) => !view.agent || (item.kind === "file" && item.botId === view.agent))
    .filter((item) => !view.type || typeOf(item) === view.type)
    .filter((item) => matches(item, view.search))
    .sort((a, b) => compare(view.sort, a, b));
}

/** Whether a filter beyond the shelf is narrowing what is shown. */
export const filtered = (view: View) => Boolean(view.agent || view.type || view.search.trim());

/** How many things are on each shelf, for the counts beside them. */
export function shelfCounts(data: Pick<LibraryData, "files" | "canvases" | "collections">): { all: number; starred: number; canvases: number; collections: Record<string, number> } {
  const all: LibraryItem[] = [...data.files, ...data.canvases];
  const collections: Record<string, number> = {};
  for (const c of data.collections) collections[c.id] = 0;
  for (const item of all) for (const id of item.collections) if (id in collections) collections[id]++;
  return { all: all.length, starred: all.filter((i) => i.starred).length, canvases: data.canvases.length, collections };
}

/** A view as kept between visits, read back: anything that is not a
 * view any more (a collection since removed) falls back to the default. */
export function parseView(raw: string | null, collections: readonly LibraryCollection[] | null = null): View {
  try {
    const said = raw ? JSON.parse(raw) : null;
    if (!said || typeof said !== "object") return DEFAULT_VIEW;
    const shelfKind = said.shelf?.kind;
    let shelf: Shelf = { kind: "all" };
    if (shelfKind === "starred" || shelfKind === "canvases") shelf = { kind: shelfKind };
    else if (shelfKind === "collection" && typeof said.shelf.id === "string" && (!collections || collections.some((c) => c.id === said.shelf.id))) shelf = { kind: "collection", id: said.shelf.id };
    return {
      shelf,
      sort: SORT_KEYS.includes(said.sort) ? said.sort : "recent",
      agent: null,
      type: null,
      search: "",
    };
  } catch {
    return DEFAULT_VIEW;
  }
}

/** Where a file was carded, as a place the app can go: a room's stream
 * or one of an agent's conversations. Null when it is gone. */
export function originPlace(
  origin: LibraryOrigin | undefined,
  bots: ReadonlyArray<{ id: string; threadId?: string; tasks?: ReadonlyArray<{ id: string }> }>,
  rooms: ReadonlyArray<{ id: string }>,
): { kind: "room"; id: string } | { kind: "chat"; id: string; lane: string } | null {
  if (!origin) return null;
  if (rooms.some((r) => r.id === origin.threadId)) return { kind: "room", id: origin.threadId };
  const bot = bots.find((b) => b.threadId === origin.threadId || b.tasks?.some((t) => t.id === origin.threadId));
  return bot ? { kind: "chat", id: bot.id, lane: origin.threadId } : null;
}

/** The type of a dragged Library item, so a canvas can tell one from a
 * file dragged in from the desktop. */
export const DRAG_TYPE = "application/x-bloks-library-file";

export interface DraggedFile {
  botId: string;
  name: string;
  mime: string;
  size: number;
}

export function readDragged(raw: string): DraggedFile | null {
  try {
    const said = JSON.parse(raw);
    if (typeof said?.botId !== "string" || typeof said?.name !== "string") return null;
    return { botId: said.botId, name: said.name, mime: typeof said.mime === "string" ? said.mime : "", size: Number(said.size) || 0 };
  } catch {
    return null;
  }
}
