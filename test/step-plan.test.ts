// The side dock's Plan panel (GitHub 522): which list of steps is the plan
// a conversation is on, whether it is being worked through now, and what
// is not a plan at all.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { parseComponent } from "../server/components.ts";
import { DOCK_PANELS, parseDock, showPanel, chatKey, placeIn } from "../src/lib/dock.ts";
import { rowsOfAgent } from "../src/lib/roomDock.ts";
import { planCount, planIn } from "../src/lib/stepPlan.ts";
import type { Message } from "../src/state/reducer.ts";

let at = 1_000;
const said = (over: Partial<Message>): Message => ({ id: `m${++at}`, role: "bot", kind: "text", at, ...over }) as Message;
/** A list of steps as the server keeps it, checked by the same rules. */
const steps = (states: string[], over: Partial<Message> = {}): Message => {
  const parsed = parseComponent("steps", { title: "Ship it", steps: states.map((state, i) => ({ label: `Step ${i + 1}`, state })) });
  assert.ok(parsed.ok);
  return said({ kind: "component", component: parsed.component as unknown as Record<string, unknown>, ...over });
};
const you = (text = "go on") => said({ role: "user", text });

describe("the plan a conversation is on", () => {
  test("is the newest list of steps in it, with where each stands", () => {
    const newest = steps(["done", "doing", "todo", "failed"]);
    const plan = planIn([you(), steps(["doing", "todo"]), newest, said({ text: "On it." })], true);
    assert.equal(plan?.messageId, newest.id);
    assert.equal(plan?.title, "Ship it");
    assert.deepEqual(plan?.steps.map((s) => s.state), ["done", "doing", "todo", "failed"]);
    assert.equal(planCount(plan), "1/4");
  });

  test("is live while the turn that showed it goes on", () => {
    const messages = [you(), steps(["doing", "todo"]), said({ kind: "activity", tool: { name: "Bash" } })];
    assert.equal(planIn(messages, true)?.live, true);
    assert.equal(planIn(messages, false)?.live, false, "nothing is running");
  });

  test("stays as the last one after that turn, and is not live in the next", () => {
    const messages = [you(), steps(["doing", "todo"]), you("something else")];
    assert.equal(planIn(messages, true)?.live, false);
    assert.equal(planIn(messages, true)?.steps.length, 2);
  });

  test("is nothing where no steps were shown, or the card was taken back", () => {
    assert.equal(planIn([], true), null);
    assert.equal(planIn([you(), said({ text: "1. read it 2. fix it" })], true), null);
    assert.equal(planIn([steps(["todo"], { deleted: true })], true), null);
    assert.equal(planIn([said({ kind: "component", component: { kind: "chart", bars: [] } })], true), null);
    assert.equal(planCount(null), undefined);
  });

  test("a stored list this version cannot read is left out, not drawn broken", () => {
    const older = steps(["done"]);
    const bad = [{ kind: "steps" }, { kind: "steps", steps: "no" }, { kind: "steps", steps: [null, { state: "done" }, { label: "  " }] }];
    for (const component of bad) assert.equal(planIn([older, said({ kind: "component", component })], false)?.messageId, older.id);
    const odd = said({ kind: "component", component: { kind: "steps", title: 4, steps: [{ label: "A", state: "vibing", detail: 3 }] } });
    assert.deepEqual(planIn([odd], false)?.steps, [{ label: "A", state: "todo" }]);
    assert.equal(planIn([odd], false)?.title, undefined);
  });

  test("in a room, an agent's plan is its own and not another's", () => {
    const messages = [you(), steps(["done", "doing"], { from: "ada" }), steps(["todo"], { from: "ben" })];
    assert.equal(planIn(rowsOfAgent(messages, "ada"), true)?.steps.length, 2);
    assert.equal(planIn(rowsOfAgent(messages, "ben"), true)?.steps.length, 1);
    assert.equal(planIn(rowsOfAgent(messages, "cy"), true), null);
  });
});

test("the plan is a panel of the dock, remembered like the rest", () => {
  assert.ok(DOCK_PANELS.includes("plan"));
  const key = chatKey("bot", "lane");
  const shown = showPanel(parseDock(null, null), key, "plan", 5);
  assert.equal(placeIn(parseDock(JSON.stringify(shown.places), null), key).panel, "plan");
});
