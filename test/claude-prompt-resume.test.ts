// Claude Code snapshots the first system prompt unless resume opts out.
// Use a fake CLI with that behavior behind the real HTTP request path:
// changing an agent must change its next persona without losing history.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { startHarness } from "./helpers/server.ts";
import { waitFor } from "./helpers/turns.ts";

interface CliVersion {
  version: string;
  supportsFlag: boolean;
  probeFails?: boolean;
}

interface Call {
  argv: string[];
  sessionId: string;
  persona: string;
  suppliedPersona: string;
  mode: number;
  history: string[];
  prompt?: string;
  error?: string;
}

async function setup(t: TestContext, version: CliVersion, env: Record<string, string> = {}) {
  const home = mkdtempSync(join(tmpdir(), "bloks-claude-prompt-"));
  let stop: (() => Promise<void>) | undefined;
  t.after(async () => {
    await stop?.();
    rmSync(home, { recursive: true, force: true });
  });
  const cli = join(home, "fake-claude.mjs");
  const versionFile = join(home, "version.json");
  const callsFile = join(home, "calls.json");
  const sessionsFile = join(home, "sessions.json");
  // the next resume fails with these words, once, as an engine having a
  // moment does; after its session started, when `afterInit` says so
  const failFile = join(home, "fail-next-resume.json");
  const holdFile = join(home, "hold-resume");
  const setVersion = (next: CliVersion) => writeFileSync(versionFile, JSON.stringify(next));
  setVersion(version);
  writeFileSync(cli, `#!${process.execPath}
import { existsSync, readFileSync, statSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const version = JSON.parse(readFileSync(${JSON.stringify(versionFile)}, "utf8"));
if (args[0] === "--version") {
  console.log(version.version);
  process.exit(version.probeFails ? 1 : 0);
}
if (args[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const read = (file, otherwise) => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : otherwise;
const value = (flag) => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
let input = "";
process.stdin.on("data", (chunk) => (input += chunk));
((go) => { let line = ""; const take = (c) => { line += c; while (line.includes(String.fromCharCode(10))) { const at = line.indexOf(String.fromCharCode(10)); const next = line.slice(0, at); line = line.slice(at + 1); if (!next.trim() || JSON.parse(next).type !== "user") continue; if (typeof input !== "undefined") input = next; process.stdin.off("data", take); go(); return; } }; process.stdin.on("data", take); })(async () => {
  const sessions = read(${JSON.stringify(sessionsFile)}, {});
  const sessionId = value(args.includes("--resume") ? "--resume" : "--session-id");
  const personaFile = value("--append-system-prompt-file");
  const suppliedPersona = readFileSync(personaFile, "utf8");
  const previous = sessions[sessionId];
  const persona = !previous || value("--system-prompt-snapshot") === "off"
    ? suppliedPersona : previous.persona;
  const history = previous?.history ?? [];
  const calls = read(${JSON.stringify(callsFile)}, []);
  const call = { argv: args, sessionId, persona, suppliedPersona,
    mode: statSync(personaFile).mode & 0o777, history: [...history], prompt: JSON.parse(input.trim()).message.content };
  if (args.includes("--system-prompt-snapshot") && !version.supportsFlag) {
    call.error = "unknown option --system-prompt-snapshot";
    calls.push(call);
    writeFileSync(${JSON.stringify(callsFile)} + ".tmp", JSON.stringify(calls)); renameSync(${JSON.stringify(callsFile)} + ".tmp", ${JSON.stringify(callsFile)});
    console.error(call.error);
    process.exit(1);
  }
  if (args.includes("--resume") && existsSync(${JSON.stringify(failFile)})) {
    const fail = JSON.parse(readFileSync(${JSON.stringify(failFile)}, "utf8"));
    call.error = fail.words;
    unlinkSync(${JSON.stringify(failFile)});
    calls.push(call);
    writeFileSync(${JSON.stringify(callsFile)} + ".tmp", JSON.stringify(calls)); renameSync(${JSON.stringify(callsFile)} + ".tmp", ${JSON.stringify(callsFile)});
    if (fail.afterInit) console.log(JSON.stringify({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-5" }));
    const until = Date.now() + 15000;
    while (existsSync(${JSON.stringify(holdFile)}) && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 25));
    console.error(call.error);
    process.exit(1);
  }
  if (args.includes("--resume") && !previous) {
    call.error = "No conversation found with session ID: " + sessionId;
    calls.push(call);
    writeFileSync(${JSON.stringify(callsFile)} + ".tmp", JSON.stringify(calls)); renameSync(${JSON.stringify(callsFile)} + ".tmp", ${JSON.stringify(callsFile)});
    console.error(call.error);
    console.log(JSON.stringify({ type: "result", subtype: "error_during_execution", is_error: true, num_turns: 0, duration_api_ms: 0, session_id: sessionId, errors: [call.error] }));
    process.exit(1);
  }
  history.push(JSON.parse(input.trim()).message.content);
  sessions[sessionId] = { persona, history };
  writeFileSync(${JSON.stringify(sessionsFile)} + ".tmp", JSON.stringify(sessions)); renameSync(${JSON.stringify(sessionsFile)} + ".tmp", ${JSON.stringify(sessionsFile)});
  calls.push(call);
  writeFileSync(${JSON.stringify(callsFile)} + ".tmp", JSON.stringify(calls)); renameSync(${JSON.stringify(callsFile)} + ".tmp", ${JSON.stringify(callsFile)});
  const out = (frame) => console.log(JSON.stringify(frame));
  out({ type: "system", subtype: "init", session_id: sessionId, model: "claude-sonnet-5" });
  out({ type: "assistant", message: { content: [{ type: "text", text: "Answered " + calls.length }] } });
  out({ type: "result", subtype: "success", is_error: false, num_turns: 1,
    duration_api_ms: 1, session_id: sessionId, result: "Answered " + calls.length, user_message_uuid: JSON.parse(input.trim()).uuid });
  if (JSON.parse(input.trim()).uuid) out({ type: "command_lifecycle", command_uuid: JSON.parse(input.trim()).uuid, state: "completed" });
});
`, { mode: 0o755 });
  mkdirSync(join(home, ".bloks"), { recursive: true });
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({
    instances: { claude: { driver: "claudeAgent", config: { cli, permissionMode: "bypassPermissions" } } },
  }));
  let h = await startHarness({ HOME: home, ...env });
  const restart = async (seed: (dir: string) => void) => {
    await h.stop();
    seed(join(home, ".bloks"));
    h = await startHarness({ HOME: home, ...env });
  };
  stop = () => h.stop();
  const { bot } = await h.json("/api/bots", {
    method: "POST", body: JSON.stringify({ name: "Prompt reader", description: "OLD_ABOUT", skills: ["OLD_SKILL"] }),
  });
  const patch = async (body: Record<string, unknown>) => {
    const result = await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify(body) });
    assert.equal(result.status, 200);
  };
  await patch({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  const calls = (): Call[] => existsSync(callsFile) ? JSON.parse(readFileSync(callsFile, "utf8")) : [];
  const turn = async (text: string) => {
    const n = calls().length + 1;
    const accepted = await h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text }) });
    assert.equal(accepted.status, 202);
    for (let i = 0; i < 200; i++) {
      const seen = calls();
      const { bots } = await h.json("/api/bots?messages=0");
      if (seen.length >= n && !bots.find((b: any) => b.id === bot.id)?.busy) {
        assert.equal(seen.length, n, "a turn was run more than once");
        assert.equal(seen[n - 1].error, undefined, "the CLI rejected the flag");
        return seen[n - 1];
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`the fake CLI did not finish turn ${n}: ${h.logs().slice(-800)}`);
  };
  const forgetSessions = () => writeFileSync(sessionsFile, "{}");
  const failNextResume = (words: string, afterInit = false) => writeFileSync(failFile, JSON.stringify({ words, afterInit }));
  /** Until the CLI has been run `n` times in all and the agent is idle. */
  const settle = async (n: number) => {
    for (let i = 0; i < 200; i++) {
      const seen = calls();
      const { bots } = await h.json("/api/bots?messages=0");
      if (seen.length >= n && !bots.find((b: any) => b.id === bot.id)?.busy) {
        assert.equal(seen.length, n, "the CLI was run more times than this");
        return seen;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.fail(`the fake CLI was not run ${n} times: ${h.logs().slice(-800)}`);
  };
  return { get h() { return h; }, restart, bot, patch, turn, calls, setVersion, forgetSessions, failNextResume, settle, holdFile };
}

test("resuming memory during a shared room's plan lookup only affects later turns", async (t) => {
  let release: (() => void) | undefined;
  const relay = createServer((req, res) => {
    if (req.url !== "/space/agent/plan") return res.writeHead(404).end();
    release = () => res.end(JSON.stringify({ plan: "team" }));
  });
  await new Promise<void>((ready) => relay.listen(0, "127.0.0.1", ready));
  t.after(() => { relay.closeAllConnections(); relay.close(); });
  const address = relay.address();
  assert.ok(address && typeof address !== "string");
  const f = await setup(t, { version: "2.1.300 (Claude Code)", supportsFlag: true }, { BLOKS_LOOPBACK_ONLY: "1" });
  const { bot: other } = await f.h.json("/api/bots", { method: "POST", body: JSON.stringify({ name: "Scout" }) });
  const { blok } = await f.h.json("/api/bloks", {
    method: "POST", body: JSON.stringify({ name: "Garden", memberIds: [f.bot.id, other.id], leadId: f.bot.id }),
  });
  await f.h.json(`/api/bots/${f.bot.id}/memory`, { method: "PUT", body: JSON.stringify({ text: "lilacnotebook" }) });
  // Start with an already shared room, so the turn itself is the first
  // thing that needs the plan. The owner has allowed notes in this room.
  await f.restart((dir) => {
    const config = JSON.parse(readFileSync(join(dir, "config.json"), "utf8"));
    config.relay = { enabled: true, url: `http://127.0.0.1:${address.port}`, agentToken: "fixture-relay-agent" };
    config.memory = { enabled: false };
    writeFileSync(join(dir, "config.json"), JSON.stringify(config));
    const sharing = { since: 1, history: "all", tools: "conversation", memoryFor: [f.bot.id], ownerTools: { browser: true } };
    writeFileSync(join(dir, "bloks.json"), JSON.stringify([{ ...blok, leadOnly: true, sharing }]));
  });
  const ask = () => f.h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Any news?" }) });
  assert.equal((await f.h.json("/api/config")).memory.enabled, false);
  const first = ask();
  const answer = await waitFor(() => release);
  assert.ok(answer, "the room checked the plan");
  await f.h.json("/api/config", { method: "PUT", body: JSON.stringify({ memory: { enabled: true } }) });
  answer();
  assert.ok((await first).ok);
  const [before] = await f.settle(1);
  assert.doesNotMatch(before.persona + before.prompt, /lilacnotebook|You keep persistent memory/);
  assert.ok((await ask()).ok);
  const [, after] = await f.settle(2);
  assert.match(after.persona + after.prompt, /lilacnotebook/);
});

test("a resumed Claude turn uses current About and skills with the same session and history", async (t) => {
  const h = await setup(t, { version: "2.1.289 (Claude Code)", supportsFlag: true });
  const first = await h.turn("Remember this first input.");
  assert.ok(first.argv.includes("--session-id"));
  assert.ok(!first.argv.includes("--resume"));
  assert.ok(!first.argv.includes("--system-prompt-snapshot"), "fresh sessions keep their existing arguments");
  assert.match(first.persona, /OLD_ABOUT/);
  assert.match(first.persona, /OLD_SKILL/);
  await h.patch({ description: "NEW_ABOUT, use NEW_CLI_PATH", skills: ["NEW_SKILL"] });
  const second = await h.turn("What is current?");
  assert.equal(second.argv[second.argv.indexOf("--resume") + 1], first.sessionId);
  assert.ok(!second.argv.includes("--session-id"), "resume must not start a new session");
  assert.equal(second.sessionId, first.sessionId);
  assert.match(second.persona, /NEW_ABOUT/);
  assert.match(second.persona, /NEW_SKILL/);
  assert.match(second.persona, /NEW_CLI_PATH/);
  assert.doesNotMatch(second.persona, /OLD_ABOUT|OLD_SKILL/);
  assert.equal(second.argv[second.argv.indexOf("--system-prompt-snapshot") + 1], "off");
  assert.deepEqual(second.history, ["Remember this first input."]);
  assert.equal(second.mode, 0o600, "the persona stays in a private file");
  assert.ok(!second.argv.some((arg) => arg.includes("NEW_ABOUT")), "persona text must not leak into argv");
  const { bots } = await h.h.json("/api/bots");
  assert.equal(bots.find((b: any) => b.id === h.bot.id).id, h.bot.id);
  assert.equal(bots.find((b: any) => b.id === h.bot.id).threadId, h.bot.threadId);
});

for (const [version, supportsFlag] of [
  ["2.1.256 (Claude Code)", false],
  ["2.1.257 (Claude Code)", true],
  ["2.0.300 (Claude Code)", false],
  ["2.2.0 (Claude Code)", true],
  ["3.0.0 (Claude Code)", true],
  ["custom Claude build", false],
  ["2.1.289-preview (Claude Code)", false],
] as const) {
  test(`resume flag is guarded for ${version}`, async (t) => {
    const h = await setup(t, { version, supportsFlag });
    const first = await h.turn("Keep the conversation.");
    const second = await h.turn("Continue it.");
    assert.equal(second.argv.includes("--system-prompt-snapshot"), supportsFlag);
    if (supportsFlag) assert.equal(second.argv[second.argv.indexOf("--system-prompt-snapshot") + 1], "off");
    assert.equal(second.sessionId, first.sessionId);
    assert.deepEqual(second.history, ["Keep the conversation."]);
  });
}

test("a failed version probe does not pass an unverified flag or retry the turn", async (t) => {
  const h = await setup(t, { version: "2.1.289 (Claude Code)", supportsFlag: false, probeFails: true });
  const first = await h.turn("First.");
  const second = await h.turn("Resume.");
  assert.ok(!second.argv.includes("--system-prompt-snapshot"));
  assert.equal(second.sessionId, first.sessionId);
  assert.equal(h.calls().length, 2);
});

test("the normal health probe refreshes support after a CLI upgrade or downgrade", async (t) => {
  const h = await setup(t, { version: "2.1.256 (Claude Code)", supportsFlag: false });
  const first = await h.turn("Before the upgrade.");
  h.setVersion({ version: "2.1.289 (Claude Code)", supportsFlag: true });
  const { instances } = await h.h.json("/api/instances");
  assert.equal(instances.find((i: any) => i.instanceId === "claude").snapshot.version, "2.1.289 (Claude Code)");
  await h.patch({ description: "UPGRADED_ABOUT" });
  const upgraded = await h.turn("After the upgrade.");
  assert.ok(upgraded.argv.includes("--system-prompt-snapshot"));
  assert.match(upgraded.persona, /UPGRADED_ABOUT/);
  assert.equal(upgraded.sessionId, first.sessionId);
  h.setVersion({ version: "2.1.256 (Claude Code)", supportsFlag: false });
  await h.h.json("/api/instances");
  const downgraded = await h.turn("After the downgrade.");
  assert.ok(!downgraded.argv.includes("--system-prompt-snapshot"));
  assert.equal(downgraded.sessionId, first.sessionId);
  assert.deepEqual(downgraded.history, ["Before the upgrade.", "After the upgrade."]);
});

test("a missing resumed Claude session opens a new session with the conversation handoff", async (t) => {
  const h = await setup(t, { version: "2.1.300 (Claude Code)", supportsFlag: true });
  const first = await h.turn("FIRST_SESSION_FACT");
  h.forgetSessions();
  const accepted = await h.h.fetch(`/api/bots/${h.bot.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "SECOND_TURN_QUESTION" }),
  });
  assert.equal(accepted.status, 202);
  const seen = await h.settle(3);
  assert.match(seen[1].error ?? "", /No conversation found with session ID/);
  assert.equal(seen[1].argv[seen[1].argv.indexOf("--resume") + 1], first.sessionId);
  // once, in a new session, never resuming the one that is gone
  assert.ok(seen[2].argv.includes("--session-id"));
  assert.ok(!seen[2].argv.includes("--resume"));
  assert.ok(!seen[2].argv.includes("--system-prompt-snapshot"));
  assert.notEqual(seen[2].sessionId, first.sessionId);
  assert.equal(seen[2].error, undefined);
  assert.deepEqual(seen[2].history, []);
  // told the conversation so far, and the new words exactly once
  const told = seen[2].prompt ?? "";
  assert.match(told, /^You are picking up this conversation in a new session/);
  assert.match(told, /FIRST_SESSION_FACT/);
  assert.equal(told.split("SECOND_TURN_QUESTION").length - 1, 1, "the new words go in once");
  const { bots } = await h.h.json("/api/bots");
  const current = bots.find((b: any) => b.id === h.bot.id);
  assert.equal(current.messages.filter((m: any) => m.kind === "notice").length, 0);
  assert.equal(current.messages.filter((m: any) => m.text === "SECOND_TURN_QUESTION").length, 1);
  // and the next turn carries on the new session, as any turn does
  const third = await h.turn("THIRD_TURN_RESUMES_NEW_SESSION");
  assert.equal(third.argv[third.argv.indexOf("--resume") + 1], seen[2].sessionId);
  assert.deepEqual(third.history, [told]);
  assert.doesNotMatch(third.prompt ?? "", /FIRST_SESSION_FACT/);
});

test("Claude does not retry a missing session with notes paused during startup", async (t) => {
  const h = await setup(t, { version: "2.1.300 (Claude Code)", supportsFlag: true });
  const first = await h.turn("First turn");
  writeFileSync(h.holdFile, "");
  h.failNextResume(`No conversation found with session ID: ${first.sessionId}`);
  await h.h.json(`/api/bots/${h.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Next turn" }) });
  assert.ok(await waitFor(() => h.calls()[1]?.error));
  await h.h.json("/api/config", { method: "PUT", body: JSON.stringify({ memory: { enabled: false } }) });
  rmSync(h.holdFile);
  await h.settle(2);
  const { messages } = await h.h.json(`/api/bots/${h.bot.id}/messages`);
  assert.ok(messages.some((m: any) => m.text?.includes("Agent memory changed")));
});

test("a resumed turn that fails for another reason keeps its session and opens no other", async (t) => {
  const h = await setup(t, { version: "2.1.300 (Claude Code)", supportsFlag: true });
  const first = await h.turn("KEEP_THIS_SESSION");
  h.failNextResume("The connection was reset while reading the session");
  const accepted = await h.h.fetch(`/api/bots/${h.bot.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "AFTER_THE_HICCUP" }),
  });
  assert.equal(accepted.status, 202);
  // the turn ends on the failure, with no second run in a new session
  const seen = await h.settle(2);
  assert.equal(seen[1].error, "The connection was reset while reading the session");
  assert.equal(seen[1].argv[seen[1].argv.indexOf("--resume") + 1], first.sessionId);
  const { bots } = await h.h.json("/api/bots");
  assert.ok(bots.find((b: any) => b.id === h.bot.id).messages.some((m: any) => m.kind === "notice" && /connection was reset/.test(m.text)));
  // and the session Bloks keeps for the conversation is the one resumed next
  const next = await h.turn("NEXT_TURN");
  assert.equal(next.argv[next.argv.indexOf("--resume") + 1], first.sessionId);
  assert.ok(!next.argv.includes("--session-id"));
  assert.deepEqual(next.history, ["KEEP_THIS_SESSION"]);
});

test("a missing session the turn could not go on from is dropped, and the next turn starts anew", async (t) => {
  const h = await setup(t, { version: "2.1.300 (Claude Code)", supportsFlag: true });
  const first = await h.turn("REMEMBER_THE_FIRST");
  // said after the session had started: the words may have reached it,
  // so this turn is not run again in another session
  h.failNextResume(`No conversation found with session ID: ${first.sessionId}`, true);
  const accepted = await h.h.fetch(`/api/bots/${h.bot.id}/messages`, {
    method: "POST",
    body: JSON.stringify({ text: "LOST_IN_THE_GONE_SESSION" }),
  });
  assert.equal(accepted.status, 202);
  const seen = await h.settle(2);
  assert.match(seen[1].error ?? "", /No conversation found/);
  // but the session is never resumed again: the next turn is a new one,
  // told the conversation so far
  const next = await h.turn("AFTER_THE_DROP");
  assert.ok(next.argv.includes("--session-id"));
  assert.ok(!next.argv.includes("--resume"));
  assert.notEqual(next.sessionId, first.sessionId);
  assert.match(next.prompt ?? "", /REMEMBER_THE_FIRST/);
  assert.match(next.prompt ?? "", /AFTER_THE_DROP/);
});

test("a room speaker whose session is gone goes on in a new one told the room", async (t) => {
  const h = await setup(t, { version: "2.1.300 (Claude Code)", supportsFlag: true });
  await h.patch({ name: "Keeper" });
  const post = (path: string, body: unknown) => h.h.json(path, { method: "POST", body: JSON.stringify(body) });
  const { bot: other } = await post("/api/bots", { name: "Bystander" });
  const { blok } = await post("/api/bloks", { name: "Resume room", memberIds: [h.bot.id, other.id] });
  await post(`/api/bloks/${blok.id}/messages`, { text: "@Keeper FIRST_ROOM_LINE" });
  const [opened] = await h.settle(1);
  assert.ok(opened.argv.includes("--session-id"));
  h.forgetSessions();
  await post(`/api/bloks/${blok.id}/messages`, { text: "@Keeper SECOND_ROOM_LINE" });
  const seen = await h.settle(3);
  assert.match(seen[1].error ?? "", /No conversation found with session ID/);
  // the session that was gone was told only what came since; the new one
  // hears the room as a first turn there does
  assert.match(seen[1].prompt ?? "", /^\(In this room since your last turn here:/);
  assert.doesNotMatch(seen[1].prompt ?? "", /FIRST_ROOM_LINE/);
  assert.ok(seen[2].argv.includes("--session-id"));
  assert.notEqual(seen[2].sessionId, opened.sessionId);
  assert.match(seen[2].prompt ?? "", /^\(Recent conversation in this room:\n.*User: @Keeper FIRST_ROOM_LINE\nKeeper \(you\): Answered 1\nUser: @Keeper SECOND_ROOM_LINE\)\n\n@Keeper SECOND_ROOM_LINE$/s);
  // and its next turn there is told what came since, in the new session
  await post(`/api/bloks/${blok.id}/messages`, { text: "@Keeper THIRD_ROOM_LINE" });
  const after = await h.settle(4);
  assert.equal(after[3].argv[after[3].argv.indexOf("--resume") + 1], seen[2].sessionId);
  assert.match(after[3].prompt ?? "", /^\(In this room since your last turn here:\nKeeper \(you\): Answered 3\nUser: @Keeper THIRD_ROOM_LINE\)/);
});
