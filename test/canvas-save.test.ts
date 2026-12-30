// Keeping what a person draws, and where they look at it from: a save
// carries only what changed, a save that fails is tried again until it
// goes, nothing is dropped when the canvas closes, and a board opens with
// everything in view or where it was left.
import { beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";
import { CanvasSaver, RETRY_MS, SAVE_MS, type SaveBody, type SaveState } from "../src/lib/canvasSave.ts";
import { cursorId, drawnHue, hueOfHex } from "../src/lib/canvasCursor.ts";
import { BLOK_COLORS } from "../src/lib/mascot.ts";
import { boundsOf, centred, fit, keepSpot, lastSpot, scrollTo, shows, spotOf } from "../src/lib/canvasPlace.ts";

type E = { id: string; version: number };
const el = (id: string, version = 1): E => ({ id, version });
/** Lets what a timer set going finish. */
const settle = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

/** A saver over a server that can be told to fail. */
function board() {
  const sent: Array<SaveBody<E> & { leaving: boolean }> = [];
  const said: SaveState[] = [];
  const server = { fails: null as null | { status?: number } };
  const saver = new CanvasSaver<E>(
    async (body, leaving) => {
      sent.push({ ...body, leaving });
      if (server.fails) throw Object.assign(new Error("no"), server.fails);
    },
    (state) => said.push(state),
  );
  return { saver, sent, said, server };
}

describe("saving a canvas", () => {
  beforeEach(() => {
    mock.timers.reset();
    mock.timers.enable({ apis: ["setTimeout"] });
  });

  test("only what the server does not have is sent, once the drawing rests", async () => {
    const { saver, sent, said } = board();
    saver.heard([el("a", 3), el("b", 1)]);
    saver.note([el("a", 3), el("b", 1)]);
    mock.timers.tick(SAVE_MS * 2);
    await settle();
    assert.equal(sent.length, 0, "opening a canvas saves nothing");
    saver.note([el("a", 3), el("b", 2)]);
    mock.timers.tick(SAVE_MS - 100);
    saver.note([el("a", 3), el("b", 5)]);
    mock.timers.tick(SAVE_MS - 100);
    assert.equal(sent.length, 0, "still drawing");
    mock.timers.tick(100);
    await settle();
    assert.deepEqual(sent, [{ elements: [el("b", 5)], leaving: false }]);
    assert.deepEqual(said, ["saving", "saved"]);
  });

  test("an older copy than the server's is not sent back at it", async () => {
    const { saver, sent } = board();
    saver.heard([el("a", 7)]);
    saver.note([el("a", 4)]);
    mock.timers.tick(SAVE_MS * 2);
    await settle();
    assert.equal(sent.length, 0);
  });

  test("a save that fails is tried again, further apart, until it goes", async () => {
    const { saver, sent, said, server } = board();
    server.fails = {};
    saver.note([el("a")]);
    mock.timers.tick(SAVE_MS);
    await settle();
    assert.deepEqual(said, ["saving", "waiting"]);
    mock.timers.tick(RETRY_MS[0] - 1);
    await settle();
    assert.equal(sent.length, 1);
    // drawing on meanwhile asks no more often, and goes with the next try
    saver.note([el("a", 2), el("b")]);
    mock.timers.tick(1);
    await settle();
    assert.deepEqual(sent[1].elements, [el("a", 2), el("b")]);
    server.fails = null;
    mock.timers.tick(RETRY_MS[1]);
    await settle();
    assert.equal(sent.length, 3);
    assert.equal(saver.state, "saved");
  });

  test("a server that is only restarting is not a refusal, and a missing canvas is", async () => {
    for (const [fails, state] of [
      [{ status: 503 }, "waiting"],
      [{ status: 401 }, "waiting"],
      [{ status: 429 }, "waiting"],
      [{ status: 404 }, "refused"],
      [{ status: 413 }, "refused"],
    ] as const) {
      const { saver, sent, server } = board();
      server.fails = fails;
      saver.note([el("a")]);
      mock.timers.tick(SAVE_MS);
      await settle();
      assert.equal(saver.state, state, JSON.stringify(fails));
      if (state === "refused") {
        mock.timers.tick(120_000);
        await settle();
        assert.equal(sent.length, 1, "asking again would change nothing");
      }
    }
  });

  test("asked to, it tries at once, after a refusal too", async () => {
    const { saver, sent, server } = board();
    server.fails = { status: 404 };
    saver.note([el("a")]);
    mock.timers.tick(SAVE_MS);
    await settle();
    server.fails = null;
    saver.retry();
    await settle();
    assert.equal(sent.length, 2);
    assert.equal(saver.state, "saved");
  });

  test("closing the canvas sends what is waiting, and goes on trying if it must", async () => {
    const { saver, sent, said, server } = board();
    saver.note([el("a")]);
    server.fails = {};
    saver.close();
    await settle();
    assert.equal(sent.length, 1);
    const before = said.length;
    server.fails = null;
    mock.timers.tick(RETRY_MS[0]);
    await settle();
    assert.equal(sent.length, 2);
    assert.equal(said.length, before, "nobody is watching a closed canvas");
  });

  test("the paper's colour is saved like anything drawn", async () => {
    const { saver, sent } = board();
    saver.heard([el("a")], "#ffffff");
    saver.note([el("a")], "#ffffff");
    saver.note([el("a")], "#fdf6e3");
    mock.timers.tick(SAVE_MS);
    await settle();
    assert.deepEqual(sent, [{ elements: [], appState: { viewBackgroundColor: "#fdf6e3" }, leaving: false }]);
  });
});

describe("where a canvas is looked at from", () => {
  const size = { width: 1000, height: 600 };
  const insets = { top: 80, right: 20, bottom: 100, left: 20 };

  test("everything is in view, under nothing, and never nearer than its own size", () => {
    const things = [
      { x: -4000, y: 0, width: 200, height: 100 },
      { x: 4000, y: 900, width: 200, height: 100 },
      { x: 99_999, y: 0, width: 10, height: 10, isDeleted: true },
    ];
    const box = boundsOf(things)!;
    assert.deepEqual(box, { x: -4000, y: 0, width: 8200, height: 1000 });
    const view = fit(box, size, insets);
    const left = (box.x + view.scrollX) * view.zoom;
    const right = (box.x + box.width + view.scrollX) * view.zoom;
    const top = (box.y + view.scrollY) * view.zoom;
    const bottom = (box.y + box.height + view.scrollY) * view.zoom;
    assert.ok(left >= insets.left - 0.01 && right <= size.width - insets.right + 0.01);
    assert.ok(top >= insets.top - 0.01 && bottom <= size.height - insets.bottom + 0.01);
    assert.equal(fit({ x: 0, y: 0, width: 40, height: 40 }, size, insets).zoom, 1);
    assert.equal(boundsOf([]), null);
    assert.equal(fit(null, size, insets).zoom, 1);
  });

  test("a place comes back in the middle of a window of another size", () => {
    const spot = spotOf({ scrollX: -300, scrollY: 40, zoom: 2 }, size);
    const other = { width: 400, height: 900 };
    const back = spotOf(scrollTo(spot, other), other);
    assert.ok(Math.abs(back.x - spot.x) < 1e-9 && Math.abs(back.y - spot.y) < 1e-9 && back.zoom === 2);
  });

  test("a view with nothing in it is known for one", () => {
    const things = [{ x: 0, y: 0, width: 100, height: 100 }];
    assert.equal(shows({ scrollX: 0, scrollY: 0, zoom: 1 }, size, things), true);
    assert.equal(shows({ scrollX: -5000, scrollY: 0, zoom: 1 }, size, things), false);
  });

  test("the page and the side panel each remember their own, and rubbish is not a place", () => {
    const store = new Map<string, string>();
    (globalThis as { localStorage?: unknown }).localStorage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) };
    try {
      keepSpot("cv-aaaaaaaa", "page", { x: 1, y: 2, zoom: 1 });
      keepSpot("cv-aaaaaaaa", "panel", { x: 9, y: 9, zoom: 0.5 });
      assert.deepEqual(lastSpot("cv-aaaaaaaa", "page"), { x: 1, y: 2, zoom: 1 });
      assert.deepEqual(lastSpot("cv-aaaaaaaa", "panel"), { x: 9, y: 9, zoom: 0.5 });
      for (let i = 0; i < 60; i++) keepSpot(`cv-${i}`, "page", { x: i, y: 0, zoom: 1 });
      assert.equal(lastSpot("cv-aaaaaaaa", "page"), null, "only the ones looked at last are kept");
      store.set("bloks-canvas-places", '[["cv-b/page",{"x":"no","y":0,"zoom":1}],["cv-c/page",{"x":0,"y":0,"zoom":0}],7]');
      assert.equal(lastSpot("cv-b", "page"), null);
      assert.equal(lastSpot("cv-c", "page"), null);
    } finally {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });

  test("words that wrapped again go back to the middle of their shape, an arrow's stay on the arrow", () => {
    const words = (id: string, containerId: string) => ({ id, type: "text", x: 40, y: 90, width: 80, height: 50, containerId, textAlign: "center", verticalAlign: "middle" });
    const [, inShape, , onArrow, loose] = centred([
      { id: "d", type: "diamond", x: 0, y: 0, width: 200, height: 160 },
      words("t", "d"),
      { id: "a", type: "arrow", x: 0, y: 0, width: 300, height: 0 },
      words("l", "a"),
      { ...words("free", ""), containerId: null },
    ]);
    assert.deepEqual([inShape.x, inShape.y], [60, 55]);
    assert.deepEqual([onArrow.x, onArrow.y], [40, 90]);
    assert.deepEqual([loose.x, loose.y], [40, 90]);
  });
});

test("an agent's cursor comes out in the agent's own hue, whoever the agent is", () => {
  for (const id of ["70f4ebbf-3315-40cc-a00b-3d5d01361281", "a", "845a4c83-fe9b-4ab3-883a-8586326b4f3b"]) {
    for (const [name, colour] of Object.entries(BLOK_COLORS)) {
      const wanted = hueOfHex(colour)!;
      const off = Math.abs(drawnHue(cursorId(id, colour)) - wanted);
      assert.ok(Math.min(off, 360 - off) <= 5, `${name} for ${id} is ${off} off`);
    }
  }
  assert.equal(cursorId("a", undefined), "a");
  assert.equal(cursorId("a", "#808080"), "a", "a grey has no hue to match");
});
