// Devin can return a retryable empty response after tools have run.
// A second copy of the original request could repeat that work.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startHarness } from "./helpers/server.ts";
import { waitFor } from "./helpers/turns.ts";

test("a retryable Devin empty response spends the one retry on a continuation in the live session", async (t) => {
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
  fs.appendFileSync(log, JSON.stringify({ pid: process.pid, session: params.sessionId, text: text.slice(-200) }) + "\\n");
  if (!attempt++) {
    scenario = text.split(" ").at(-1);
    update({ sessionUpdate: "tool_call", toolCallId: "c", title: "check", kind: "execute", status: "completed" });
  }
  if (attempt === 1 || scenario === "twice") {
    return send({ id, error: { code: scenario === "code" ? -32010 : -32021, message: "The model ended its turn without a response. Send a message to continue.",
      data: { "cognition.ai/errorKind": scenario === "kind" ? "unavailable" : "empty_response", "cognition.ai/retryable": scenario === "flag" ? "true" : true } } });
  }
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Finished." } });
  reply({ stopReason: "end_turn" });
});
`, { mode: 0o755 });
  const h = await startHarness({ HOME: home });
  t.after(async () => {
    await h.stop();
    rmSync(home, { recursive: true, force: true });
  });
  const { bot } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Devin test" }) });
  await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "devin", model: "auto" } }) });
  const path = `/api/bots/${bot.id}/messages`;
  const prompts = () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  for (const [index, scenario] of ["once", "twice", "flag", "kind", "code"].entries()) {
    const text = "Check the report " + scenario;
    const sent = await h.fetch(path, { method: "POST", body: JSON.stringify({ text }) });
    assert.ok(sent.ok);
    assert.ok(await waitFor(async () => !(await h.json("/api/bots?messages=0")).bots.find((b: any) => b.id === bot.id).busy));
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
