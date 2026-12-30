// Canvases: boards the person and their agents draw on together
// (server/canvases.ts, server/library-routes.ts, `bloks canvas`).
//
// Held here: two hands on one canvas never lose each other's work, since
// a save is merged element by element and the later copy of each wins; a
// deletion is not undone by a window that had not heard of it; what an
// agent adds is real Excalidraw, an arrow bound to the two things it
// joins; what an agent reads says what is there in a few lines; and an
// agent adds and reads, while saving by hand, renaming and deleting stay
// the person's.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AddRefused,
  CanvasStore,
  MAX_TOMBSTONES,
  buildElements,
  cleanElement,
  mergeElements,
  readItem,
  summarize,
  wrapWords,
  type SceneElement,
} from "../server/canvases.ts";
import { imageSize } from "../server/library-routes.ts";
import { controlledChain, type ChainTurn } from "./helpers/agent-chain.ts";

const scratch = mkdtempSync(join(tmpdir(), "bloks-canvases-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const CLI = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));

async function bloks(url: string, turn: ChainTurn, home: string, args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { HOME: home, BLOKS_URL: url, BLOKS_TOKEN: turn.token } });
  let out = "", err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const exit = await new Promise<number | null>((resolve) => child.once("close", resolve));
  clearTimeout(timer);
  return { exit, err, body: out.trim() ? JSON.parse(out) : null };
}

const el = (id: string, version: number, extra: Record<string, unknown> = {}): SceneElement => ({ id, type: "rectangle", version, versionNonce: 10, x: 0, y: 0, width: 10, height: 10, ...extra });

describe("merging a save", () => {
  test("the later copy of each element wins, and elements only one side has are kept", () => {
    const kept = [el("a", 3, { x: 1 }), el("b", 1), el("agent-note", 1)];
    const save = [el("a", 4, { x: 99 }), el("b", 1, { x: 50 }), el("new", 1)];
    const { elements, changed } = mergeElements(kept, save);
    assert.equal(changed, true);
    assert.deepEqual(elements.map((e) => [e.id, e.version, e.x]), [["a", 4, 99], ["b", 1, 0], ["agent-note", 1, 0], ["new", 1, 0]]);
  });

  test("an older copy changes nothing, and a tie goes to the lower nonce on every side", () => {
    const kept = [el("a", 5, { versionNonce: 40 })];
    assert.equal(mergeElements(kept, [el("a", 4)]).changed, false);
    assert.equal(mergeElements(kept, [el("a", 5, { versionNonce: 40 })]).changed, false);
    assert.equal(mergeElements(kept, [el("a", 5, { versionNonce: 3, x: 7 })]).elements[0].x, 7);
    assert.equal(mergeElements(kept, [el("a", 5, { versionNonce: 90, x: 7 })]).changed, false);
  });

  test("a deletion stays deleted when a window that had not heard of it saves", () => {
    const kept = [el("a", 6, { isDeleted: true })];
    const { elements } = mergeElements(kept, [el("a", 5, { isDeleted: false })]);
    assert.equal(elements[0].isDeleted, true);
  });

  test("the oldest tombstones go once there are many, and live elements never do", () => {
    const many = Array.from({ length: MAX_TOMBSTONES + 10 }, (_, i) => el(`d${i}`, 2, { isDeleted: true, updated: i }));
    const { elements } = mergeElements([el("live", 1), ...many], [el("x", 1)]);
    assert.equal(elements.filter((e) => e.isDeleted).length, MAX_TOMBSTONES);
    assert.ok(elements.some((e) => e.id === "live") && elements.some((e) => e.id === "x"));
    assert.ok(!elements.some((e) => e.id === "d0"), "the oldest tombstone went first");
  });

  test("a save's elements are checked: an id, a type, a version", () => {
    assert.equal(cleanElement({ id: "ok_1-A", type: "text", version: 2, versionNonce: 1 })?.id, "ok_1-A");
    for (const bad of [null, [], { id: "../x", type: "text", version: 1 }, { id: "a", type: "selection", version: 1 }, { id: "a", type: "text" }, { id: "a", type: "Text!", version: 1 }]) {
      assert.equal(cleanElement(bad), null, JSON.stringify(bad));
    }
  });
});

describe("what an agent adds", () => {
  test("a note is a filled box with its words bound inside it", () => {
    const { added, ids } = buildElements([], [{ kind: "note", text: "Ship on Friday", color: "green" }], 1);
    const [box, words] = added;
    assert.equal(box.type, "rectangle");
    assert.equal(box.backgroundColor, "#b2f2bb");
    assert.equal(words.type, "text");
    assert.equal(words.containerId, box.id);
    assert.deepEqual(box.boundElements, [{ id: words.id, type: "text" }]);
    assert.deepEqual(ids, [{ id: box.id, kind: "note" }]);
  });

  test("an arrow is bound at both ends, and the shapes it joins are told, with a new version", () => {
    const existing = [el("left", 2, { x: 0, y: 0, width: 100, height: 50, versionNonce: 1 })];
    const { added, touched } = buildElements(existing, [
      { kind: "box", text: "Right", x: 400, y: 0, h: 50, ref: "r" },
      { kind: "arrow", from: "left", to: "r", text: "then" },
    ], 7);
    const right = added.find((e) => e.type === "rectangle")!;
    const arrow = added.find((e) => e.type === "arrow")!;
    assert.deepEqual(arrow.startBinding, { elementId: "left", focus: 0, gap: 6 });
    assert.deepEqual(arrow.endBinding, { elementId: right.id, focus: 0, gap: 6 });
    assert.ok((right.boundElements as Array<{ id: string }>).some((b) => b.id === arrow.id), "a shape made in the same call is told in place");
    assert.equal(right.version, 1);
    const left = touched.find((e) => e.id === "left")!;
    assert.equal(left.version, 3);
    assert.deepEqual(left.boundElements, [{ id: arrow.id, type: "arrow" }]);
    // it leaves the left box's right edge for the right box's left one,
    // with the air at each end that its bindings say it has
    assert.deepEqual([arrow.x, arrow.y], [106, 25]);
    assert.deepEqual(arrow.points, [[0, 0], [288, 0]]);
    assert.ok(added.some((e) => e.type === "text" && e.containerId === arrow.id), "the arrow's label rides on it");
  });

  test("an arrow to something that is not there is refused with what to use instead", () => {
    assert.throws(() => buildElements([], [{ kind: "arrow", from: "nope", to: "also" }], 1), (e: unknown) => e instanceof AddRefused && /canvas read/.test((e as Error).message));
  });

  test("things given no place go in a row below what is there", () => {
    const existing = [el("top", 1, { x: 50, y: 0, width: 100, height: 200 })];
    const { added } = buildElements(existing, [{ kind: "text", text: "one" }, { kind: "text", text: "two" }], 1);
    assert.equal(added[0].x, 50);
    assert.equal(added[0].y, 280);
    assert.ok((added[1].x as number) > (added[0].x as number));
    assert.equal(added[1].y, 280);
  });

  test("words wrap by whole words, and a word too long for a line is broken", () => {
    assert.deepEqual(wrapWords("one two three four", 130), ["one two", "three four"]);
    assert.equal(wrapWords("x".repeat(30), 100).length, 4);
  });

  test("what an agent sends is read and checked before anything is made", () => {
    assert.deepEqual(readItem({ kind: "rect", text: "A", w: 300 }), { item: { kind: "box", text: "A", w: 300 } });
    assert.deepEqual(readItem({ kind: "image", name: "/chart.png", x: 1, y: 2 }), { file: { name: "chart.png", x: 1, y: 2 } });
    assert.match((readItem({ kind: "note" }) as { error: string }).error, /needs some text/);
    assert.match((readItem({ kind: "note", text: "a", color: "magenta" }) as { error: string }).error, /not a colour/);
    assert.match((readItem({ kind: "video" }) as { error: string }).error, /note, text, box/);
    assert.match((readItem({ kind: "arrow", from: "a" }) as { error: string }).error, /from and to/);
  });
});

describe("what an agent reads", () => {
  test("a line for each thing, with its id, its words, where it is, and what an arrow joins", () => {
    const { added } = buildElements([], [
      { kind: "note", text: "Idea", ref: "a", x: 0, y: 0 },
      { kind: "box", text: "Plan", ref: "b", x: 400, y: 0 },
      { kind: "arrow", from: "a", to: "b" },
    ], 1);
    const doc = { id: "cv-0123456789abcdef", name: "Launch", createdAt: 0, updatedAt: 0, elements: [...added, el("gone", 2, { isDeleted: true })], appState: {}, files: {} };
    const said = summarize(doc);
    const lines = said.split("\n");
    assert.match(lines[0], /^Canvas "Launch" \(cv-0123456789abcdef\): 3 things on it/);
    assert.match(lines[1], /^- note \S+ "Idea" at 0,0, 260x120$/);
    assert.match(lines[2], /^- rectangle \S+ "Plan" at 400,0/);
    assert.match(lines[3], new RegExp(`^- arrow \\S+ from ${added[0].id} to ${added[2].id}$`));
    assert.ok(!said.includes("gone"), "a deleted element is not on the canvas");
  });
});

describe("kept on disk", () => {
  test("a canvas is made, saved, renamed and removed, its pictures with it", () => {
    const store = new CanvasStore(join(scratch, "store"), () => 100);
    const doc = store.create("Plan");
    assert.match(doc.id, /^cv-[a-f0-9]{16}$/);
    assert.equal(store.save(doc.id, [el("a", 1)])?.changed, true);
    assert.equal(store.save(doc.id, [el("a", 1)])?.changed, false, "the same save twice is no news");
    store.putFile(doc.id, "pic1", "image/png", Buffer.from("png"));
    assert.equal(store.putFile(doc.id, "pic2", "text/html", Buffer.from("<script>")), null, "only pictures");
    assert.equal(store.putFile(doc.id, "../x", "image/png", Buffer.from("png")), null);
    const fresh = new CanvasStore(join(scratch, "store"));
    assert.deepEqual(fresh.get(doc.id)?.elements.map((e) => e.id), ["a"]);
    assert.equal(fresh.readFile(doc.id, "pic1")?.bytes.toString(), "png");
    assert.equal(fresh.rename(doc.id, "Launch")?.name, "Launch");
    assert.deepEqual(fresh.list().map((c) => c.name), ["Launch"]);
    assert.equal(fresh.get("cv-../../etc"), null);
    assert.equal(fresh.remove(doc.id), true);
    assert.equal(fresh.readFile(doc.id, "pic1"), null);
    assert.deepEqual(fresh.list(), []);
  });

  test("a picture's size is read from its header", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x49484452, 12);
    png.writeUInt32BE(640, 16);
    png.writeUInt32BE(480, 20);
    assert.deepEqual(imageSize(png, "image/png"), { width: 640, height: 480 });
    assert.deepEqual(imageSize(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80">'), "image/svg+xml"), { width: 120, height: 80 });
    assert.equal(imageSize(Buffer.from("nonsense"), "image/jpeg"), null);
  });
});

describe("a canvas, end to end", () => {
  test("an agent starts one, adds to it and reads it; the person's save keeps what the agent added", async (t) => {
    const f = await controlledChain(t);
    const h = f.h;
    const a = await f.hire("Designer");
    const files = join(f.home, ".bloks", "artifacts", a.id);
    mkdirSync(files, { recursive: true });
    const png = Buffer.alloc(32);
    png.writeUInt32BE(0x49484452, 12);
    png.writeUInt32BE(200, 16);
    png.writeUInt32BE(100, 20);
    writeFileSync(join(files, "chart.png"), png);
    writeFileSync(join(files, "brief.pdf"), "%PDF-1.4");
    const turn = await f.begin(a);

    const made = await bloks(h.url, turn, f.home, ["canvas", "new", "Launch", "plan"]);
    assert.equal(made.exit, 0, JSON.stringify(made.body));
    const id = made.body.canvas.id;
    assert.equal(made.body.canvas.name, "Launch plan");

    const note = await bloks(h.url, turn, f.home, ["canvas", "add", id, "note", "Ship", "Friday", "--color", "blue"]);
    assert.equal(note.exit, 0, JSON.stringify(note.body));
    const noteId = note.body.added[0].id;
    const several = await bloks(h.url, turn, f.home, ["canvas", "add", id, "--json", JSON.stringify([{ kind: "box", text: "QA", ref: "qa" }, { kind: "arrow", from: noteId, to: "qa" }])]);
    assert.equal(several.exit, 0, JSON.stringify(several.body));
    const picture = await bloks(h.url, turn, f.home, ["canvas", "add", id, "image", "chart.png"]);
    assert.equal(picture.exit, 0, JSON.stringify(picture.body));
    const card = await bloks(h.url, turn, f.home, ["canvas", "add", id, "file", "brief.pdf"]);
    assert.equal(card.exit, 0, JSON.stringify(card.body));
    const missing = await bloks(h.url, turn, f.home, ["canvas", "add", id, "image", "../../.bloks/config.json"]);
    assert.equal(missing.exit, 1);

    const read = await bloks(h.url, turn, f.home, ["canvas", "read", id]);
    assert.equal(read.exit, 0, JSON.stringify(read.body));
    assert.match(read.body.summary, /"Ship Friday"/);
    assert.match(read.body.summary, /"QA"/);
    assert.match(read.body.summary, /file "chart.png"/);
    assert.match(read.body.summary, /"brief.pdf\s*PDF · 8 B"/);
    const arrow = read.body.elements.find((e: any) => e.type === "arrow");
    assert.equal(arrow.from, noteId);
    assert.ok(!("seed" in arrow), "trimmed to what says what and where");
    const image = read.body.elements.find((e: any) => e.type === "image");
    assert.deepEqual([image.width, image.height], [200, 100]);
    const bytes = await h.fetch(`/api/canvases/${id}/files/${image.fileId}`);
    assert.equal(bytes.status, 200);
    assert.equal(bytes.headers.get("content-type"), "image/png");
    assert.equal(bytes.headers.get("content-security-policy"), "sandbox");

    // the person saves what they had, which never heard of the picture:
    // the picture stays, and their move of the note wins
    const full = await h.json(`/api/canvases/${id}`);
    const noteNow = full.elements.find((e: any) => e.id === noteId);
    const theirs = full.elements.filter((e: any) => e.type !== "image").map((e: any) => (e.id === noteId ? { ...e, x: 900, version: e.version + 1 } : e));
    const saved = await h.fetch(`/api/canvases/${id}`, { method: "PUT", body: JSON.stringify({ elements: theirs }) });
    assert.equal(saved.status, 200);
    const after = await bloks(h.url, turn, f.home, ["canvas", "read", id, "--full"]);
    assert.equal(after.body.elements.find((e: any) => e.id === noteId).x, 900);
    assert.equal(after.body.elements.find((e: any) => e.id === noteId).version, noteNow.version + 1);
    assert.ok(after.body.elements.some((e: any) => e.type === "image"), "what the agent added meanwhile is kept");

    // an agent adds and reads; saving by hand, renaming and deleting are not its
    assert.equal((await f.agent(turn, `/api/canvases/${id}`, { elements: [] }, "PUT")).status, 403);
    assert.equal((await f.agent(turn, `/api/canvases/${id}`, { name: "Mine" }, "PATCH")).status, 403);
    assert.equal((await f.agent(turn, `/api/canvases/${id}`, undefined, "DELETE")).status, 403);

    // it shows in the Library, and `dock show canvas` names a real one
    const library = await h.json("/api/library");
    assert.deepEqual(library.canvases.map((c: any) => [c.id, c.name]), [[id, "Launch plan"]]);
    const shown = await bloks(h.url, turn, f.home, ["dock", "show", "canvas", id]);
    assert.equal(shown.exit, 0, JSON.stringify(shown.body));
    const nothing = await bloks(h.url, turn, f.home, ["dock", "show", "canvas", "cv-0000000000000000"]);
    assert.equal(nothing.exit, 1);

    // the person deletes it, and it leaves the Library
    assert.equal((await h.fetch(`/api/canvases/${id}`, { method: "DELETE" })).status, 200);
    assert.deepEqual((await h.json("/api/library")).canvases, []);
    await f.finish(turn, a);
  });
});
