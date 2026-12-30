// An ACP compaction before a turn that runs past the limit.
//
// The words then go to a new session, but the /compact goes on in the
// old one on the same process. What it said when it finished was taken
// for the reply, since nothing checked which session an update was
// about, and its usage replaced the new session's reading.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { PassThrough, Writable } from "node:stream";
import { setImmediate } from "node:timers/promises";
import { test, type TestContext } from "node:test";

import type { RuntimeEvent } from "../server/contracts.ts";
import { ACP_SPECS, acpDriver } from "../server/drivers/acp.ts";

const update = (sessionId: string, u: Record<string, unknown>) => ({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId, update: u },
});
const said = (sessionId: string, text: string) =>
  update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });

/** A CLI whose prompts wait for the test to answer them. */
async function setup(t: TestContext, kind = "pi") {
  const spec = ACP_SPECS.find((s) => s.kind === kind)!;
  const mode = spec.permissionModes?.default;
  const modes = mode ? { modes: { currentModeId: mode, availableModes: [{ id: mode }] } } : {};
  const frames: any[] = [];
  let stdout = new PassThrough();
  let child = new EventEmitter();
  t.mock.method(childProcess, "spawn", () => {
    const out = new PassThrough();
    stdout = out;
    const send = (msg: unknown) => out.write(JSON.stringify(msg) + "\n");
    child = new EventEmitter();
    return Object.assign(child, {
      stdout: out,
      stderr: new PassThrough(),
      pid: undefined,
      kill() {},
      stdin: new Writable({
        write(chunk, _encoding, done) {
          const frame = JSON.parse(String(chunk));
          frames.push(frame);
          if (frame.method && frame.id !== undefined && frame.method !== "session/prompt") {
            queueMicrotask(() => {
              if (frame.method === "initialize") return send({ jsonrpc: "2.0", id: frame.id, result: { protocolVersion: 1, agentCapabilities: {} } });
              if (frame.method === "session/new") return send({ jsonrpc: "2.0", id: frame.id, result: { sessionId: "new-session", ...modes } });
              if (frame.method === (spec.resumeMethod ?? "session/load")) {
                send(update(frame.params.sessionId, { sessionUpdate: "available_commands_update", availableCommands: [{ name: "compact" }] }));
                return send({ jsonrpc: "2.0", id: frame.id, result: modes });
              }
              send({ jsonrpc: "2.0", id: frame.id, result: {} });
            });
          }
          done();
        },
      }),
    });
  });
  t.mock.method(fs, "appendFileSync", () => {});
  syncBuiltinESMExports();
  const instance = await acpDriver(spec).create({
    instanceId: kind, displayName: spec.name, enabled: true, environment: {},
    config: { cli: "fake-acp", fullAuto: false },
  });
  await instance.catalogReady;
  const events: RuntimeEvent[] = [];
  instance.adapter.onEvent((event: RuntimeEvent) => events.push(event));
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(async () => {
    await instance.dispose();
    t.mock.timers.reset();
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  const send = (msg: unknown) => stdout.write(JSON.stringify(msg) + "\n");
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i++) await setImmediate();
  };
  const prompt = (session: string) => frames.find((f) => f.method === "session/prompt" && f.params?.sessionId === session);
  const exit = (code: number) => child.emit("close", code);
  return { instance, frames, events, send, until, prompt, exit };
}

test("a compaction that finishes after the limit is not the new session's reply", async (t) => {
  const h = await setup(t);
  await h.instance.adapter.sendTurn({
    threadId: "lane", text: "do the work", resumeCursor: "old-session", compactFirst: true, handoff: "HANDOFF do the work",
  });
  await h.until(() => Boolean(h.prompt("old-session")));
  assert.equal(h.prompt("old-session")?.params?.prompt?.[0]?.text, "/compact");

  // the limit passes with the compaction still running
  t.mock.timers.tick(10 * 60_000);
  await h.until(() => Boolean(h.prompt("new-session")));
  const asked = h.prompt("new-session");
  assert.ok(asked, "the words never went to a new session");
  assert.equal(asked.params.prompt[0].text, "HANDOFF do the work");
  // the old compaction is asked to stop
  const cancel = h.frames.find((f) => f.method === "session/cancel");
  assert.deepEqual(cancel?.params, { sessionId: "old-session" });

  // the old compaction finishes late, and says so, on the same process
  const switched = h.events.length;
  h.send(said("old-session", "Compacted. Summary of the old conversation."));
  h.send(update("old-session", { sessionUpdate: "usage_update", used: 210_000, size: 258_000 }));
  h.send({ jsonrpc: "2.0", id: h.prompt("old-session").id, result: { stopReason: "end_turn" } });
  // then the new session answers
  h.send(update("new-session", { sessionUpdate: "usage_update", used: 30_000, size: 258_000 }));
  h.send(said("new-session", "finished the real work"));
  h.send({ jsonrpc: "2.0", id: asked.id, result: { stopReason: "end_turn" } });
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));

  const ended = h.events.find((e) => e.type === "turn.completed") as any;
  assert.equal(ended?.ok, true);
  const deltas = h.events.filter((e) => e.type === "content.delta").map((e: any) => e.delta).join("");
  assert.equal(deltas, "finished the real work", "the old compaction's words streamed as the reply");
  const reply = h.events.find((e) => e.type === "item.completed" && (e as any).itemType === "assistant_text") as any;
  assert.equal(reply?.text, "finished the real work");
  const readings = h.events.slice(switched).filter((e) => e.type === "context.reading").map((e: any) => e.used);
  assert.deepEqual(readings, [30_000], "the old session's usage was read as the new one's");
});

test("an interrupted ACP turn settles as interrupted when the agent answers cancelled", async (t) => {
  const h = await setup(t);
  await h.instance.adapter.sendTurn({
    threadId: "lane-stop", text: "do the work",
  });
  await h.until(() => Boolean(h.prompt("new-session")));
  const asked = h.prompt("new-session");
  assert.ok(asked);

  const stopping = h.instance.adapter.interruptTurn("lane-stop");
  h.send({ jsonrpc: "2.0", id: asked.id, result: { stopReason: "cancelled" } });
  t.mock.timers.tick(3_000);
  await stopping;
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));

  const ended = h.events.find((e) => e.type === "turn.completed") as any;
  assert.equal(ended?.ok, false);
  assert.equal(ended?.stopReason, "interrupted");
  assert.equal(h.events.filter((e) => e.type === "runtime.error").length, 0);
});

const compaction = (status: string, sessionId = "old-session") => ({
  jsonrpc: "2.0", method: "_cognition.ai/compaction", params: { sessionId, status },
});

async function startDevinCompaction(t: TestContext, takeRetry?: () => boolean) {
  const h = await setup(t, "devin");
  await h.instance.adapter.sendTurn({
    threadId: "lane", text: "do the work", resumeCursor: "old-session", compactFirst: true, handoff: "HANDOFF do the work", takeRetry,
  });
  await h.until(() => Boolean(h.prompt("old-session")));
  const asked = h.prompt("old-session");
  assert.equal(asked?.params.prompt[0].text, "/compact");
  h.send({ jsonrpc: "2.0", id: asked.id, result: { stopReason: "end_turn" } });
  await setImmediate();
  return { ...h, prompts: () => h.frames.filter((f) => f.method === "session/prompt") };
}

test("Devin acknowledges /compact before starting it, and the next prompt would cancel it", async (t) => {
  const h = await startDevinCompaction(t);
  h.send(compaction("started"));
  h.send(compaction("completed", "other-session"));
  t.mock.timers.tick(5_000);
  await setImmediate();
  assert.deepEqual(h.prompts().map((p) => p.params.prompt[0].text), ["/compact"]);
  assert.ok(!h.events.some((e) => e.type === "context.compacted"));

  h.send(compaction("completed"));
  h.send(said("old-session", "Context compacted"));
  await h.until(() => h.prompts().length > 1);
  assert.deepEqual(h.prompts().map((p) => [p.params.sessionId, p.params.prompt[0].text]), [
    ["old-session", "/compact"], ["old-session", "do the work"],
  ]);
  assert.equal(h.events.filter((e) => e.type === "context.compacted").length, 1);
  h.send(said("old-session", "done"));
  h.send({ jsonrpc: "2.0", id: h.prompts()[1].id, result: { stopReason: "end_turn" } });
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));
  assert.ok(h.events.some((e) => e.type === "turn.completed" && e.ok));
  assert.deepEqual(h.events.filter((e) => e.type === "content.delta").map((e) => e.delta), ["done"]);
});

test("a retryable empty answer after Devin compacts continues once in the same session", async (t) => {
  let retries = 0;
  const h = await startDevinCompaction(t, () => ++retries === 1);
  assert.equal(h.instance.adapter.capabilities.inSessionRetry, true);
  h.send(compaction("started"));
  await setImmediate();
  assert.equal(h.prompts().length, 1);
  h.send(compaction("completed"));
  await h.until(() => h.prompts().length === 2);
  const prompt = h.prompts()[1];
  assert.equal(prompt.params.prompt[0].text, "do the work");
  h.send({
    jsonrpc: "2.0", id: prompt.id,
    error: { code: -32021, message: "Empty response",
      data: { "cognition.ai/errorKind": "empty_response", "cognition.ai/retryable": true } },
  });
  await h.until(() => h.prompts().length === 3);
  assert.equal(retries, 1);
  const continuation = h.prompts()[2];
  assert.equal(continuation.params.sessionId, "old-session");
  assert.match(continuation.params.prompt[0].text, /^Continue/);
  h.send(said("old-session", "done"));
  h.send({ jsonrpc: "2.0", id: continuation.id, result: { stopReason: "end_turn" } });
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));
  assert.ok(h.events.some((e) => e.type === "turn.completed" && e.ok));
  assert.equal(h.events.filter((e) => e.type === "context.compacted").length, 1);
  assert.ok(!h.events.some((e) => e.type === "runtime.error"));
});

for (const outcome of ["failed", "canceled", "cancelled", "silent", "timeout"]) {
  test(`Devin compaction (${outcome}) uses the handoff without reporting success`, async (t) => {
    const h = await startDevinCompaction(t);
    if (outcome !== "silent") h.send(compaction("started"));
    if (outcome !== "silent" && outcome !== "timeout") h.send(compaction(outcome));
    else t.mock.timers.tick(outcome === "silent" ? 3_000 : 10 * 60_000);
    await h.until(() => Boolean(h.prompt("new-session")));
    assert.deepEqual(h.prompts().map((p) => [p.params.sessionId, p.params.prompt[0].text]), [
      ["old-session", "/compact"], ["new-session", "HANDOFF do the work"],
    ]);
    // one that is still going, or may only be late to start, is asked to stop
    if (outcome === "timeout" || outcome === "silent") assert.ok(h.frames.some((f) => f.method === "session/cancel" && f.params.sessionId === "old-session"));
    h.send(said("old-session", "Compaction canceled."));
    h.send(said("new-session", "done"));
    h.send({ jsonrpc: "2.0", id: h.prompt("new-session").id, result: { stopReason: "end_turn" } });
    await h.until(() => h.events.some((e) => e.type === "turn.completed"));
    assert.ok(h.events.some((e) => e.type === "turn.completed" && e.ok));
    assert.ok(!h.events.some((e) => e.type === "context.compacted"));
    assert.deepEqual(h.events.filter((e) => e.type === "content.delta").map((e) => e.delta), ["done"]);
  });
}

test("stopping while Devin compacts sends neither the prompt nor a handoff", async (t) => {
  const h = await startDevinCompaction(t);
  h.send(compaction("started"));
  const stopping = h.instance.adapter.interruptTurn("lane");
  h.send(compaction("completed"));
  t.mock.timers.tick(3_000);
  await stopping;
  await setImmediate();
  assert.equal(h.prompts().length, 1);
  assert.ok(!h.events.some((e) => e.type === "context.compacted"));
  assert.ok(h.events.some((e) => e.type === "turn.completed" && e.stopReason === "interrupted"));
});

test("a stop while Devin compacts asks it to stop at once, and ends the turn as soon as Devin has", async (t) => {
  const h = await startDevinCompaction(t);
  h.send(compaction("started"));
  await setImmediate();
  const stopping = h.instance.adapter.interruptTurn("lane");
  assert.deepEqual(h.frames.filter((f) => f.method === "session/cancel").map((f) => f.params), [{ sessionId: "old-session" }]);
  h.send(compaction("failed"));
  h.send(said("old-session", "Compaction canceled."));
  // no clock moves: the two seconds before the kill are only the backstop
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));
  const ended = h.events.find((e) => e.type === "turn.completed") as { stopReason: string | null } | undefined;
  assert.equal(ended?.stopReason, "interrupted");
  assert.equal(h.prompts().length, 1);
  assert.equal(h.frames.filter((f) => f.method === "session/cancel").length, 1);
  h.exit(0);
  await stopping;
});

test("a Devin that exits while it compacts ends the turn with a reason, rather than waiting out the limit", async (t) => {
  const h = await startDevinCompaction(t);
  h.send(compaction("started"));
  await setImmediate();
  const sent = h.frames.length;
  h.exit(1);
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));
  assert.ok(h.events.some((e) => e.type === "turn.completed" && !e.ok && e.stopReason === "exit_before_result"));
  assert.equal(h.events.filter((e) => e.type === "runtime.error").length, 1);
  await setImmediate();
  assert.equal(h.frames.length, sent, "something was asked of a process that had gone");
});

test("Devin's own word that it compacted is not the reply, even when it comes after the words went", async (t) => {
  const h = await startDevinCompaction(t);
  h.send(compaction("started"));
  h.send(compaction("completed"));
  await h.until(() => h.prompts().length === 2);
  h.send(said("old-session", "Context compacted"));
  h.send(said("old-session", "The report is done."));
  h.send({ jsonrpc: "2.0", id: h.prompts()[1].id, result: { stopReason: "end_turn" } });
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));
  assert.deepEqual(h.events.filter((e) => e.type === "content.delta").map((e) => e.delta), ["The report is done."]);
});

test("words before the empty answer do not make a silent continuation an answer", async (t) => {
  const h = await setup(t, "devin");
  await h.instance.adapter.sendTurn({ threadId: "lane", text: "do the work", takeRetry: () => true });
  const prompts = () => h.frames.filter((f) => f.method === "session/prompt");
  await h.until(() => prompts().length === 1);
  h.send(said("new-session", "Let me check the report."));
  h.send(update("new-session", { sessionUpdate: "tool_call", toolCallId: "c", title: "read", kind: "read", status: "completed" }));
  h.send({
    jsonrpc: "2.0", id: prompts()[0].id,
    error: { code: -32021, message: "Empty response",
      data: { "cognition.ai/errorKind": "empty_response", "cognition.ai/retryable": true } },
  });
  await h.until(() => prompts().length === 2);
  h.send({ jsonrpc: "2.0", id: prompts()[1].id, result: { stopReason: "end_turn" } });
  for (let i = 0; i < 5; i++) await setImmediate();
  // the moment given to stderr to say why
  t.mock.timers.tick(1_000);
  await h.until(() => h.events.some((e) => e.type === "turn.completed"));
  assert.ok(h.events.some((e) => e.type === "turn.completed" && !e.ok && e.stopReason === "empty_turn"), "silence was taken for an answer");
  assert.equal(prompts().length, 2);
});

// The normal ACP path finishes compaction on the prompt response.
// No other driver should respond to Devin's private protocol.
for (const spec of ACP_SPECS) {
  if (spec.kind === "devin") continue;
  test(`${spec.name} keeps synchronous compaction and ignores Devin's retry signal`, async (t) => {
    const h = await setup(t, spec.kind);
    assert.equal(h.instance.adapter.capabilities.inSessionRetry, undefined);
    await h.instance.adapter.sendTurn({
      threadId: "lane", text: "do the work", resumeCursor: "old-session", compactFirst: true,
      takeRetry: () => assert.fail("unrelated engine claimed a retry"),
    });
    const prompts = () => h.frames.filter((f) => f.method === "session/prompt");
    await h.until(() => prompts().length === 1);
    assert.equal(prompts()[0]?.params.prompt[0].text, "/compact");
    h.send(compaction("started"));
    h.send({ jsonrpc: "2.0", id: prompts()[0].id, result: { stopReason: "end_turn" } });
    await h.until(() => prompts().length === 2);
    assert.equal(prompts()[1]?.params.prompt[0].text, "do the work");
    assert.equal(prompts()[1].params.sessionId, "old-session");
    assert.equal(h.events.filter((e) => e.type === "context.compacted").length, 1);
    h.send({
      jsonrpc: "2.0", id: prompts()[1].id,
      error: { code: -32021, message: "Empty response",
        data: { "cognition.ai/errorKind": "empty_response", "cognition.ai/retryable": true } },
    });
    await h.until(() => h.events.some((e) => e.type === "turn.completed"));
    assert.ok(h.events.some((e) => e.type === "turn.completed" && !e.ok));
    assert.equal(prompts().length, 2);
  });
}
