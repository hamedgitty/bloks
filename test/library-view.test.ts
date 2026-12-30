// The Library page's own reading of what the server lists
// (src/lib/library.ts), the canvas a conversation's side panel shows
// (src/lib/dock.ts), and the canvas frames off the stream
// (src/lib/canvasEvents.ts). Sorting, filtering and searching happen in
// the page, so a person typing never waits on a request; what is kept
// between visits is read back carefully, so a removed collection or a
// stray value opens the Library on everything rather than on nothing.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  DEFAULT_VIEW,
  itemsFor,
  originPlace,
  parseView,
  readDragged,
  shelfCounts,
  typeOf,
  type LibraryCanvas,
  type LibraryFile,
} from "../src/lib/library.ts";
import { chatKey, closeCanvas, openCanvas, parseDock, placeIn, DOCK_PANELS } from "../src/lib/dock.ts";
import { noteCanvasFrame } from "../src/lib/canvasEvents.ts";
import { initialState, reducer } from "../src/state/reducer.ts";
import { goTo, placeOf } from "../src/lib/navHistory.ts";

const file = (name: string, extra: Partial<LibraryFile> = {}): LibraryFile => ({
  kind: "file",
  key: `file:${extra.botId ?? "b1"}/${name}`,
  botId: "b1",
  agent: "Ada",
  name,
  mime: "text/plain",
  size: 10,
  modifiedAt: 1,
  href: "",
  starred: false,
  collections: [],
  ...extra,
});

const canvas = (name: string, extra: Partial<LibraryCanvas> = {}): LibraryCanvas => ({
  kind: "canvas",
  key: `canvas:cv-${name}`,
  id: `cv-${name}`,
  name,
  createdAt: 0,
  modifiedAt: 1,
  elements: 0,
  authors: [],
  starred: false,
  collections: [],
  ...extra,
});

describe("the Library's list", () => {
  const files = [
    file("reports/q10.pdf", { mime: "application/pdf", modifiedAt: 30, size: 500 }),
    file("reports/q2.pdf", { mime: "application/pdf", modifiedAt: 10, size: 900, starred: true }),
    file("chart.png", { mime: "image/png", modifiedAt: 20, botId: "b2", agent: "Ben", collections: ["col-a"] }),
    file("plan.xlsx", { mime: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", modifiedAt: 5 }),
  ];
  const canvases = [canvas("board", { modifiedAt: 25, collections: ["col-a"] })];

  test("each thing is a kind a person filters by", () => {
    assert.deepEqual([...files, ...canvases].map(typeOf), ["document", "document", "image", "sheet", "canvas"]);
    assert.equal(typeOf(file("site.html", { mime: "text/html" })), "page");
    assert.equal(typeOf(file("deck.pptx", { mime: "application/octet-stream" })), "slides");
    assert.equal(typeOf(file("x.bin", { mime: "application/octet-stream" })), "other");
  });

  test("sorted the way it was asked, names read the way a person reads numbers", () => {
    const by = (sort: typeof DEFAULT_VIEW.sort) => itemsFor({ files, canvases }, { ...DEFAULT_VIEW, sort }).map((i) => i.name);
    assert.deepEqual(by("recent"), ["reports/q10.pdf", "board", "chart.png", "reports/q2.pdf", "plan.xlsx"]);
    assert.deepEqual(by("name"), ["board", "chart.png", "plan.xlsx", "reports/q2.pdf", "reports/q10.pdf"]);
    assert.deepEqual(by("size"), ["reports/q2.pdf", "reports/q10.pdf", "chart.png", "plan.xlsx", "board"]);
    assert.deepEqual(by("agent"), ["reports/q10.pdf", "reports/q2.pdf", "plan.xlsx", "chart.png", "board"], "agents by name, canvases after");
    assert.deepEqual(by("type"), ["reports/q2.pdf", "reports/q10.pdf", "plan.xlsx", "chart.png", "board"]);
  });

  test("a shelf, then the filters, then the search", () => {
    const names = (view: Partial<typeof DEFAULT_VIEW>) => itemsFor({ files, canvases }, { ...DEFAULT_VIEW, ...view }).map((i) => i.name);
    assert.deepEqual(names({ shelf: { kind: "starred" } }), ["reports/q2.pdf"]);
    assert.deepEqual(names({ shelf: { kind: "canvases" } }), ["board"]);
    assert.deepEqual(names({ shelf: { kind: "collection", id: "col-a" } }), ["board", "chart.png"]);
    assert.deepEqual(names({ agent: "b2" }), ["chart.png"], "a canvas is no agent's");
    assert.deepEqual(names({ type: "document" }), ["reports/q10.pdf", "reports/q2.pdf"]);
    assert.deepEqual(names({ search: "ben" }), ["chart.png"], "the agent's name is searched too");
    assert.deepEqual(names({ search: "REPORTS q2" }), ["reports/q2.pdf"]);
  });

  test("each shelf is counted", () => {
    const counts = shelfCounts({ files, canvases, collections: [{ id: "col-a", name: "Launch", createdAt: 0 }] });
    assert.deepEqual(counts, { all: 5, starred: 1, canvases: 1, collections: { "col-a": 2 } });
  });

  test("a view kept between visits is read back, and anything gone falls back to everything", () => {
    assert.deepEqual(parseView(JSON.stringify({ shelf: { kind: "starred" }, sort: "name" })), { ...DEFAULT_VIEW, shelf: { kind: "starred" }, sort: "name" });
    assert.deepEqual(parseView(JSON.stringify({ shelf: { kind: "collection", id: "col-gone" } }), []).shelf, { kind: "all" });
    assert.deepEqual(parseView(JSON.stringify({ sort: "loudest", shelf: { kind: "trash" } })), DEFAULT_VIEW);
    assert.deepEqual(parseView("{nope"), DEFAULT_VIEW);
    assert.deepEqual(parseView(null), DEFAULT_VIEW);
  });

  test("where a file was made is a room's stream or one of an agent's conversations, while it is there", () => {
    const bots = [{ id: "b1", threadId: "t-main", tasks: [{ id: "t-main" }, { id: "t-side" }] }];
    const rooms = [{ id: "room-1" }];
    assert.deepEqual(originPlace({ threadId: "t-side", messageId: "m", at: 1 }, bots, rooms), { kind: "chat", id: "b1", lane: "t-side" });
    assert.deepEqual(originPlace({ threadId: "room-1", messageId: "m", at: 1 }, bots, rooms), { kind: "room", id: "room-1" });
    assert.equal(originPlace({ threadId: "t-closed", messageId: "m", at: 1 }, bots, rooms), null);
    assert.equal(originPlace(undefined, bots, rooms), null);
  });

  test("a file dragged onto a canvas is read back, or is nothing", () => {
    assert.deepEqual(readDragged(JSON.stringify({ botId: "b1", name: "a.png", mime: "image/png", size: 3 })), { botId: "b1", name: "a.png", mime: "image/png", size: 3 });
    assert.equal(readDragged("{}"), null);
    assert.equal(readDragged("not json"), null);
  });
});

describe("the Library as a place", () => {
  test("opening it, on a canvas or its list, is a place Back returns to", () => {
    const onCanvas = reducer(initialState, { type: "openLibrary", canvas: "cv-0123456789abcdef" });
    assert.equal(onCanvas.page, "library");
    assert.deepEqual(placeOf(onCanvas), { kind: "library", canvas: "cv-0123456789abcdef" });
    const list = reducer(onCanvas, { type: "openLibrary", canvas: null });
    assert.deepEqual(placeOf(list), { kind: "library", canvas: null });
    assert.deepEqual(goTo({ kind: "library", canvas: "cv-0123456789abcdef" }), [{ type: "openLibrary", canvas: "cv-0123456789abcdef" }]);
    // opening it plainly keeps the canvas it was on
    assert.equal(reducer(onCanvas, { type: "openLibrary" }).libraryCanvas, "cv-0123456789abcdef");
  });
});

describe("a canvas beside a conversation", () => {
  const key = chatKey("b1", "t1");

  test("the panel is one of the dock's, ahead of the extensions", () => {
    assert.ok(DOCK_PANELS.includes("canvas"));
    assert.equal(DOCK_PANELS.at(-1), "extensions");
  });

  test("a conversation remembers which canvas it showed, and forgets it when put back on the list", () => {
    const opened = openCanvas({ places: {}, width: 480 }, key, "cv-0123456789abcdef", 1);
    const place = placeIn(opened, key);
    assert.deepEqual([place.open, place.panel, place.canvas, place.tabs], [true, "canvas", "cv-0123456789abcdef", ["canvas"]]);
    const stored = parseDock(JSON.stringify(opened.places), "480");
    assert.equal(placeIn(stored, key).canvas, "cv-0123456789abcdef");
    assert.equal(placeIn(closeCanvas(opened, key, 2), key).canvas, undefined);
    assert.equal(placeIn(closeCanvas(opened, key, 2), key).panel, "canvas", "the panel stays, on its list");
  });

  test("a stored canvas that is not a canvas id is dropped", () => {
    const stored = parseDock(JSON.stringify({ [key]: { open: true, panel: "canvas", tabs: ["canvas"], docs: [], doc: null, at: 1, canvas: "../../etc" } }), "480");
    assert.equal(placeIn(stored, key).canvas, undefined);
  });

  test("a frame about a canvas says who changed it and what an agent added", () => {
    const heard = noteCanvasFrame({ kind: "canvas", id: "cv-0123456789abcdef", by: "Ada", botId: "b1", added: ["e1", 7, "e2"], edited: ["e3"], removed: 2, change: "c1" });
    assert.deepEqual(heard && { ...heard, n: 0 }, { id: "cv-0123456789abcdef", by: "Ada", botId: "b1", added: ["e1", "e2"], edited: ["e3"], removed: 2, change: "c1", n: 0 });
    const own = noteCanvasFrame({ kind: "canvas", id: "cv-0123456789abcdef", by: "you" });
    assert.deepEqual(own && { ...own, n: 0 }, { id: "cv-0123456789abcdef", by: "you", botId: null, added: [], edited: [], removed: 0, change: null, n: 0 });
    assert.equal(noteCanvasFrame({ kind: "library" }), null);
  });
});
