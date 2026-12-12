// The changes one turn of the owner's own agents may make: twelve, or the
// twenty-four the person may choose in Settings, Behaviour.
//
// The real server, store and credentials, with controlled local engines and
// a loopback Telegram. Both numbers are held at their edges: the last
// general change, the refusal past it, a room post that may not take the
// kept-back message, the one direct message that may, and the send after
// it. A choice saved while a turn runs is the next turn's, in both
// directions; a renewal never refills a credential; a retry or the backup
// that Bloks starts keeps the number its work began with, counts again
// from nothing, and does not automatically replay a send; a pickup after a restart,
// and Continue, read the choice as saved.
import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { request as httpRequest } from "node:http";
import { test } from "node:test";
import { AgentTokens, keptBackRefusal, MORE_TURN_BUDGET, TOKEN_TTL_MS, TURN_BUDGET, turnChangesOf, validTurnChanges, type ReservedReport } from "../server/agent-cli.ts";
import { memberCan } from "../server/member-access.ts";
import { inspectWorkspaceSettings } from "../server/settings-inspection.ts";
import { refusal } from "../server/settings-proposals.ts";
import { JoinClient } from "../server/join-client.ts";
import { controlledChain, type ChainBot, type ChainTurn } from "./helpers/agent-chain.ts";
import { codexCommands } from "./helpers/codex-commands.ts";
import { reporting, until } from "./helpers/report-reserve.ts";
import { teamPlan } from "./helpers/team-plan.ts";
import { LEE, personFixture, SAM, until as eventually } from "./helpers/telegram-person.ts";

type Chain = Awaited<ReturnType<typeof controlledChain>>;

const note = (f: Chain, turn: ChainTurn, bot: ChainBot, i: number) =>
  f.agent(turn, `/api/bots/${bot.id}/memory`, { text: `Example note ${i}` }, "PUT");
async function spend(f: Chain, turn: ChainTurn, bot: ChainBot, n: number, from = 0) {
  for (let i = from; i < from + n; i++) assert.equal((await note(f, turn, bot, i)).status, 200, `general change ${i + 1} was refused`);
}
async function choose(f: Chain, turnChanges: number) {
  const res = await f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ agents: { turnChanges } }) });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).agents.turnChanges, turnChanges);
}
async function refused(res: Response, words: RegExp) {
  assert.equal(res.status, 429);
  const said = (await res.json()).error as string;
  assert.match(said, words);
  // what the agent is told is the limit it hit, never where to raise it
  assert.doesNotMatch(said, /setting|Behaviour|raise|increase|more changes/i);
  return said;
}

// ── the numbers and the credential ─────────────────────────────────────

test("two numbers and nothing between: anything else saved reads twelve", () => {
  assert.equal(TURN_BUDGET, 12);
  assert.equal(MORE_TURN_BUDGET, 24);
  for (const value of [undefined, null, 0, -24, 1, 11, 12, 13, 23, 25, 36, 48, 24.5, "24", "twenty-four", true, {}, [24], Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.equal(turnChangesOf(value), 12, `${JSON.stringify(value)} read as more than twelve`);
  }
  assert.equal(turnChangesOf(24), 24);
  assert.deepEqual([12, 24, 13, "24", null, undefined].map((v) => validTurnChanges(v)), [true, true, false, false, false, false]);
});

test("the number is the credential's own: fixed when minted, never refilled, and twelve for a reply or a messenger", () => {
  const tokens = new AgentTokens();
  const full = tokens.mint("lead", "task", 1, 0, MORE_TURN_BUDGET);
  // a Telegram reply credential and a messenger beside it on the same turn
  const reply = tokens.mintReply("lead", "task", 1, {} as never, 0);
  const messenger = tokens.mintMessenger("lead", "task", 1, 0);
  // only the two numbers ever reach a credential
  const stray = tokens.mint("lead", "other", 1, 0, 36);
  assert.deepEqual([full.budget, reply.budget, messenger.budget, stray.budget], [24, 12, 12, 12]);
  // the kept-back message waits for the twenty-fourth change, not the twelfth
  for (let i = 0; i < 12; i++) assert.equal(tokens.spend(full), true);
  assert.throws(() => tokens.claimReport(full, "early", 2), (e: any) => e.status === 429);
  for (let i = 12; i < 24; i++) assert.equal(tokens.spend(full), true, `change ${i + 1}`);
  assert.equal(tokens.spend(full), false, "no twenty-fifth general change");
  for (const restricted of [reply, messenger]) {
    for (let i = 0; i < 12; i++) assert.equal(tokens.spend(restricted), true);
    assert.equal(tokens.spend(restricted), false, "a restricted credential went past twelve");
  }
  // renewed past its hour while its turn runs, it keeps what it spent
  assert.equal(tokens.identify(full.token, 1 + TOKEN_TTL_MS + 1, () => true), full);
  assert.deepEqual([full.spent, full.budget], [24, 24]);
  assert.equal(tokens.spend(full), false, "a renewal refilled the credential");
  const claim = tokens.claimReport(full, "report", 2, () => true);
  assert.equal(full.report, claim);
  assert.throws(() => tokens.claimReport(full, "another", 2, () => true), (e: any) => e.status === 429);
  // the next credential counts from nothing, with its own kept-back message
  const next = tokens.mint("lead", "task", 3, 1, TURN_BUDGET);
  assert.deepEqual([next.spent, next.budget, next.report], [0, 12, undefined]);
});

test("a refusal says the turn's own number and never where it is set", () => {
  const base = { identity: "x", response: { status: 202, body: {} } };
  const accepted = { ...base, dispatched: true, accepted: true } as ReservedReport;
  assert.match(keptBackRefusal(accepted), /^this turn has made its twelve changes\. The kept-back message was accepted/);
  assert.equal(keptBackRefusal(accepted, TURN_BUDGET), keptBackRefusal(accepted));
  const at24 = keptBackRefusal(accepted, MORE_TURN_BUDGET);
  assert.match(at24, /^this turn has made its twenty-four changes\. The kept-back message was accepted/);
  for (const said of [keptBackRefusal(accepted), at24]) assert.doesNotMatch(said, /setting|Behaviour|raise|increase|[\u2013\u2014]/i);
});

test("only the person sets it: a member's device cannot reach it, an agent cannot propose it, and inspection shows it", () => {
  for (const role of [null, "member", "admin"] as const) {
    for (const method of ["PUT", "PATCH"]) assert.equal(memberCan(method, "/api/config", () => "collaborator", () => true, role).ok, false);
  }
  for (const asked of ["agents.turnChanges", "Changes in one turn", "turn changes", "turnChanges"]) {
    const why = refusal(asked);
    assert.ok(why, asked);
    assert.match(why!, /only the person changes/);
    assert.match(why!, /bloks open behaviour/);
  }
  const read = (saved: unknown) => inspectWorkspaceSettings({ saved, runtime: saved, resolved: { beforeTurn: 200000, beforeTurnAt: 0.6, stallMinutes: 15 }, redact: (s) => s })
    .find((row) => row.id === "agents.turnChanges")!;
  assert.equal(read({}).control, "Settings > Behaviour");
  assert.deepEqual([read({}).saved, read({}).effective], [{ status: "absent" }, { status: "value", value: 12 }]);
  assert.deepEqual(read({ agents: { turnChanges: 24 } }).effective, { status: "value", value: 24 });
  assert.deepEqual([read({ agents: { turnChanges: 36 } }).saved, read({ agents: { turnChanges: 36 } }).effective], [{ status: "value", value: 36 }, { status: "value", value: 12 }]);
});

// ── the owner's choice, on a real server ───────────────────────────────

test("an older workspace reads twelve; only the owner's valid choice is saved, and it survives a restart", async (t) => {
  const f = await controlledChain(t, { agents: { turnLimit: 20 } });
  const status = async () => (await f.h.json("/api/config")).agents;
  const file = join(f.home, ".bloks/config.json");
  const saved = () => readFileSync(file, "utf8");
  const put = (agents: unknown) => f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ agents }) });
  assert.deepEqual(await status(), { turnLimit: 20, taskBudget: null, turnChanges: 12 });
  for (const turnChanges of [0, 13, 23, 25, 36, -24, 24.5, "24", true, null, {}, [24], 1e9]) {
    const before = saved();
    const res = await put({ turnChanges });
    assert.equal(res.status, 400, JSON.stringify(turnChanges));
    assert.match((await res.json()).error, /agents\.turnChanges must be 12 or 24/);
    assert.equal(saved(), before);
  }
  // a valid choice beside a bad limit writes neither
  const before = saved();
  assert.equal((await put({ turnLimit: 0, turnChanges: 24 })).status, 400);
  assert.equal(saved(), before);
  // never an agent's to set, its own turn's or any other
  const alpha = await f.hire("Alpha");
  const turn = await f.begin(alpha);
  for (const method of ["PUT", "PATCH"]) assert.equal((await f.agent(turn, "/api/config", { agents: { turnChanges: 24 } }, method)).status, 403);
  assert.equal(saved(), before);
  await f.finish(turn, alpha);
  // the owner's: saved beside the other two, and there after a restart
  const chosen = await put({ turnChanges: 24 });
  assert.equal(chosen.status, 200);
  assert.deepEqual((await chosen.json()).agents, { turnLimit: 20, taskBudget: null, turnChanges: 24 });
  await f.restart();
  assert.deepEqual(await status(), { turnLimit: 20, taskBudget: null, turnChanges: 24 });
  assert.equal(JSON.parse(saved()).agents.turnChanges, 24);
  const after = await f.begin(alpha);
  await spend(f, after, alpha, 24);
  await refused(await note(f, after, alpha, 24), /^this turn has made its twenty-four changes\. One direct message to another agent remains/);
  await f.finish(after, alpha);
  // and back
  assert.equal((await put({ turnChanges: 12 })).status, 200);
  assert.equal((await status()).turnChanges, 12);
  // anything else written into the file reads twelve
  await f.restart(() => writeFileSync(file, JSON.stringify({ ...JSON.parse(saved()), agents: { turnLimit: 20, turnChanges: 36 } })));
  assert.equal((await status()).turnChanges, 12);
  const odd = await f.begin(alpha);
  await spend(f, odd, alpha, 12);
  await refused(await note(f, odd, alpha, 12), /^this turn has made its twelve changes\./);
});

test("twelve to twenty-four during a turn: the running turn keeps twelve, after a partial spend and after its kept-back message; the next has twenty-four", async (t) => {
  const f = await controlledChain(t);
  const alpha = await f.hire("Alpha"), bravo = await f.hire("Bravo");
  const { blok } = await f.h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Example room", memberIds: [alpha.id, bravo.id] }) });
  assert.equal((await f.h.json("/api/config")).agents.turnChanges, 12);
  const turn = await f.begin(alpha);
  await spend(f, turn, alpha, 5);
  await choose(f, 24);
  await spend(f, turn, alpha, 7, 5);
  await refused(await note(f, turn, alpha, 12), /^this turn has made its twelve changes\. One direct message to another agent remains/);
  // a room post cannot take the kept-back message
  await refused(await f.agent(turn, `/api/bloks/${blok.id}/messages`, { text: "Example room post" }), /its twelve changes/);
  // a message to itself cannot either
  assert.equal((await f.agent(turn, `/api/bots/${alpha.id}/messages`, { text: "Example note to self" })).status, 429);
  const before = f.turns().length;
  const report = await f.agent(turn, `/api/bots/${bravo.id}/messages`, { text: "Example report" });
  assert.equal((await report.json()).ok, true);
  await f.turnAfter(before);
  // after it, switching either way gives nothing back
  for (const value of [12, 24]) {
    await choose(f, value);
    await refused(await f.agent(turn, `/api/bots/${bravo.id}/messages`, { text: "Example second report" }), /its twelve changes\. The kept-back message was accepted/);
    await refused(await note(f, turn, alpha, 13), /^this turn has made its twelve changes\. The kept-back message was accepted/);
  }
  assert.equal((await f.messages(bravo)).filter((m) => m.text === "Example report").length, 1);
  assert.equal((await f.messages(bravo)).some((m) => m.text === "Example second report"), false);
  await f.finish(turn, alpha);
  const next = await f.begin(alpha, "Example next request");
  await spend(f, next, alpha, 24);
  await refused(await note(f, next, alpha, 24), /^this turn has made its twenty-four changes\./);
});

test("twenty-four to twelve during a turn: the running turn keeps twenty-four, after a partial spend and after its kept-back message; the next has twelve", async (t) => {
  const f = await controlledChain(t, { agents: { turnChanges: 24 } });
  const alpha = await f.hire("Alpha"), bravo = await f.hire("Bravo");
  const turn = await f.begin(alpha);
  await spend(f, turn, alpha, 15);
  await choose(f, 12);
  await spend(f, turn, alpha, 9, 15);
  await refused(await note(f, turn, alpha, 24), /^this turn has made its twenty-four changes\. One direct message to another agent remains/);
  const report = await f.agent(turn, `/api/bots/${bravo.id}/messages`, { text: "Example report" });
  assert.equal((await report.json()).ok, true);
  for (const value of [24, 12]) {
    await choose(f, value);
    await refused(await f.agent(turn, `/api/bots/${bravo.id}/messages`, { text: "Example second report" }), /its twenty-four changes\. The kept-back message was accepted/);
    await refused(await note(f, turn, alpha, 25), /^this turn has made its twenty-four changes\. The kept-back message was accepted/);
  }
  await f.finish(turn, alpha);
  const next = await f.begin(alpha, "Example next request");
  await spend(f, next, alpha, 12);
  await refused(await note(f, next, alpha, 12), /^this turn has made its twelve changes\./);
});

test("at twenty-four a lead's fourteen handoffs and ten more changes fit, the turns they start get twenty-four, and running out starts no retry", async (t) => {
  const f = await controlledChain(t, { agents: { turnChanges: 24 } }, { BLOKS_RETRY_WAIT_MS: "200" });
  const lead = await f.hire("Lead");
  const team = [await f.hire("Member one"), await f.hire("Member two"), await f.hire("Member three")];
  const turn = await f.begin(lead, "Hand out the example work");
  const firstMember = f.turns().length;
  for (let i = 1; i <= 14; i++) {
    const res = await f.agent(turn, `/api/bots/${team[i % team.length].id}/messages`, { text: `Example handoff ${i}` });
    assert.equal((await res.json()).ok, true, `handoff ${i} was refused`);
  }
  // a turn another agent started is the owner's work too
  const delegated = await eventually(() => f.turns().slice(firstMember).find((x) => /Example handoff 1(?!\d)/.test(x.text)), "the first handoff did not start a turn");
  const member = team[1];
  await spend(f, delegated, member, 24);
  await refused(await note(f, delegated, member, 24), /its twenty-four changes/);
  // the lead's fourteen leave ten, then the kept-back message
  await spend(f, turn, lead, 10);
  await refused(await note(f, turn, lead, 10), /its twenty-four changes\. One direct message/);
  assert.equal((await (await f.agent(turn, `/api/bots/${team[0].id}/messages`, { text: "Example last word" })).json()).ok, true);
  await refused(await f.agent(turn, `/api/bots/${team[2].id}/messages`, { text: "Example one more" }), /kept-back message was accepted/);
  await f.finish(turn, lead);
  // each handoff reached its member once, and nothing is asked again
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(f.turns().filter((x) => x.text.includes("Hand out the example work")).length, 1, "running out started a retry");
  const received = (await Promise.all(team.map((bot) => f.messages(bot)))).flat().filter((m) => /^Example handoff \d+$/.test(m.text ?? ""));
  assert.deepEqual(received.map((m) => m.text).sort(), Array.from({ length: 14 }, (_, i) => `Example handoff ${i + 1}`).sort());
});

const inWords = (n: number) => n === 24 ? "twenty-four" : "twelve";
const spentAll = (n: number) => new RegExp(`^this turn has made its ${inWords(n)} changes\\. One direct message`);

for (const [from, to] of [[12, 24], [24, 12]] as const) for (const usedReserve of [false, true]) test(`retry and backup at ${from} after ${usedReserve ? "reserve use" : "one change short"}, then choosing ${to}`, async (t) => {
  const f = await controlledChain(t, from === 24 ? { agents: { turnChanges: 24 } } : {}, { BLOKS_RETRY_WAIT_MS: "300" });
  const alpha = await f.hire("Alpha"), bravo = await f.hire("Bravo");
  await f.h.json(`/api/bots/${alpha.id}`, { method: "PATCH", body: JSON.stringify({ backupSelection: { instanceId: "claude", model: "claude-opus-5" } }) });
  const first = await f.begin(alpha, "Example request");
  await spend(f, first, alpha, from - 2);
  let n = f.turns().length;
  assert.equal((await (await f.agent(first, `/api/bots/${bravo.id}/messages`, { text: "Example sent once" })).json()).ok, true);
  await f.turnAfter(n);
  if (usedReserve) {
    await spend(f, first, alpha, 1, from - 1);
    assert.equal((await (await f.agent(first, `/api/bots/${bravo.id}/messages`, { text: "Example first reserve" })).json()).ok, true);
  }
  // the person changes the choice while it runs; then it fails
  await choose(f, to);
  n = f.turns().length;
  f.fail(first);
  const retry = await f.turnAfter(n);
  assert.notEqual(retry.token, first.token);
  assert.match(retry.text, /Example request/);
  assert.equal((await note(f, first, alpha, 50)).status, 401, "the failed attempt's credential outlived it");
  await spend(f, retry, alpha, from);
  await refused(await note(f, retry, alpha, from), spentAll(from));
  const exhaustedAt = f.turns().length;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(f.turns().length, exhaustedAt, "budget exhaustion started a retry");
  assert.equal((await (await f.agent(retry, `/api/bots/${bravo.id}/messages`, { text: "Example retry reserve" })).json()).ok, true);
  await refused(await f.agent(retry, `/api/bots/${bravo.id}/messages`, { text: "Example retry extra" }), /This different message was not sent/);
  n = f.turns().length;
  f.fail(retry);
  const backup = await f.turnAfter(n);
  assert.match(backup.text, /Example request/);
  assert.equal((await note(f, retry, alpha, 51)).status, 401, "the retry's credential outlived it");
  await spend(f, backup, alpha, from);
  await refused(await note(f, backup, alpha, from), spentAll(from));
  assert.equal((await (await f.agent(backup, `/api/bots/${bravo.id}/messages`, { text: "Example report from the backup" })).json()).ok, true);
  // nothing an earlier attempt sent was sent again
  const toBravo = (await f.messages(bravo)).filter((m) => m.role === "user");
  assert.equal(toBravo.filter((m) => m.text === "Example sent once").length, 1);
  assert.equal(toBravo.filter((m) => m.text === "Example first reserve").length, usedReserve ? 1 : 0);
  assert.equal(toBravo.filter((m) => m.text === "Example retry reserve").length, 1);
  assert.equal(toBravo.filter((m) => m.text === "Example retry extra").length, 0);
  assert.equal(toBravo.filter((m) => m.text === "Example report from the backup").length, 1);
  await f.finish(backup, alpha);
  // a new request reads the choice as saved
  const next = await f.begin(alpha, "Example next request");
  await spend(f, next, alpha, to);
  await refused(await note(f, next, alpha, to), spentAll(to));
});

for (const [from, to] of [[12, 24], [24, 12]] as const) test(`an uncertain send at ${from} is not automatically replayed through retry or backup after choosing ${to}`, async (t) => {
  const f = await controlledChain(t, from === 24 ? { agents: { turnChanges: 24 } } : {}, { BLOKS_RETRY_WAIT_MS: "300" }, { afterMessage: "Example uncertain" });
  const alpha = await f.hire("Alpha"), bravo = await f.hire("Bravo");
  await f.h.json(`/api/bots/${alpha.id}`, { method: "PATCH", body: JSON.stringify({ backupSelection: { instanceId: "claude", model: "claude-opus-5" } }) });
  const first = await f.begin(alpha, "Example uncertain work");
  await spend(f, first, alpha, from);
  const response = await f.agent(first, `/api/bots/${bravo.id}/messages`, { text: "Example uncertain" });
  assert.equal((await response.json()).uncertain, true);
  assert.equal((await f.messages(bravo)).filter((m) => m.text === "Example uncertain").length, 1);
  await choose(f, to);
  let n = f.turns().length;
  f.fail(first);
  const retry = await f.turnAfter(n);
  assert.equal((await note(f, first, alpha, 90)).status, 401);
  await spend(f, retry, alpha, from);
  await refused(await note(f, retry, alpha, from), spentAll(from));
  assert.equal((await f.messages(bravo)).filter((m) => m.text === "Example uncertain").length, 1);
  n = f.turns().length;
  f.fail(retry);
  const backup = await f.turnAfter(n);
  assert.equal((await note(f, retry, alpha, 91)).status, 401);
  await spend(f, backup, alpha, from);
  await refused(await note(f, backup, alpha, from), spentAll(from));
  assert.equal((await f.messages(bravo)).filter((m) => m.text === "Example uncertain").length, 1);
  await f.finish(backup, alpha);
});

// ── a pickup after a restart ───────────────────────────────────────────

for (const [from, to] of [[12, 24], [24, 12]] as const) for (const usedReserve of [false, true]) test(`a restart pickup after ${usedReserve ? "reserve use" : "one change short"} at ${from} reads the saved ${to}`, async (t) => {
  const f = await controlledChain(t, from === 24 ? { agents: { turnChanges: 24 } } : {});
  const alpha = await f.hire("Alpha"), bravo = await f.hire("Bravo");
  const first = await f.begin(alpha, "Example long work");
  await spend(f, first, alpha, from - 2);
  let n = f.turns().length;
  assert.equal((await (await f.agent(first, `/api/bots/${bravo.id}/messages`, { text: "Example sent before the restart" })).json()).ok, true);
  await f.finish(await f.turnAfter(n), bravo);
  if (usedReserve) {
    await spend(f, first, alpha, 1, from - 1);
    n = f.turns().length;
    assert.equal((await (await f.agent(first, `/api/bots/${bravo.id}/messages`, { text: "Example reserve before restart" })).json()).ok, true);
    await f.finish(await f.turnAfter(n), bravo);
  }
  await choose(f, to);
  // no chance to tidy up; only Alpha's turn is still running
  await f.h.crash();
  n = f.turns().length;
  await f.restart();
  assert.equal((await f.h.json("/api/config")).agents.turnChanges, to);
  const pickup = await f.turnAfter(n);
  assert.notEqual(pickup.token, first.token);
  assert.equal((await note(f, first, alpha, 50)).status, 401, "a credential from before the restart still works");
  await spend(f, pickup, alpha, to);
  await refused(await note(f, pickup, alpha, to), spentAll(to));
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(f.turns().length, n + 1, "more than the one pickup started");
  assert.equal((await f.messages(bravo)).filter((m) => m.role === "user" && m.text === "Example sent before the restart").length, 1);
  assert.equal((await f.messages(bravo)).filter((m) => m.role === "user" && m.text === "Example reserve before restart").length, usedReserve ? 1 : 0);
  assert.equal((await (await f.agent(pickup, `/api/bots/${bravo.id}/messages`, { text: "Example pickup report" })).json()).ok, true);
  await refused(await f.agent(pickup, `/api/bots/${bravo.id}/messages`, { text: "Example pickup extra" }), /This different message was not sent/);
  assert.equal((await f.messages(bravo)).filter((m) => m.text === "Example pickup report").length, 1);
  assert.equal((await f.messages(bravo)).filter((m) => m.text === "Example pickup extra").length, 0);
});

test("Continue after too long away is a pickup too, and reads the choice as saved", async (t) => {
  const f = await controlledChain(t);
  const alpha = await f.hire("Alpha");
  const first = await f.begin(alpha, "Example long work");
  await spend(f, first, alpha, 5);
  await choose(f, 24);
  await f.h.crash();
  const n = f.turns().length;
  // and the machine stayed off overnight
  const file = join(f.home, ".bloks", "turns-in-flight.json");
  const away = Date.now() - 13 * 60 * 60_000;
  await f.restart(() => writeFileSync(file, JSON.stringify(JSON.parse(readFileSync(file, "utf8")).map((turn: any) => ({ ...turn, seenAt: away })))));
  await eventually(async () => (await f.messages(alpha)).find((m) => m.kind === "notice" && m.carryOn), "no Continue was offered");
  await new Promise((r) => setTimeout(r, 800));
  assert.equal(f.turns().length, n, "picked up on its own after too long away");
  assert.equal((await f.h.fetch(`/api/threads/${alpha.threadId}/carry-on`, { method: "POST" })).status, 200);
  const pickup = await f.turnAfter(n);
  await spend(f, pickup, alpha, 24);
  await refused(await note(f, pickup, alpha, 24), spentAll(24));
});

test("at twenty-four the chain limit still holds every message, the kept-back one included", async (t) => {
  const f = await controlledChain(t, { agents: { turnChanges: 24 } });
  const a = await f.hire("Alpha"), b = await f.hire("Bravo");
  const { bot, other, turn } = await f.depth(a, b, 12);
  // twelve turns along the chain, a turn still makes its own changes
  await spend(f, turn, bot, 24);
  await refused(await note(f, turn, bot, 24), spentAll(24));
  // but its one direct message is past the chain limit, as any message is
  const n = f.turns().length;
  const res = await f.agent(turn, `/api/bots/${other.id}/messages`, { text: "Example report past the chain" });
  assert.equal(res.status, 429);
  assert.match((await res.json()).error, /did not get this message: agents reached the limit of 12 consecutive turns/);
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(f.turns().length, n, "a message past the chain limit started a turn");
});

// ── the kept-back message at twenty-four, with faults ───────────────────

test("at twenty-four, the last general change goes and one direct message is kept back, and every later write is refused in its words", async (t) => {
  const f = await reporting(t, { budget: 24 });
  assert.equal((await f.control("token", { token: f.token })).budget, 24);
  await f.use();
  const over = await f.request("PUT", `/api/bots/${f.sender.id}/memory`, { text: "too far" }, f.token);
  assert.equal(over.status, 429);
  assert.match(over.body.error, /^this turn has made its twenty-four changes\. One direct message/);
  const room = (await f.request("POST", "/api/bloks", { name: "Synthetic room", memberIds: [f.sender.id, f.target.id] })).body.blok;
  assert.equal((await f.request("POST", `/api/bloks/${room.id}/messages`, { text: "no fan-out" }, f.token)).status, 429);
  const cli = await f.command(["say", f.target.id, "FINAL"]);
  assert.equal(cli.code, 0, cli.err);
  assert.equal(JSON.parse(cli.out).ok, true);
  assert.equal((await f.accepted()).body.taskId, f.target.threadId);
  assert.equal((await f.control("token", { token: f.token })).spent, 25);
  const later = await f.say({ text: "different" });
  assert.equal(later.status, 429);
  assert.match(later.body.error, /its twenty-four changes\. The kept-back message was accepted/);
  assert.match(later.body.error, /This different message was not sent/);
  assert.equal((await f.say({ text: "self" }, f.sender.id)).status, 429);
  assert.equal((await f.messages()).filter((m) => m.text === "FINAL").length, 1);
});

test("at twenty-four, earlier messages count as general changes and definite refusals leave the kept-back message", async (t) => {
  const f = await reporting(t, { budget: 24 });
  assert.equal((await f.say({ text: "earlier" })).body.ok, true);
  await f.use(23);
  assert.equal((await f.say({ text: "" })).status, 400);
  assert.equal((await f.say({ text: "x".repeat(100001) })).status, 413);
  assert.equal((await f.say({ text: "FINAL", taskId: "missing" })).status, 404);
  assert.equal((await f.say({ text: "FINAL" }, "absent")).status, 404);
  await f.control("patch", { bot: f.target.id, patch: { archivedAt: Date.now() } });
  assert.equal((await f.say()).status, 409);
  await f.control("patch", { bot: f.target.id, patch: { archivedAt: null } });
  assert.equal((await f.request("PATCH", "/api/config", { agents: { turnChanges: 24 } }, f.token)).status, 403);
  assert.equal((await f.control("token", { token: f.token })).spent, 24);
  assert.equal((await f.accepted()).body.ok, true);
  assert.equal((await f.control("token", { token: f.token })).spent, 25);
});

test("at twenty-three spent, a general write and a direct message racing never make a twenty-sixth change", async (t) => {
  const f = await reporting(t, { budget: 24 });
  await f.use(23);
  const delayed = httpRequest(f.url + `/api/bots/${f.target.id}/messages`, { method: "POST", headers: { origin: f.url, authorization: "Bearer " + f.token, "content-type": "application/json", "transfer-encoding": "chunked" } });
  const done = new Promise<any>((resolve, reject) => {
    delayed.on("response", (res) => { let data = ""; res.on("data", (x) => data += x); res.on("end", () => resolve(JSON.parse(data))); });
    delayed.on("error", reject);
  });
  delayed.write('{"text":');
  await new Promise((r) => setTimeout(r, 30));
  assert.equal((await f.request("PUT", `/api/bots/${f.sender.id}/memory`, { text: "cannot become a twenty-fifth general change" }, f.token)).status, 429);
  const reserved = await f.say({ text: "RESERVED" });
  assert.ok(reserved.body.ok || reserved.body.pending);
  delayed.end('"TWENTY-FOURTH"}');
  assert.equal((await done).ok, true);
  await until(async () => (await f.messages()).filter((m) => m.role === "user").length === 2);
  assert.equal((await f.control("token", { token: f.token })).spent, 25);
  // parallel extra sends after it: none goes
  const extra = await Promise.all(Array.from({ length: 8 }, (_, i) => f.say({ text: `EXTRA ${i}` })));
  assert.ok(extra.every((x) => x.status === 429));
  assert.equal((await f.messages()).filter((m) => m.role === "user").length, 2);
});

test("at twenty-four, parallel identical and distinct kept-back submissions store one admission", async (t) => {
  const f = await reporting(t, { budget: 24 });
  await f.use();
  const results = await Promise.all(Array.from({ length: 12 }, (_, i) => f.say({ text: i < 8 ? "FINAL" : "OTHER" })));
  assert.ok(results.some((x) => x.body.ok || x.body.pending));
  assert.equal((await f.accepted()).body.ok, true);
  assert.equal((await f.messages()).filter((m) => m.role === "user").length, 1);
  assert.equal((await f.control("token", { token: f.token })).spent, 25);
});

test("at twenty-four, an uncertain kept-back message is read back and never sent twice; a renewal keeps it, a new credential starts again", async (t) => {
  const f = await reporting(t, { budget: 24 });
  await f.use();
  await f.control("fault", { mode: "after-persist" });
  const result = await f.say();
  assert.equal(result.body.uncertain, true);
  assert.deepEqual(await f.say(), result);
  const other = await f.say({ text: "OTHER" });
  assert.equal(other.status, 429);
  assert.match(other.body.error, /may have been accepted/);
  assert.doesNotMatch(other.body.error, /setting|Behaviour|raise|increase/i);
  assert.equal((await f.messages()).filter((m) => m.text === "FINAL").length, 1);
  // renewed past its hour, it keeps its claim and its number: no refill
  const renewed = await f.control("renew", { token: f.token });
  const held = await f.control("token", { token: f.token });
  assert.equal(renewed.identity, held.report.identity);
  assert.equal(held.budget, 24);
  assert.equal((await f.request("PUT", `/api/bots/${f.sender.id}/memory`, { text: "after renewal" }, f.token)).status, 429);
  // revoked, it is gone; the next credential counts from nothing
  await f.control("revoke", { task: f.sender.threadId });
  assert.equal((await f.say()).status, 401);
  const next = await f.control("mint", { bot: f.sender.id, task: f.sender.threadId, budget: 24 });
  assert.deepEqual([next.spent, next.budget, next.report], [0, 24, undefined]);
  assert.equal((await f.messages()).filter((m) => m.text === "FINAL").length, 1);
});

test("a choice saved after a turn has claimed its lane is the next turn's, whichever comes first", async (t) => {
  const f = await reporting(t);
  await f.control("holdMint");
  assert.ok((await f.request("POST", `/api/bots/${f.target.id}/messages`, { text: "Example work" })).status < 300);
  await until(() => f.control("mintReached"), "the turn never reached its credential");
  assert.equal((await f.request("PUT", "/api/config", { agents: { turnChanges: 24 } })).status, 200);
  await f.control("releaseMint");
  assert.deepEqual(await until(() => f.control("credential", { task: f.target.threadId }), "no credential was minted"), { budget: 12, spent: 0 });
  // a turn that begins after the choice is saved has it
  assert.ok((await f.request("POST", `/api/bots/${f.sender.id}/messages`, { text: "Example next work" })).status < 300);
  assert.deepEqual(await until(async () => {
    const held = await f.control("credential", { task: f.sender.threadId });
    return held?.budget === 24 ? held : null;
  }, "the next turn did not read the saved choice"), { budget: 24, spent: 0 });
});

// ── Telegram: whose turns qualify ──────────────────────────────────────

const GROUP = -7001;

test("an admin-started CLI messenger still gets twelve when the owner chooses twenty-four", async (t) => {
  const plan = await teamPlan();
  t.after(() => plan.close());
  const f = await codexCommands(t, plan.env, {
    remote: { enabled: true }, profile: { name: "Owner" }, agents: { turnChanges: 24 }, ...plan.config,
  });
  f.spec({ captureCredential: true, hold: true });
  const lan = new URL(f.h.url).host;
  const joinAs = async (name: string, role: "admin" | "member") => {
    const made = await f.h.json("/api/workspace/invites", { method: "POST", body: JSON.stringify({ name, role }) });
    assert.ok(made.invite, JSON.stringify(made));
    const client = new JoinClient(() => "http://127.0.0.1:9");
    const found = await client.lookup(`${made.invite.link.split("~", 1)[0]}~${lan}`) as any;
    assert.ok(found.ok);
    await client.claim(found.session, { name });
    assert.equal((await f.h.fetch(`/api/workspace/requests/${made.invite.id}/approve`, { method: "POST" })).status, 200);
    return (await client.status(found.session) as any).credentials as { deviceToken: string };
  };
  const admin = await joinAs("Morgan", "admin");
  const member = await joinAs("Taylor", "member");
  const started = await f.h.fetchRemote(`/api/member/agents/${f.bot.id}/team/messages`, {
    method: "POST", token: admin.deviceToken, body: JSON.stringify({ text: "HOLD synthetic work" }),
  });
  assert.equal(started.status, 202);
  const token = await until(() => {
    const file = join(f.root, "credentials.jsonl");
    return existsSync(file) ? JSON.parse(readFileSync(file, "utf8").trim().split("\n")[0]).token as string : null;
  }, "the admin turn did not issue a credential", 30_000);
  assert.match(token, /^blm_/);
  const send = async (i: number) => {
    const res = await f.h.fetch("/api/agent/message-person", {
      method: "POST", headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ person: "Taylor", text: `Synthetic note ${i}` }),
    });
    return await res.json();
  };
  for (let i = 0; i < 12; i++) assert.equal((await send(i)).ok, true, `messenger call ${i + 1}`);
  const over = await send(12);
  assert.equal(over.ok, false);
  assert.match(over.said, /as many changes as it may/);
  assert.equal((await f.h.fetch(`/api/bots/${f.bot.id}/memory`, {
    method: "PUT", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ text: "not permitted" }),
  })).status, 403);
  const received = await f.h.fetchRemote(`/api/member/agents/${f.bot.id}/private/messages`, { token: member.deviceToken });
  assert.equal(received.status, 200);
  assert.equal(received.body.messages.filter((m: any) => /^Synthetic note /.test(m.text ?? "")).length, 12);
  f.gate();
});

test("with twenty-four chosen, an owner's Telegram group turn and a full-access delegate's get twenty-four, and the reply credential keeps twelve", async (t) => {
  const f = await personFixture(t, "codex");
  await f.ownerJson("/api/config", { method: "PUT", body: JSON.stringify({ agents: { turnChanges: 24 } }) });
  const as = (token: string, path: string, body: unknown, method = "POST") =>
    f.h.fetch(path, { method, headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });
  const full = async (token: string) => {
    for (let i = 0; i < 24; i++) assert.equal((await as(token, `/api/bots/${f.bot.id}/memory`, { text: `Example note ${i}` }, "PUT")).status, 200, `general change ${i + 1}`);
    const over = await as(token, `/api/bots/${f.bot.id}/memory`, { text: "Example note 24" }, "PUT");
    assert.equal(over.status, 429);
    assert.match((await over.json()).error, /its twenty-four changes/);
  };
  f.say("@PlanningBot GROUP_WORK FAKE_HOLD", SAM, { chat: { id: GROUP, type: "supergroup", title: "Planning group" }, entities: [{ type: "mention", offset: 0, length: 12 }] });
  await eventually(() => existsSync(join(f.root, "held")), "the owner group turn did not start");
  const group = await eventually(() => f.records().find((r) => r.groupOwner && String(r.text).includes("GROUP_WORK")), "no record of the group turn");
  assert.match(group.token, /^blk_/);
  assert.match(group.replyToken, /^blr_/);
  await full(group.token);
  for (let i = 0; i < 12; i++) assert.ok((await as(group.replyToken, `/api/bots/${f.bot.id}/telegram/reply`, { text: `Example group reply ${i}` })).ok, `reply ${i + 1}`);
  const thirteenth = await as(group.replyToken, `/api/bots/${f.bot.id}/telegram/reply`, { text: "Example group reply 12" });
  assert.equal(thirteenth.ok, false);
  assert.match(JSON.stringify(await thirteenth.json()), /as many replies as it may/);
  assert.equal(f.sent(GROUP).filter((c) => /^Example group reply/.test(c.body.text)).length, 12);
  writeFileSync(join(f.root, "release"), "1");
  await f.idle();
  rmSync(join(f.root, "release"));
  rmSync(join(f.root, "held"));
  // a person the owner gave full access asks in private
  const lee = await f.admit("INITIAL_MEMBER_WORDS FAKE_TEXT");
  await f.idle();
  await f.post(`/api/bots/${f.bot.id}/telegram`, { personId: lee.id, action: "full" });
  const records = f.records().length;
  f.say("DELEGATE_WORK FAKE_HOLD", LEE);
  const delegated = await eventually(() => f.records().slice(records).find((r) => String(r.text).includes("DELEGATE_WORK")), "the delegate's turn did not start");
  assert.equal(delegated.person, false);
  assert.match(delegated.token, /^blk_/);
  await full(delegated.token);
  writeFileSync(join(f.root, "release"), "1");
  await f.idle();
});

test("with twenty-four chosen, a Telegram person's restricted turn keeps twelve replies", async (t) => {
  const f = await personFixture(t, "claude");
  await f.ownerJson("/api/config", { method: "PUT", body: JSON.stringify({ agents: { turnChanges: 24 } }) });
  await f.admit("RESTRICTED_WORK FAKE_HOLD");
  const turn = await eventually(() => f.records().find((r) => r.person && String(r.text).includes("RESTRICTED_WORK")), "the person's turn did not start");
  assert.match(turn.token, /^blr_/);
  const reply = (i: number) => f.h.fetch(`/api/bots/${f.bot.id}/telegram/reply`, { method: "POST", headers: { authorization: `Bearer ${turn.token}` }, body: JSON.stringify({ text: `Example private reply ${i}` }) });
  for (let i = 0; i < 12; i++) assert.ok((await reply(i)).ok, `reply ${i + 1}`);
  const thirteenth = await reply(12);
  assert.equal(thirteenth.ok, false);
  assert.match(JSON.stringify(await thirteenth.json()), /as many replies as it may/);
  // and no general change at all
  assert.equal((await f.h.fetch(`/api/bots/${f.bot.id}/memory`, { method: "PUT", headers: { authorization: `Bearer ${turn.token}` }, body: JSON.stringify({ text: "Example note" }) })).status, 403);
  writeFileSync(join(f.root, "release"), "1");
  await f.idle();
});
