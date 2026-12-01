// A routine's turn that fails before it answers has nothing to summarise
// (#566). Its conversation may hold an earlier reply, to the person or to
// another run, and that reply is not what this run said. One that answers
// is still summarised by its answer. The real server and a stand-in for
// Claude Code that is signed out for the routine's prompt.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { startHarness } from "./helpers/server.ts";
import { waitFor } from "./helpers/turns.ts";

const fakeClaude = () => `#!${process.execPath}
const [first] = process.argv.slice(2);
if (first === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (first === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
let input = "";
process.stdin.resume();
((go) => { let line = ""; const take = (c) => { line += c; while (line.includes(String.fromCharCode(10))) { const at = line.indexOf(String.fromCharCode(10)); const next = line.slice(0, at); line = line.slice(at + 1); if (!next.trim() || JSON.parse(next).type !== "user") continue; input = next; process.stdin.off("data", take); go(); return; } }; process.stdin.on("data", take); })(() => {
  if (input.includes("Sweep the inbox")) {
    // what the real CLI prints when its sign-in has lapsed
    console.log(JSON.stringify({ type: "assistant", error: "authentication_failed", message: { content: [{ type: "text", text: "Not logged in · Please run /login" }] } }));
    console.log(JSON.stringify({ type: "result", subtype: "success", is_error: true, result: "Not logged in · Please run /login" }));
    return;
  }
  const said = input.includes("Water the plants") ? "Watered the plants on the balcony." : "The earlier answer about the garden.";
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: said }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: said }));
});
`;

test("a routine turn that fails before answering takes no earlier reply as its summary", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-routine-summary-"));
  const cli = join(home, "claude.mjs");
  writeFileSync(cli, fakeClaude(), { mode: 0o755 });
  mkdirSync(join(home, ".bloks"), { recursive: true });
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli } } } }));
  const h = await startHarness({ HOME: home });
  t.after(async () => {
    await h.stop();
    rmSync(home, { recursive: true, force: true });
  });

  const { bot } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Rex" }) });
  await h.json(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, approvals: "full" }) });
  const settled = (count: number) => waitFor(async () => {
    const found = (await h.json("/api/bots")).bots.find((b: any) => b.id === bot.id);
    const replies = found.messages.filter((m: any) => m.role === "bot" && m.kind === "text");
    return !found.busy && replies.length >= count ? found : null;
  });

  // the conversation already holds an answer, from a turn the person asked for
  assert.ok((await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "How is the garden?" }) })).ok);
  assert.ok(await settled(1), "the earlier turn never answered");

  const routineRuns = async (id: string) => {
    const found = (await h.json("/api/routines")).routines.find((r: any) => r.id === id);
    return (found?.runs ?? []).filter((r: any) => r.state !== "running");
  };

  const { routine: failing } = await h.json("/api/routines", {
    method: "POST",
    body: JSON.stringify({ targetId: bot.id, targetKind: "agent", name: "Morning sweep", prompt: "Sweep the inbox", time: "06:00" }),
  });
  assert.equal((await h.fetch(`/api/routines/${failing.id}/run`, { method: "POST" })).status, 202);
  const failed = (await waitFor(async () => (await routineRuns(failing.id))[0] ?? null, 20_000)) as any;
  assert.ok(failed, "the failing run never ended");
  assert.equal(failed.state, "failed");
  assert.ok(failed.error, "it says why it failed");
  assert.notEqual(failed.summary, "The earlier answer about the garden.", "the earlier reply is not this run's summary");
  assert.equal(failed.summary, undefined, "a run that said nothing has no summary");

  // and one that answers is still summarised by what it said
  const { routine: answering } = await h.json("/api/routines", {
    method: "POST",
    body: JSON.stringify({ targetId: bot.id, targetKind: "agent", name: "Plants", prompt: "Water the plants", time: "07:00" }),
  });
  await waitFor(async () => {
    const found = (await h.json("/api/bots")).bots.find((b: any) => b.id === bot.id);
    return found.busy ? null : true;
  });
  assert.equal((await h.fetch(`/api/routines/${answering.id}/run`, { method: "POST" })).status, 202);
  const ran = (await waitFor(async () => (await routineRuns(answering.id))[0] ?? null, 20_000)) as any;
  assert.ok(ran, "the answering run never ended");
  assert.equal(ran.state, "ok");
  assert.equal(ran.summary, "Watered the plants on the balcony.");
});
