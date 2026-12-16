// Room for teams that check their own work (GitHub 596). A workspace that
// set the most consecutive turns and the most across tasks still stopped
// at the consecutive limit: the ceilings were low, a tab an agent opened
// could not start a task of its own, and what an agent set going counted
// the whole chain. The person's budget across tasks now reaches all of
// them, and stays the bound no task name can get past.
import assert from "node:assert/strict";
import { test } from "node:test";

import { MAX_AGENT_CHAIN_LIMIT, MAX_TASK_BUDGET, validTaskBudget, validTurnLimit } from "../server/agent-chain.ts";
import { MAX_TASK_BUDGET as DESK_TASK_BUDGET, MAX_TURN_LIMIT as DESK_TURN_LIMIT } from "../src/lib/turn-limit.ts";
import { controlledChain } from "./helpers/agent-chain.ts";

test("the person may allow up to 100 turns in a row and 300 across tasks, and the desktop agrees", () => {
  assert.equal(MAX_AGENT_CHAIN_LIMIT, 100);
  assert.equal(MAX_TASK_BUDGET, 300);
  assert.equal(DESK_TURN_LIMIT, MAX_AGENT_CHAIN_LIMIT);
  assert.equal(DESK_TASK_BUDGET, MAX_TASK_BUDGET);
  assert.ok(validTurnLimit(100) && !validTurnLimit(101));
  assert.ok(validTaskBudget(300) && !validTaskBudget(301));
});

test("a tab an agent opens for a separate task counts that task's run, within the person's budget", async (t) => {
  const f = await controlledChain(t, { agents: { turnLimit: 2, taskBudget: 10 } });
  const a = await f.hire("Alpha"), b = await f.hire("Bravo");
  // two handoffs on no named task: the chain stands at the limit
  const first = await f.begin(a);
  let before = f.turns().length;
  assert.ok((await f.agent(first, `/api/bots/${b.id}/messages`, { text: "Look at the build" })).ok);
  const second = await f.turnAfter(before);
  await f.finish(first, a);
  before = f.turns().length;
  assert.ok((await f.agent(second, `/api/bots/${a.id}/messages`, { text: "The build is red" })).ok);
  const third = await f.turnAfter(before);
  await f.finish(second, b);

  // a plain tab is one more turn of the same chain, held at the limit
  const plain = await f.agent(third, "/api/agent/conversations", { to: b.id, text: "Fix the build" });
  assert.equal(plain.status, 429);
  assert.match((await plain.json()).error, /limit of 2 consecutive turns/);

  // the same tab for a named task starts that task's own count
  before = f.turns().length;
  const tasked = await f.agent(third, "/api/agent/conversations", { to: b.id, text: "Fix the build", task: "Fix the build" });
  assert.ok(tasked.ok, `refused: ${tasked.status}`);
  const heard = await f.turnAfter(before);
  assert.match(heard.text, /Fix the build/);

  // and a titled tab is a task named by its title
  before = f.turns().length;
  const titled = await f.agent(third, "/api/agent/conversations", { to: b.id, text: "Run the tests", title: "Test pass" });
  assert.ok(titled.ok, `refused: ${titled.status}`);
  await f.turnAfter(before);

  // a task name past its length is refused before anything is opened
  const long = await f.agent(third, "/api/agent/conversations", { to: b.id, text: "x", task: "y".repeat(61) });
  assert.equal(long.status, 400);
});
