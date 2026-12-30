// Devin can return a retryable empty response after tools have run.
// A second copy of the original request could repeat that work.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startHarness, type Harness } from "./helpers/server.ts";
import { idle, messagesOf, waitFor } from "./helpers/turns.ts";

/** A workspace whose Devin is a stand-in that plays the scenario the
 * message ends on, and keeps every prompt it is sent. `start` starts
 * Bloks on it, as often as a test restarts it. */
function devinHome(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "bloks-devin-empty-"));
  const cli = join(home, "devin.cjs");
  const log = join(home, "prompts");
  mkdirSync(join(home, ".bloks"));
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ instances: { devin: { driver: "devin", config: { cli } } } }));
  writeFileSync(cli, `#!${process.execPath}
const fs = require("node:fs");
const log = ${JSON.stringify(log)};
if (process.argv[2] === "auth") { console.log("Logged in"); process.exit(0); }
if (process.argv[2] === "--version") { console.log("1.0.0"); process.exit(0); }
const send = frame => console.log(JSON.stringify({ jsonrpc: "2.0", ...frame }));
let sessionId, attempt = 0, scenario;
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const { id, method, params } = JSON.parse(line);
  if (id === undefined || !method) return;
  const reply = result => send({ id, result });
  const update = update => send({ method: "session/update", params: { sessionId, update } });
  if (method === "initialize") return reply({ protocolVersion: 1, agentCapabilities: { loadSession: true } });
  if (method === "session/new" || method === "session/load") {
    sessionId = params.sessionId || "s-" + process.pid;
    return reply({ sessionId, modes: { currentModeId: "accept-edits", availableModes: [{ id: "accept-edits" }] },
      models: { currentModelId: "auto", availableModels: [{ modelId: "auto", name: "Auto" }] } });
  }
  if (method !== "session/prompt") return reply({});
  const text = params.prompt[0].text;
  // "asked-again" fails once and then never answers its ordinary retry
  const before = fs.existsSync(log) && fs.readFileSync(log, "utf8").includes("asked-again");
  fs.appendFileSync(log, JSON.stringify({ pid: process.pid, session: params.sessionId, text: text.slice(-200) }) + "\\n");
  if (!attempt++) {
    scenario = text.split(" ").at(-1);
    update({ sessionUpdate: "tool_call", toolCallId: "c", title: "check", kind: "execute", status: "completed" });
  }
  // nor does "held" answer the word to continue
  if ((scenario === "asked-again" && before) || (scenario === "held" && attempt > 1)) return;
  if (attempt === 1 || scenario === "twice") {
    return send({ id, error: { code: scenario === "code" || scenario === "asked-again" ? -32010 : -32021, message: "The model ended its turn without a response. Send a message to continue.",
      data: { "cognition.ai/errorKind": scenario === "kind" ? "unavailable" : "empty_response", "cognition.ai/retryable": scenario === "flag" ? "true" : true } } });
  }
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished." } });
  reply({ stopReason: "end_turn" });
});
`, { mode: 0o755 });
  let running: Harness | undefined;
  t.after(async () => {
    await running?.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  return {
    start: async () => (running = await startHarness({ HOME: home })),
    prompts: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []),
  };
}

async function devinAgent(h: Harness) {
  const { bot } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Devin test" }) });
  await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "devin", model: "auto" } }) });
  return bot as { id: string; threadId: string };
}

test("a retryable Devin empty response spends the one retry on a continuation in the live session", async (t) => {
  const { start, prompts } = devinHome(t);
  const h = await start();
  const bot = await devinAgent(h);
  const path = `/api/bots/${bot.id}/messages`;
  for (const [index, scenario] of ["once", "twice", "flag", "kind", "code"].entries()) {
    const text = "Check the report " + scenario;
    const sent = await h.fetch(path, { method: "POST", body: JSON.stringify({ text }) });
    assert.ok(sent.ok);
    // not only free: words sent while the last turn is still settling wait
    assert.ok(await idle(h, bot));
    const calls = prompts().slice(index * 2);
    assert.equal(calls.length, 2, scenario);
    const [first, second] = calls;
    assert.equal(first.session, second.session);
    if (scenario === "once" || scenario === "twice") {
      assert.equal(second.pid, first.pid, "the original process was discarded");
      assert.match(second.text, /^Continue/);
      assert.ok(!second.text.includes(text));
    } else {
      assert.notEqual(second.pid, first.pid);
      assert.ok(second.text.endsWith(text), "an unrelated error lost its normal retry");
    }
    const { messages } = await h.json(path);
    assert.equal(messages.filter((m: any) => m.role === "user" && m.text === text).length, 1);
    if (scenario === "once") {
      assert.equal(messages.at(-1).text, "Finished.");
      assert.ok(!messages.some((m: any) => m.kind === "notice" && /failed/.test(m.text)));
    } else {
      assert.ok(messages.at(-1).kind === "notice" && /without a response/.test(messages.at(-1).text));
    }
  }
});

// The retry is one for the message, however many times Bloks is started
// while it is being answered.
for (const [scenario, what] of [["held", "a continuation"], ["asked-again", "an ordinary retry"]] as const) {
  test(`${what} cut off by a restart is not followed by another retry`, async (t) => {
    const { start, prompts } = devinHome(t);
    const first = await start();
    const bot = await devinAgent(first);
    await first.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Check the report " + scenario }) });
    assert.ok(await waitFor(() => prompts().length === 2), "the retry never went");
    await first.crash();

    const second = await start();
    assert.ok(await waitFor(() => prompts().length === 3), "the cut-off turn was never picked up");
    assert.match(prompts()[2].text, /no reason to send, buy or redo anything/);
    const stopped = await waitFor(async () =>
      (await messagesOf(second, bot)).find((m) => m.kind === "notice" && /has stopped here/.test(m.text ?? "")));
    assert.ok(stopped, "the pickup was asked again");
    assert.match(stopped.text, /Asking again did not help/);
    assert.ok(await idle(second, bot));
    assert.equal(prompts().length, 3);
  });
}
