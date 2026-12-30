// The Timeline's clock, and when the Timeline reads the turn again.
//
// The clock ran on every frame for as long as a turn did, seen or not,
// and the turn was read every second whether or not anything had happened
// in it (GitHub 618). Both should cost next to nothing at rest.
import { afterEach, beforeEach, describe, mock, test } from "node:test";
import assert from "node:assert/strict";

import { createClock, paceFor, TICK_MS } from "../src/components/trace/clock.ts";
import { followSteps, noteTurnEvent, READ_ANYWAY_MS, READ_APART_MS } from "../src/lib/turnSteps.ts";

/** A page of its own for each test: a clock left listening on a shared
 * one would tick in the next. */
const newPage = () => Object.assign(new EventTarget(), { visibilityState: "visible" });
let page = newPage();
let frames = 0;
/** One frame, and the step time passes in below. */
const FRAME = 10;
const show = (state: "visible" | "hidden") => {
  page.visibilityState = state;
  page.dispatchEvent(new Event("visibilitychange"));
};
/** A reading is a promise, so time passes in small steps with a breath
 * between them. */
const pass = async (ms: number) => {
  for (let left = ms; left > 0; left -= FRAME) {
    mock.timers.tick(Math.min(FRAME, left));
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }
};

beforeEach(() => {
  mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  mock.method(performance, "now", () => Date.now());
  frames = 0;
  page = newPage();
  Object.assign(globalThis, {
    document: page,
    requestAnimationFrame: (run: (at: number) => void) =>
      setTimeout(() => {
        frames++;
        run(Date.now());
      }, FRAME),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  });
});
afterEach(() => {
  mock.timers.reset();
  mock.restoreAll();
  for (const name of ["document", "requestAnimationFrame", "cancelAnimationFrame"]) delete (globalThis as Record<string, unknown>)[name];
});

describe("the clock", () => {
  test("ticks a few times a second while something runs, not on every frame", async () => {
    const clock = createClock();
    const heard: number[] = [];
    clock.set(5_000, true);
    clock.subscribe((now) => void heard.push(now));
    await pass(10_000);
    assert.ok(heard.length >= 30 && heard.length <= 45, `${heard.length} ticks in ten seconds`);
    assert.equal(frames, heard.length, "a frame was asked for and not used");
    // and it kept the time between them
    assert.ok(Math.abs(clock.read() - 15_000) < 1);
    assert.ok(heard.every((at, i) => i === 0 || at > heard[i - 1]));
  });

  test("stops once nothing runs, and says the last time once", async () => {
    const clock = createClock();
    clock.set(5_000, true);
    const heard: number[] = [];
    clock.subscribe((now) => void heard.push(now));
    await pass(1_000);
    clock.set(6_000, false);
    await pass(100);
    assert.equal(heard.at(-1), 6_000);
    const then = frames;
    await pass(60_000);
    assert.equal(frames, then, "a finished turn kept the clock going");
  });

  test("stops while the window is hidden, and catches up when it is seen", async () => {
    const clock = createClock();
    clock.set(0, true);
    const heard: number[] = [];
    clock.subscribe((now) => void heard.push(now));
    await pass(1_000);
    show("hidden");
    const then = frames;
    clock.set(1_000, true); // a reading that lands meanwhile wakes nothing
    await pass(30_000);
    assert.equal(frames, then, "it ticked where nobody could see it");
    show("visible");
    await pass(20);
    assert.equal(frames, then + 1);
    assert.ok(heard.at(-1)! >= 31_000, "it picked up where it had stopped");
  });

  test("stops when the last listener leaves, and lets go of the page", async () => {
    const clock = createClock();
    clock.set(0, true);
    const leave = clock.subscribe(() => {});
    const leaveToo = clock.subscribe(() => {});
    await pass(500);
    leave();
    leaveToo();
    const then = frames;
    await pass(5_000);
    show("hidden");
    show("visible");
    await pass(100);
    assert.equal(frames, then);
  });

  test("runs every frame only while a listener is easing", async () => {
    const clock = createClock();
    clock.set(0, true);
    let easing = 0;
    const steps: number[] = [];
    clock.subscribe((_, dt) => {
      if (easing <= 0) return false;
      steps.push(dt);
      return --easing > 0;
    });
    await pass(1_000);
    const slow = frames;
    easing = 12;
    clock.kick();
    await pass(15 * FRAME);
    assert.ok(frames - slow >= 12, "it did not ease on every frame");
    assert.ok(steps.every((dt, i) => i === 0 || dt === FRAME), `each step was a frame long: ${steps}`);
    const settled = frames;
    await pass(1_000);
    assert.ok(frames - settled <= 5, "it went on every frame after settling");
  });

  test("now is drawn when it has somewhere to go: often at first, a few times a second later", () => {
    const first = paceFor(320 / 8_000);
    const later = paceFor(320 / 120_000);
    assert.ok(first < later);
    assert.ok(first >= 60, "never near every frame");
    assert.equal(later, TICK_MS);
    assert.equal(paceFor(0), TICK_MS);
  });
});

describe("reading the turn again", () => {
  const follow = (threadId: string, going = () => true) => {
    const reads: number[] = [];
    const stop = followSteps(threadId, async () => {
      reads.push(Date.now() - 1_000_000);
      return going();
    });
    return { reads, stop };
  };
  const step = (threadId: string, type = "item.started") => noteTurnEvent({ type, threadId });
  const word = (threadId: string) => noteTurnEvent({ type: "content.delta", threadId, streamKind: "assistant_text" });

  test("a turn with nothing happening in it is read once in a long while", async () => {
    const { reads, stop } = follow("quiet");
    await pass(60_000);
    stop();
    // it was sixty
    assert.ok(reads.length <= 1 + 60_000 / READ_ANYWAY_MS, `${reads.length} readings in a minute`);
  });

  test("a step is read as it happens, its end and the next one's start together", async () => {
    const { reads, stop } = follow("a");
    await pass(5_000);
    step("a", "item.completed");
    step("a");
    await pass(500);
    assert.equal(reads.length, 2);
    assert.ok(reads[1] - 5_000 < 300, `read ${reads[1] - 5_000} ms after the step`);
    // another conversation's steps are not this one's
    step("b");
    await pass(3_000);
    assert.equal(reads.length, 2);
    stop();
  });

  test("steps that come fast are read once a second at most, and the last is never missed", async () => {
    const { reads, stop } = follow("fast");
    for (let i = 0; i < 100; i++) {
      step("fast");
      await pass(50);
    }
    const last = Date.now() - 1_000_000;
    await pass(READ_APART_MS + 200);
    stop();
    assert.ok(reads.length <= 7, `${reads.length} readings in five seconds`);
    assert.ok(reads.every((at, i) => i === 0 || at - reads[i - 1] >= READ_APART_MS - 20), `too close: ${reads}`);
    assert.ok(reads.at(-1)! >= last - 50, "the last step was not read");
  });

  test("a reply arriving word by word is one step, not a reading a word", async () => {
    const { reads, stop } = follow("w");
    await pass(2_000);
    for (let i = 0; i < 150; i++) {
      word("w");
      await pass(30);
    }
    assert.equal(reads.length, 2);
    // a tool between two pieces of it makes the second a step of its own
    step("w");
    await pass(1_500);
    word("w");
    await pass(1_500);
    stop();
    assert.equal(reads.length, 4);
  });

  test("a turn that has ended is not followed, and one that was stopped is not read again", async () => {
    const ended = follow("done", () => false);
    await pass(100);
    step("done");
    await pass(30_000);
    assert.equal(ended.reads.length, 1);
    ended.stop();

    const { reads, stop } = follow("left");
    await pass(2_000);
    step("left");
    stop();
    await pass(30_000);
    assert.equal(reads.length, 1);
  });

  test("a reading that fails is tried again", async () => {
    let tries = 0;
    const stop = followSteps("bad", async () => {
      if (++tries === 1) throw new Error("offline");
      return true;
    });
    await pass(READ_ANYWAY_MS + 100);
    stop();
    assert.equal(tries, 2);
  });
});
