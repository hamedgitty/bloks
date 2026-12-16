// A tab closes with the middle button, as a browser's does (GitHub 593),
// and only a tab that has an × at all does.
import assert from "node:assert/strict";
import { test } from "node:test";

import { middleClickCloses } from "../src/lib/middleClick.ts";

const event = (button: number) => {
  const seen = { prevented: false, stopped: false };
  return { seen, e: { button, preventDefault: () => (seen.prevented = true), stopPropagation: () => (seen.stopped = true) } as never };
};

test("the middle button closes the tab, on the click, and no other button does", () => {
  let closed = 0;
  const on = middleClickCloses(() => closed++);
  const down = event(1);
  on.onMouseDown!(down.e);
  assert.ok(down.seen.prevented, "the press would start scrolling by dragging");
  assert.equal(closed, 0, "it closes on the click, not the press");
  on.onAuxClick!(event(1).e);
  assert.equal(closed, 1);
  on.onAuxClick!(event(2).e);
  const left = event(0);
  on.onMouseDown!(left.e);
  assert.equal(closed, 1, "the right button closed it");
  assert.ok(!left.seen.prevented, "a left press was taken");
});

test("a tab with no × is left alone", () => {
  assert.deepEqual(middleClickCloses(undefined), {});
});
