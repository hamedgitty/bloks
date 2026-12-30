// What the stylesheet may keep moving, and how.
//
// An animation with no end is paid for as long as it is on screen. One
// that moves a layer or fades it is cheap; one that moves a background or
// sits under a blur is painted again on every frame, and an idle window
// was drawing sixty of them a second for the divider beside the chat
// (GitHub 618).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

/** The text between a name's braces, braces inside it included. */
function block(start: number): string {
  const open = css.indexOf("{", start);
  let depth = 0;
  for (let i = open; i < css.length; i++) {
    if (css[i] === "{") depth++;
    else if (css[i] === "}" && --depth === 0) return css.slice(open + 1, i);
  }
  return "";
}
const keyframes = (name: string) => {
  const at = css.search(new RegExp(`@keyframes ${name}\\s*\\{`));
  return at < 0 ? null : block(at);
};
/** Every animation with no end, by name, with the line that sets it. */
const endless = [...css.matchAll(/(?:animation|--animate-[\w-]+):\s*([\w-]+)([^;]*\binfinite\b[^;]*);/g)].map((m) => ({ name: m[1], rest: m[2] }));

/** Painted, and let be: a call rings for seconds, and the introduction is
 * seen once. Neither is there while an agent works. */
const brief = (name: string) => name === "call-ring" || name.startsWith("intro-");

test("what moves without end only moves or fades a layer", () => {
  assert.ok(endless.length > 5, "the stylesheet's endless animations were not found");
  for (const { name } of endless.filter((a) => !brief(a.name))) {
    const frames = keyframes(name);
    // ping, pulse and spin are Tailwind's own: transform and opacity
    if (frames === null) {
      assert.ok(["ping", "pulse", "spin"].includes(name), `no keyframes for ${name}`);
      continue;
    }
    const moved = new Set([...frames.matchAll(/([\w-]+)\s*:/g)].map((m) => m[1]));
    for (const property of moved) assert.ok(["transform", "opacity"].includes(property), `${name} animates ${property}, painted again on every frame`);
  }
});

test("the marks that last as long as an agent works move in steps", () => {
  // between two steps there is nothing to draw
  for (const name of ["ping", "pulse", "spin", "trace-sweep", "trace-breathe", "trace-spin", "caret-blink"]) {
    const found = endless.filter((a) => a.name === name);
    assert.ok(found.length, `${name} is gone`);
    for (const { rest } of found) assert.match(rest, /steps\(\d+\)/, `${name} is drawn on every frame`);
  }
});

test("the divider is still until it is pointed at, and is not blurred live", () => {
  const drift = endless.filter((a) => a.name === "side-divider-drift");
  assert.equal(drift.length, 1);
  assert.match(drift[0].rest, /\bpaused\b/);
  for (const m of css.matchAll(/\.side-divider[^{]*\{/g)) assert.doesNotMatch(block(m.index), /(?:^|[\s;])filter:\s*blur/, "the glow is blurred again for each frame");
});
