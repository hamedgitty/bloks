// What agents draw on a canvas beyond one thing at a time: diagrams laid
// out for them, boards of columns, changes to what is there, and all of it
// able to be taken back (server/canvas-layout.ts, server/canvases.ts), and
// the picture a canvas has on a card (server/canvas-preview.ts).
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { layoutDiagram, readFlow, type Laid, type Sized } from "../server/canvas-layout.ts";
import { previewSvg, tone } from "../server/canvas-preview.ts";
import { AddRefused, CanvasStore, MAX_UNDO, buildElements, editElements, eraseElements, readEdit, readItem, summarize, type AddItem, type CanvasDoc, type SceneElement } from "../server/canvases.ts";
import { controlledChain, type ChainTurn } from "./helpers/agent-chain.ts";

const scratch = mkdtempSync(join(tmpdir(), "bloks-canvas-drawing-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const CLI = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));
const SCOUT = { id: "b-scout", name: "Scout" };

const box = (id: string, width = 160, height = 64): Sized => ({ id, width, height });
const at = (laid: Laid, id: string) => laid.places.get(id)!;
const item = (raw: unknown): AddItem => {
  const read = readItem(raw);
  assert.ok("item" in read, JSON.stringify(read));
  return read.item;
};
const by = (elements: readonly SceneElement[], words: string) => {
  const label = elements.find((e) => e.type === "text" && String(e.originalText) === words)!;
  return elements.find((e) => e.id === label.containerId) ?? label;
};

function overlaps(laid: Laid, things: readonly Sized[]): string[] {
  const hit: string[] = [];
  for (const [i, a] of things.entries()) {
    for (const b of things.slice(i + 1)) {
      const [p, q] = [at(laid, a.id), at(laid, b.id)];
      if (p.x < q.x + b.width && q.x < p.x + a.width && p.y < q.y + b.height && q.y < p.y + a.height) hit.push(`${a.id} and ${b.id}`);
    }
  }
  return hit;
}

describe("laying a diagram out", () => {
  test("each thing comes after what leads to it, across or down", () => {
    const things = [box("c"), box("a"), box("b")];
    const edges = [{ from: "a", to: "b" }, { from: "b", to: "c" }];
    const right = layoutDiagram(things, edges);
    assert.ok(at(right, "a").x < at(right, "b").x && at(right, "b").x < at(right, "c").x);
    assert.equal(at(right, "a").y, at(right, "c").y, "a straight run stays on one line");
    const down = layoutDiagram(things, edges, "down");
    assert.ok(at(down, "a").y < at(down, "b").y && at(down, "b").y < at(down, "c").y);
  });

  test("nothing is drawn on top of anything else, however many branches there are", () => {
    const things = Array.from({ length: 24 }, (_, i) => box(`n${i}`, 120 + (i % 5) * 40, 64 + (i % 3) * 30));
    const edges = things.slice(1).map((_, i) => ({ from: `n${Math.floor(i / 3)}`, to: `n${i + 1}` }));
    for (const direction of ["right", "down"] as const) assert.deepEqual(overlaps(layoutDiagram(things, edges, direction), things), []);
  });

  test("an arrow that skips a step bends round what is between, not over it", () => {
    const things = [box("a"), box("b"), box("c")];
    const laid = layoutDiagram(things, [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "a", to: "c" }]);
    const [bend] = laid.bends[2];
    assert.ok(bend, "the long arrow has a point to pass through");
    const b = at(laid, "b");
    assert.ok(bend.y < b.y || bend.y > b.y + 64, "which is not inside the thing it passes");
    assert.deepEqual(laid.bends[0], []);
  });

  test("a loop is drawn, with the first thing named still first, and one arrow each way does not hide the other", () => {
    const things = [box("draft"), box("review")];
    const laid = layoutDiagram(things, [{ from: "draft", to: "review" }, { from: "review", to: "draft" }]);
    assert.ok(at(laid, "draft").x < at(laid, "review").x);
    assert.equal(laid.bends[0].length, 0);
    assert.equal(laid.bends[1].length, 1);
  });

  test("things nothing joins still get a place, and nothing at all is nothing", () => {
    const laid = layoutDiagram([box("a"), box("b")], []);
    assert.deepEqual(overlaps(laid, [box("a"), box("b")]), []);
    const empty = layoutDiagram([], []);
    assert.deepEqual([empty.width, empty.height, empty.places.size], [0, 0, 0]);
  });

  test("a line of words is a diagram: the same words are the same thing, and words after a colon are the arrow's", () => {
    const flow = readFlow("Landing > Sign up -> First task; sign up > Drop off: no email\nFirst task > Invite")!;
    assert.deepEqual(flow.nodes.map((n) => n.text), ["Landing", "Sign up", "First task", "Drop off", "Invite"]);
    assert.deepEqual(flow.edges.map((e) => [e.from, e.to, e.text]), [["n1", "n2", undefined], ["n2", "n3", undefined], ["n2", "n4", "no email"], ["n3", "n5", undefined]]);
    assert.equal(readFlow("just words"), null);
    assert.equal(readFlow("a > https://example.com")!.nodes[1].text, "https://example.com", "an address keeps its colon");
  });
});

describe("a diagram and a board on a canvas", () => {
  test("a diagram is real shapes and arrows bound at both ends, each carrying who drew it", () => {
    const { added, ids } = buildElements([], [item({ kind: "diagram", text: "Landing > Sign up > First task; Sign up > Drop off: no email" })], 1, SCOUT);
    const shapes = added.filter((e) => e.type === "rectangle");
    const arrows = added.filter((e) => e.type === "arrow");
    assert.equal(shapes.length, 4);
    assert.equal(arrows.length, 3);
    for (const arrow of arrows) {
      for (const end of ["startBinding", "endBinding"] as const) {
        const held = shapes.find((s) => s.id === (arrow[end] as { elementId: string }).elementId)!;
        assert.ok((held.boundElements as Array<{ id: string }>).some((b) => b.id === arrow.id), "the shape knows the arrow, so dragging it brings the arrow");
      }
    }
    assert.ok(added.every((e) => (e.customData as { by: unknown }).by), "every piece, its words too");
    assert.deepEqual((added[0].customData as { by: unknown }).by, SCOUT);
    assert.equal(ids.filter((i) => i.kind === "arrow").length, 3);
    assert.ok(added.every((e) => Number.isInteger(e.x) && Number.isInteger(e.y)));
  });

  test("the next thing goes below a diagram, and one below what was there", () => {
    const first = buildElements([], [item({ kind: "diagram", text: "A > B" }), item({ kind: "note", text: "Under it" })], 1);
    const floor = Math.max(...first.added.filter((e) => e.type === "rectangle" && e.backgroundColor === "#ffffff").map((e) => Number(e.y) + Number(e.height)));
    assert.ok(Number(by(first.added, "Under it").y) > floor);
    const second = buildElements(first.added, [item({ kind: "diagram", text: "C > D" })], 2);
    assert.ok(Number(by(second.added, "C").y) > Number(by(first.added, "Under it").y));
  });

  test("a board is a title and its cards under it, column by column", () => {
    const { added } = buildElements([], [item({ kind: "board", columns: [{ title: "Now", cards: ["Write the post", "Record the demo"] }, { title: "Next", color: "blue", cards: ["Launch"] }] })], 1);
    const [now, next] = [by(added, "Now"), by(added, "Next")];
    assert.ok(Number(now.x) < Number(next.x) && now.y === next.y);
    const [post, demo] = [by(added, "Write the post"), by(added, "Record the demo")];
    assert.equal(post.x, now.x);
    assert.ok(Number(demo.y) >= Number(post.y) + Number(post.height));
    assert.equal(by(added, "Launch").backgroundColor, "#a5d8ff");
  });

  test("a title is large, and what comes after it clears it", () => {
    const { added: elements } = buildElements([], [item({ kind: "title", text: "Launch week" }), item({ kind: "note", text: "Ship it" })], 1);
    const title = by(elements, "Launch week");
    assert.equal(title.fontSize, 36);
    const note = by(elements, "Ship it");
    assert.ok((note.y as number) >= (title.y as number) + (title.height as number) || (note.x as number) >= (title.x as number) + (title.width as number));
    assert.ok("error" in readItem({ kind: "title", text: " " }));
  });

  test("a diagram that makes no sense is refused with what to say instead", () => {
    const wrong = (raw: unknown) => {
      const read = readItem(raw);
      assert.ok("error" in read, JSON.stringify(read));
      return read.error;
    };
    assert.match(wrong({ kind: "diagram", text: "only words" }), /what leads to what/);
    assert.match(wrong({ kind: "diagram", nodes: [{ id: "a", text: "A" }], edges: [{ from: "a", to: "b" }] }), /b is not one of them/);
    assert.match(wrong({ kind: "diagram", nodes: [{ id: "a", text: "A" }, { id: "a", text: "B" }] }), /two nodes/);
    assert.match(wrong({ kind: "diagram", nodes: Array.from({ length: 61 }, (_, i) => ({ id: `n${i}`, text: "x" })) }), /up to 60/);
    assert.match(wrong({ kind: "board", columns: [{ cards: ["x"] }] }), /needs a title/);
  });
});

describe("changing what is there", () => {
  const scene = () => buildElements([], [item({ kind: "diagram", text: "A > B" })], 1, SCOUT).added;

  test("new words wrap in their shape, which grows when they no longer fit", () => {
    const elements = scene();
    const a = by(elements, "A");
    const long = "Read every word somebody wrote to us this week and put the ones that agree together before lunch";
    const changed = editElements(elements, [{ id: a.id, text: long }], 2);
    const now = changed.find((e) => e.id === a.id)!;
    const label = changed.find((e) => e.containerId === a.id)!;
    assert.equal(label.originalText, long);
    assert.ok(String(label.text).includes("\n"));
    assert.ok(Number(now.height) > Number(a.height));
    assert.ok(Number(label.y) >= Number(now.y) && Number(label.y) + Number(label.height) <= Number(now.y) + Number(now.height), "the words are inside it");
    assert.equal(now.version, a.version + 1, "one change is one new version, however many steps it took");
  });

  test("moving a thing brings its words and draws its arrows to where it is", () => {
    const elements = scene();
    const [a, b] = [by(elements, "A"), by(elements, "B")];
    const changed = editElements(elements, [{ id: b.id, x: Number(b.x), y: Number(b.y) + 400, color: "green" }], 2);
    const arrow = changed.find((e) => e.type === "arrow")!;
    const points = arrow.points as Array<[number, number]>;
    const tip = Number(arrow.y) + points.at(-1)![1];
    const now = changed.find((e) => e.id === b.id)!;
    assert.equal(now.backgroundColor, "#b2f2bb");
    assert.ok(tip > Number(a.y) + 200 && tip <= Number(now.y) + Number(now.height), "the arrow reaches the new place");
    const label = changed.find((e) => e.containerId === b.id)!;
    assert.ok(Number(label.y) > Number(now.y) - 1);
  });

  test("what the person locked is left alone, and a label is changed through its shape", () => {
    const elements = scene().map((e) => (e.type === "rectangle" ? { ...e, locked: true } : e));
    const a = by(elements, "A");
    assert.throws(() => editElements(elements, [{ id: a.id, text: "x" }], 2), (e: unknown) => e instanceof AddRefused && /locked/.test(e.message));
    assert.throws(() => eraseElements(elements, [a.id], 2), (e: unknown) => e instanceof AddRefused && /locked/.test(e.message));
    const label = elements.find((e) => e.containerId === a.id)!;
    assert.throws(() => editElements(elements, [{ id: label.id, text: "x" }], 2), /change that one's text/);
  });

  test("an agent takes off what agents drew, with its words and arrows, and never the person's own", () => {
    const elements = scene();
    const [a, b] = [by(elements, "A"), by(elements, "B")];
    const mine = { ...a, id: "mine", customData: undefined, boundElements: null } as SceneElement;
    const changed = eraseElements([...elements, mine], [a.id], 2);
    const gone = changed.filter((e) => e.isDeleted).map((e) => e.type).sort();
    assert.deepEqual(gone, ["arrow", "rectangle", "text"]);
    assert.deepEqual(changed.find((e) => e.id === b.id)!.boundElements, (b.boundElements as Array<{ id: string; type: string }>).filter((x) => x.type === "text"), "B no longer holds the arrow");
    assert.throws(() => eraseElements([...elements, mine], ["mine"], 2), /the person's own drawing/);
  });

  test("the person's own arrow to a thing that goes stays, let go at that end", () => {
    const elements = scene().map((e) => (e.type === "arrow" ? { ...e, customData: undefined } : e));
    const a = by(elements, "A");
    const changed = eraseElements(elements, [a.id], 2);
    const arrow = changed.find((e) => e.type === "arrow")!;
    assert.notEqual(arrow.isDeleted, true);
    assert.equal(arrow.startBinding, null);
    assert.ok(arrow.endBinding);
  });

  test("a change is read and checked", () => {
    assert.deepEqual(readEdit({ id: "abc", text: "Hi", color: "Blue", x: 1, y: 2 }), { id: "abc", text: "Hi", color: "blue", x: 1, y: 2 });
    assert.match((readEdit({ id: "abc" }) as { error: string }).error, /say what to change/);
    assert.match((readEdit({ id: "abc", color: "mauve" }) as { error: string }).error, /not a colour/);
    assert.match((readEdit({ text: "x" }) as { error: string }).error, /needs the id/);
  });
});

describe("taking an agent's change back", () => {
  const store = () => new CanvasStore(mkdtempSync(join(scratch, "undo-")));
  const shown = (doc: CanvasDoc) => doc.elements.filter((e) => !e.isDeleted);

  test("what it added goes, and what it changed is as it was, in the order it was done", () => {
    const s = store();
    const { id } = s.create("Plan");
    s.add(id, [item({ kind: "note", text: "Ship Friday" })], SCOUT);
    const note = by(s.get(id)!.elements, "Ship Friday");
    s.edit(id, [{ id: note.id, text: "Ship Monday", color: "red" }], SCOUT);
    assert.equal(s.meta(s.get(id)!).undo!.by, "Scout");
    const first = s.takeBack(id)!;
    assert.equal(by(first.doc.elements, "Ship Friday").backgroundColor, note.backgroundColor);
    const second = s.takeBack(id)!;
    assert.deepEqual(shown(second.doc), []);
    assert.equal(s.takeBack(id), null);
    assert.equal(s.meta(s.get(id)!).undo, undefined);
  });

  test("what the person has touched since stays as they left it, though a window that only opened it moved its version on", () => {
    const s = store();
    const { id } = s.create("Plan");
    s.add(id, [item({ kind: "note", text: "Keep" }), item({ kind: "note", text: "Drop" })], SCOUT);
    const all = s.get(id)!.elements;
    // a window opening the canvas numbers every element, and the person
    // drags one note
    const keep = by(all, "Keep");
    s.save(id, all.map((e) => ({ ...e, index: "a1", version: e.version + 3, ...(e.id === keep.id ? { x: 500 } : {}) })));
    const { doc } = s.takeBack(id)!;
    assert.deepEqual(shown(doc).map((e) => String(e.originalText ?? e.type)).sort(), ["Keep", "rectangle"], "the note they moved, with its words");
    assert.equal(shown(doc)[0].x, 500);
  });

  test("a removal comes back, and changes survive a restart, a few of them", () => {
    const s = store();
    const { id } = s.create("Plan");
    s.add(id, [item({ kind: "diagram", text: "A > B" })], SCOUT);
    s.erase(id, [by(s.get(id)!.elements, "A").id], SCOUT);
    assert.equal(shown(s.get(id)!).length, 2);
    const again = new CanvasStore(s.root);
    const { doc } = again.takeBack(id)!;
    assert.equal(shown(doc).length, 5);
    assert.ok((by(doc.elements, "B").boundElements as unknown[]).length === 2, "and B holds the arrow again");
    for (let i = 0; i < MAX_UNDO + 4; i++) again.add(id, [item({ kind: "note", text: `n${i}` })], SCOUT);
    let undone = 0;
    while (again.takeBack(id)) undone++;
    assert.equal(undone, MAX_UNDO);
  });

  test("a copy has the scene and its pictures and none of the changes, and removing a canvas leaves nothing", () => {
    const s = store();
    const { id } = s.create("Plan");
    s.putFile(id, "pic1", "image/png", Buffer.from([1, 2, 3]));
    s.add(id, [item({ kind: "note", text: "Hello" })], SCOUT);
    const copy = s.duplicate(id, "Plan copy")!;
    assert.equal(copy.elements.length, 2);
    assert.deepEqual([...s.readFile(copy.id, "pic1")!.bytes], [1, 2, 3]);
    assert.equal(s.meta(copy).undo, undefined);
    assert.equal(s.list().length, 2, "a file of changes is not read as a canvas");
    assert.deepEqual(s.meta(copy).authors, [SCOUT]);
    s.remove(id);
    s.remove(copy.id);
    assert.deepEqual(readdirSync(s.root), []);
  });
});

describe("a canvas as a picture", () => {
  const doc = (elements: SceneElement[], extra: Partial<CanvasDoc> = {}): CanvasDoc => ({ id: "cv-0123456789abcdef", name: "x", createdAt: 0, updatedAt: 0, elements, appState: {}, files: {}, ...extra });

  test("shapes, lines and words are drawn, words escaped, and a hostile field never reaches the picture", () => {
    const { added } = buildElements([], [item({ kind: "note", text: "<script>alert(1)</script> & more" }), item({ kind: "diagram", text: "A > B" })], 1);
    const nasty = added.map((e) => (e.type === "rectangle" ? { ...e, strokeColor: '"/><script>x</script>', x: "1\"/><script>" as unknown as number } : e));
    for (const svg of [previewSvg(doc(added))!, previewSvg(doc(nasty))!]) {
      assert.match(svg, /^<svg [^>]*viewBox="[-\d. ]+"/);
      assert.ok(!svg.includes("<script"), "no tag of anybody's");
      assert.ok(svg.includes("&lt;script&gt;"));
      assert.ok(!svg.includes("NaN") && !svg.includes("Infinity"));
    }
  });

  test("a small picture is carried in it, a big one is the space it takes, and an SVG never is", () => {
    const image = (fileId: string) => buildElements([], [{ kind: "image", fileId, mime: "image/png", width: 100, height: 50 }], 1).added;
    const png = "data:image/png;base64,AAAA";
    assert.ok(previewSvg(doc(image("p")), { picture: () => png })!.includes(png));
    for (const other of [null, "data:image/svg+xml;base64,AAAA", "https://example.com/x.png"]) {
      assert.ok(!previewSvg(doc(image("p")), { picture: () => other })!.includes("<image"));
    }
  });

  test("the dark turns colours over the way the canvas does", () => {
    assert.equal(tone("#ffffff", true, "#000000"), "#121212");
    assert.equal(tone("transparent", true, "#000000"), "none");
    assert.equal(tone("url(#x)", false, "#1e1e1e"), "#1e1e1e");
    const { added } = buildElements([], [item({ kind: "note", text: "Hi" })], 1);
    assert.notEqual(previewSvg(doc(added)), previewSvg(doc(added), { dark: true }));
  });

  test("an empty canvas has no picture", () => {
    assert.equal(previewSvg(doc([])), null);
    const { added } = buildElements([], [item({ kind: "note", text: "Hi" })], 1);
    assert.equal(previewSvg(doc(added.map((e) => ({ ...e, isDeleted: true })))), null);
  });
});

test("what an agent reads says who drew each thing and what is locked", () => {
  const { added } = buildElements([], [item({ kind: "note", text: "Hi" })], 1, SCOUT);
  const said = summarize({ id: "cv-0123456789abcdef", name: "Plan", createdAt: 0, updatedAt: 0, elements: added.map((e) => ({ ...e, locked: true })), appState: {}, files: {} });
  assert.match(said, /note .* "Hi" at .*, drawn by Scout, locked by the person/);
});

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

test("an agent draws, changes and removes from its command, and the person takes it back", async (t) => {
  const f = await controlledChain(t);
  const h = f.h;
  const a = await f.hire("Designer");
  const turn = await f.begin(a);
  const id = (await bloks(h.url, turn, f.home, ["canvas", "new", "Signup"])).body.canvas.id;

  const drawn = await bloks(h.url, turn, f.home, ["canvas", "diagram", id, "--down", "Landing > Sign up; Sign up > Drop off: no email"]);
  assert.equal(drawn.exit, 0, JSON.stringify(drawn.body) + drawn.err);
  const board = await bloks(h.url, turn, f.home, ["canvas", "board", id, "Now: Write the post | Record the demo", "Next: Launch"]);
  assert.equal(board.exit, 0, JSON.stringify(board.body));
  const read = await bloks(h.url, turn, f.home, ["canvas", "read", id]);
  assert.match(read.body.summary, /"Landing" .*drawn by Designer/);
  const landing = drawn.body.added[0].id;

  const edited = await bloks(h.url, turn, f.home, ["canvas", "edit", id, landing, "Home page", "--color", "green"]);
  assert.equal(edited.exit, 0, JSON.stringify(edited.body));
  const removed = await bloks(h.url, turn, f.home, ["canvas", "remove", id, landing]);
  assert.equal(removed.exit, 0, JSON.stringify(removed.body));
  const nothing = await bloks(h.url, turn, f.home, ["canvas", "remove", id, landing]);
  assert.equal(nothing.exit, 1);

  // taking back is the person's, and so is a drawing of theirs
  assert.equal((await f.agent(turn, `/api/canvases/${id}/undo`, {}, "POST")).status, 403);
  const back = await h.fetch(`/api/canvases/${id}/undo`, { method: "POST", body: "{}" });
  assert.equal(back.status, 200);
  assert.equal(((await back.json()) as { by: string }).by, "Designer");
  assert.match((await h.json(`/api/canvases/${id}`)).summary, /"Home page"/);

  // the picture for its card: an image that can run and fetch nothing
  const library = await h.json("/api/library");
  assert.deepEqual(library.canvases[0].authors, [{ id: a.id, name: "Designer" }]);
  const picture = await h.fetch(`/api/canvases/${id}/preview?theme=dark&v=${library.canvases[0].modifiedAt}`);
  assert.equal(picture.status, 200);
  assert.match(picture.headers.get("content-type")!, /^image\/svg\+xml/);
  assert.match(picture.headers.get("content-security-policy")!, /default-src 'none'.*sandbox/);
  assert.match(picture.headers.get("cache-control")!, /immutable/);
  assert.match(await picture.text(), /Home page/);

  const copied = await h.fetch("/api/canvases", { method: "POST", body: JSON.stringify({ from: id, name: "Signup copy" }) });
  assert.equal(copied.status, 201);
  const blank = await h.json("/api/canvases");
  assert.equal(blank.canvases.length, 2);
  await f.finish(turn, a);
});
