import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ACP_SPECS, acpDriver } from "../server/drivers/acp.ts";
import type { RuntimeEvent } from "../server/contracts.ts";

test("Oh My Pi confirmations and listed choices reach the person before ACP answers them", async () => {
  const dir = mkdtempSync(join(tmpdir(), "bloks-omp-"));
  const cli = join(dir, "fixture.cjs");
  writeFileSync(cli, `
const send = (packet) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...packet }) + "\\n");
let prompt;
const form = (id, property) => send({ id, method: "elicitation/create", params: {
  sessionId: "session", mode: "form", message: "Choose an answer",
  requestedSchema: { type: "object", properties: { value: property }, required: ["value"] },
} });
const seen = [];
require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const request = JSON.parse(line);
  if (request.method === "initialize") {
    if (!request.params.clientCapabilities.elicitation?.form) process.exit(2);
    if (!process.argv.includes("always-ask")) process.exit(3);
    send({id: request.id, result: {protocolVersion: 1}});
  } else if (request.method === "session/new") {
    send({id: request.id, result: {sessionId: "session"}});
  } else if (request.method === "session/prompt") {
    prompt = request.id;
    form("confirmation", {type: "boolean"});
  } else if (request.id === "confirmation") {
    seen.push(request.result);
    form("choice", {type: "string", enum: ["Continue", "Revise"]});
  } else if (request.id === "choice") {
    seen.push(request.result);
    form("arbitrary", {type: "string"});
  } else if (request.id === "arbitrary") {
    seen.push(request.result);
    send({method:"session/update", params: {sessionId: "session", update: {
      sessionUpdate:"agent_message_chunk", content: {type:"text", text:JSON.stringify(seen)},
    }}});
    send({id:prompt,result:{stopReason:"end_turn"}});
  }
});
`);
  const spec = ACP_SPECS.find((entry) => entry.kind === "omp");
  assert.ok(spec);
  const engine = await acpDriver({ ...spec, command: process.execPath, args: [cli], probeModels: false, reprobeCatalog: false }).create({
    instanceId: "omp", displayName: "Oh My Pi", enabled: true, config: { cli: process.execPath, fullAuto: false }, environment: {},
  });
  const opened: string[] = [];
  let text = "";
  let problem: string | undefined;
  type Completion = Extract<RuntimeEvent, { type: "turn.completed" }>;
  let settle: (event: Completion) => void = () => {};
  const done = new Promise<Completion>((resolve) => { settle = resolve; });
  engine.adapter.onEvent((event) => {
    if (event.type === "request.opened" && event.requestId) {
      opened.push(event.requestType);
      const decision = event.requestType === "permission"
        ? { behavior: "deny" as const }
        : { behavior: "answer" as const, message: "Revise" };
      void engine.adapter.respondToRequest("thread", event.requestId, decision);
    }
    if (event.type === "runtime.error") problem = event.message;
    if (event.type === "content.delta" && event.streamKind === "assistant_text") text += event.delta;
    if (event.type === "turn.completed") settle(event);
  });
  try {
    await engine.adapter.sendTurn({ threadId: "thread", text: "hello", cwd: dir });
    assert.ok((await done).ok, problem);
    assert.deepEqual(opened, ["permission", "question"]);
    assert.deepEqual(JSON.parse(text), [
      { action: "decline" },
      { action: "accept", content: { value: "Revise" } },
      { action: "cancel" },
    ]);
  } finally {
    await engine.dispose();
    rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});
