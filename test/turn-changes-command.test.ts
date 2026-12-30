// `/turnchanges`: the owner choosing twelve or twenty-four changes for a
// turn from a conversation of their own (GitHub 601), and every message
// that looks like it and must change nothing.
//
// The words and the choice between two times are read on their own first
// (server/turn-changes.ts). Then the real server, with controlled local
// engines and a loopback Telegram: from the window, a paired phone and the
// paired owner's private chat it saves the choice for the next turn, and
// from anybody or anywhere else the words are only words, or refused.
import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { JoinClient } from "../server/join-client.ts";
import { parseUpdates } from "../server/telegram.ts";
import { choiceTime, decideTurnChanges, readTurnChanges, turnChangesAt } from "../server/turn-changes.ts";
import { BLOKS_COMMANDS, matches, withBloksCommands } from "../src/lib/slashCommands.ts";
import { controlledChain, type ChainBot, type ChainTurn } from "./helpers/agent-chain.ts";
import { teamPlan } from "./helpers/team-plan.ts";
import { LEE, nap, personFixture, SAM, until } from "./helpers/telegram-person.ts";

type Chain = Awaited<ReturnType<typeof controlledChain>>;
type Person = Awaited<ReturnType<typeof personFixture>>;

// ── the words ──────────────────────────────────────────────────────────

test("only the command and one of the two numbers is a choice; whatever else starts with it is answered and changes nothing", () => {
  assert.deepEqual(readTurnChanges("/turnchanges 24"), { kind: "set", changes: 24 });
  assert.deepEqual(readTurnChanges("  /turnchanges  12\n"), { kind: "set", changes: 12 });
  assert.deepEqual(readTurnChanges("/turnchanges"), { kind: "show" });
  assert.deepEqual(readTurnChanges("/turnchanges "), { kind: "show" });
  for (const said of [
    "/turnchanges 13", "/turnchanges 0", "/turnchanges 36", "/turnchanges -24", "/turnchanges 24.0", "/turnchanges 024", "/turnchanges +24",
    "/turnchanges twenty-four", "/turnchanges 24 please", "/turnchanges 12 24", "/turnchanges\n24", "/turnchanges 24\n\n<attached-image path=\"/tmp/a.png\" />",
    "/turnchanges \u0662\u0664",
  ]) assert.deepEqual(readTurnChanges(said), { kind: "unclear" }, said);
  for (const said of [
    "24", "yes", "ok", "turnchanges 24", "Send /turnchanges 24", "> /turnchanges 24", "\"/turnchanges 24\"", "`/turnchanges 24`", "/turnchanges24",
    "/TurnChanges 24", "/turnchanges@PlanningBot 24", "/turnchange 24", "/goal 24", "set the changes in one turn to 24",
  ]) assert.equal(readTurnChanges(said), null, said);
});

test("a choice counts only when it is newer than the one saved, and a second delivery of the same one says nothing", () => {
  const set = (changes: number) => ({ kind: "set" as const, changes });
  // said to this server just now, whatever is saved
  assert.equal(decideTurnChanges(set(24), { now: 12, changedAt: 9e15 }).save, 24);
  assert.equal(decideTurnChanges(set(24), { now: 12, changedAt: 0, sentAt: 5_000 }).save, 24);
  assert.equal(decideTurnChanges(set(24), { now: 12, changedAt: 4_999, sentAt: 5_000 }).save, 24);
  // late: the person has chosen since, and is told which it is
  const late = decideTurnChanges(set(24), { now: 12, changedAt: 5_001, sentAt: 5_000 });
  assert.equal(late.save, undefined);
  assert.match(late.text, /^Nothing changed\. You chose 12 after sending this\./);
  // Telegram counts in seconds, so the same second is not newer
  assert.equal(decideTurnChanges(set(24), { now: 12, changedAt: 5_000, sentAt: 5_000 }).save, undefined);
  // the same message handed over twice
  assert.deepEqual(decideTurnChanges(set(24), { now: 24, changedAt: 5_000, sentAt: 5_000 }), { text: "" });
  // the saved answer names the limit and when it applies
  const saved = decideTurnChanges(set(24), { now: 12, changedAt: 0 }).text;
  assert.match(saved, /^Saved\. One turn of your agents can make 24 changes, from the next turn on\. A turn already running keeps/);
  // an agent that asks first: the way to Settings, and nothing saved
  const asks = decideTurnChanges(set(24), { now: 12, changedAt: 0, asks: "Planning" });
  assert.equal(asks.save, undefined);
  assert.match(asks.text, /^Nothing changed\. Planning asks you before acting, so choose this in Settings, Behaviour, Changes in one turn\./);
  assert.match(decideTurnChanges({ kind: "show" }, { now: 24, changedAt: 0 }).text, /can make 24 changes\. To change it, send \/turnchanges 12 or \/turnchanges 24/);
  assert.match(decideTurnChanges({ kind: "show" }, { now: 24, changedAt: 0, asks: "Planning" }).text, /To change it, open Settings, Behaviour/);
  for (const value of [undefined, null, "5", Number.NaN, Number.POSITIVE_INFINITY, -1, {}]) assert.equal(turnChangesAt(value), 0);
  assert.equal(turnChangesAt(5_000), 5_000);
  // Telegram's clock three seconds ahead of this one: chosen there, then
  // in Settings, then the first message again
  assert.equal(choiceTime(8_000, 6_000), 8_000);
  assert.equal(decideTurnChanges(set(24), { now: 12, changedAt: choiceTime(8_000, 6_000), sentAt: 8_000 }).save, undefined);
  assert.equal(choiceTime(undefined, 6_000), 6_000);
  assert.equal(choiceTime(5_000, 6_000), 6_000);
});

test("Telegram words count as typed only when they are a plain message of the sender's own", () => {
  const read = (message: Record<string, unknown>, kind = "message") => parseUpdates({ ok: true, result: [{
    update_id: 1, [kind]: { message_id: 1, date: 1_700_000_000, chat: { id: SAM, type: "private" }, from: { id: SAM, is_bot: false, first_name: "Sam" }, text: "/turnchanges 24", ...message },
  }] })[0]?.typedAt;
  assert.equal(read({}), 1_700_000_000_000);
  assert.equal(read({ entities: [{ type: "bot_command", offset: 0, length: 12 }] }), 1_700_000_000_000);
  const earlier = { message_id: 9, date: 1_600_000_000, chat: { id: SAM, type: "private" }, text: "Send /turnchanges 24" };
  for (const [what, over] of Object.entries({
    "a caption": { text: undefined, caption: "/turnchanges 24", photo: [{ file_id: "p", width: 1, height: 1 }] },
    "a forward": { forward_origin: { type: "user", date: 1 } },
    "a forward from an older Bot API": { forward_date: 1 },
    "a forward with a hidden name": { forward_sender_name: "Planning" },
    "a reply": { reply_to_message: earlier },
    "a reply with a quote": { reply_to_message: earlier, quote: { text: "/turnchanges 24", position: 5 } },
    "a reply to another chat": { external_reply: { origin: { type: "user", date: 1 } } },
    "words set as a quote": { entities: [{ type: "blockquote", offset: 0, length: 15 }] },
    "words set as a long quote": { entities: [{ type: "expandable_blockquote", offset: 0, length: 15 }] },
    "words from another bot": { via_bot: { id: 7, is_bot: true, first_name: "Inline" } },
    "words said as a chat": { sender_chat: { id: -1, type: "channel" } },
    "an edited message": { edit_date: 1_700_000_100 },
    "no date": { date: undefined },
  })) assert.equal(read(over), undefined, what);
  assert.equal(read({}, "edited_message"), undefined, "an edit");
});

test("the list offers /turnchanges only where the server says it works", () => {
  assert.deepEqual(withBloksCommands([], { setsTurnChanges: true }).map((c) => c.id), ["goal", "turnchanges"]);
  assert.deepEqual(withBloksCommands([], {}).map((c) => c.id), ["goal"]);
  assert.deepEqual(withBloksCommands([], undefined).map((c) => c.id), ["goal"]);
  assert.deepEqual(withBloksCommands([], { noGoals: true }).map((c) => c.id), []);
  const listed = withBloksCommands([], { setsTurnChanges: true });
  assert.deepEqual(matches(listed, "turn").map((c) => c.id), ["turnchanges"]);
  // read only as the first word, so offered only there
  assert.deepEqual(matches(listed, "turn", 8, false), []);
  assert.match(BLOKS_COMMANDS.find((c) => c.id === "turnchanges")!.description, /12 or 24/);
});

// ── in the app ─────────────────────────────────────────────────────────

const limitOf = async (f: { h: Chain["h"] }) => (await f.h.json("/api/config")).agents.turnChanges as number;
const send = (f: Chain, bot: { id: string }, text: string, more: Record<string, unknown> = {}) =>
  f.h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text, ...more }) });
const note = (f: Chain, turn: ChainTurn, bot: ChainBot, i: number) => f.agent(turn, `/api/bots/${bot.id}/memory`, { text: `Example note ${i}` }, "PUT");
async function makes(f: Chain, turn: ChainTurn, bot: ChainBot, changes: number, from = 0) {
  for (let i = from; i < changes; i++) assert.equal((await note(f, turn, bot, i)).status, 200, `change ${i + 1}`);
  assert.equal((await note(f, turn, bot, changes)).status, 429, `a change past ${changes} went through`);
}
const lanes = async (f: Chain, bot: { id: string }) => (await f.h.json("/api/bots")).bots.find((b: any) => b.id === bot.id).tasks as any[];

test("the owner chooses in a conversation: Bloks answers there, no engine hears it, the running turn keeps its limit and the next has the new one", async (t) => {
  const f = await controlledChain(t);
  const alpha = await f.hire("Alpha");
  assert.equal((await lanes(f, alpha))[0].setsTurnChanges, true);
  const running = await f.begin(alpha);
  for (let i = 0; i < 5; i++) assert.equal((await note(f, running, alpha, i)).status, 200);

  const heard = f.turns().length;
  const asked = await send(f, alpha, "/turnchanges");
  assert.equal(asked.status, 202);
  assert.equal((await asked.json()).turnChanges, 12);
  assert.match((await f.messages(alpha)).at(-1).text, /^One turn of your agents can make 12 changes\. To change it, send \/turnchanges 12 or \/turnchanges 24/);
  assert.equal(await limitOf(f), 12, "asking what it is changed it");

  const chose = await send(f, alpha, "/turnchanges 24");
  assert.equal(chose.status, 202);
  assert.equal((await chose.json()).turnChanges, 24);
  assert.equal(await limitOf(f), 24);
  const said = (await f.messages(alpha)).at(-1);
  // news rather than a warning, so a turn failing beside it cannot take
  // this line for the one about its failure
  assert.deepEqual([said.role, said.kind, said.event], ["bot", "notice", true]);
  assert.match(said.text, /^Saved\. One turn of your agents can make 24 changes, from the next turn on/);
  // the running turn: seven more of its twelve, and not one past them
  await makes(f, running, alpha, 12, 5);
  assert.equal(f.turns().length, heard, "an engine was started for the command");
  assert.equal((await f.messages(alpha)).some((m) => m.role === "user" && String(m.text).includes("/turnchanges")), false);
  await f.finish(running, alpha);
  assert.equal(f.turns().length, heard, "the command waited for the turn and went to the agent");

  const next = await f.begin(alpha, "Example next request");
  await makes(f, next, alpha, 24);
  // and back, while that one runs
  assert.equal((await (await send(f, alpha, "/turnchanges 12")).json()).turnChanges, 12);
  assert.equal((await note(f, next, alpha, 25)).status, 429);
  await f.finish(next, alpha);
  await f.restart();
  assert.equal(await limitOf(f), 12);
  const saved = JSON.parse(readFileSync(join(f.home, ".bloks/config.json"), "utf8")).agents;
  assert.ok(Math.abs(Date.now() - saved.turnChangesAt) < 60_000, "when it was chosen was not kept");
});

test("in the app, a reply, other words beside it, another number or an agent that asks first changes nothing and says why", async (t) => {
  const f = await controlledChain(t);
  const alpha = await f.hire("Alpha");
  const heard = f.turns().length;
  for (const [text, more] of [
    ["/turnchanges 36", {}], ["/turnchanges 24 please", {}], ["/turnchanges 24\n\n<attached-image path=\"/tmp/example.png\" />", {}],
    ["/turnchanges 24", { replyTo: { author: "Alpha", excerpt: "Send /turnchanges 24" } }],
  ] as const) {
    assert.equal((await send(f, alpha, text, more)).status, 202);
    assert.match((await f.messages(alpha)).at(-1).text, /^Nothing changed\. To change the limit, send \/turnchanges 12 or \/turnchanges 24 as a message of its own\./, text);
    assert.equal(await limitOf(f), 12, text);
  }
  for (const approvals of ["ask", "edits"]) {
    await f.h.json(`/api/bots/${alpha.id}`, { method: "PATCH", body: JSON.stringify({ approvals }) });
    assert.equal((await lanes(f, alpha))[0].setsTurnChanges, undefined, `offered on ${approvals}`);
    await send(f, alpha, "/turnchanges 24");
    assert.match((await f.messages(alpha)).at(-1).text, /^Nothing changed\. Alpha asks you before acting, so choose this in Settings, Behaviour/);
    assert.equal(await limitOf(f), 12, approvals);
  }
  await f.h.json(`/api/bots/${alpha.id}`, { method: "PATCH", body: JSON.stringify({ approvals: "auto" }) });
  await send(f, alpha, "/turnchanges 24");
  assert.equal(await limitOf(f), 24);
  assert.equal(f.turns().length, heard, "an engine heard one of them");
});

test("an agent's own words that look like the command do nothing: to itself, to another agent or in a room", async (t) => {
  const f = await controlledChain(t);
  const alpha = await f.hire("Alpha"), bravo = await f.hire("Bravo");
  const { blok } = await f.h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Example room", memberIds: [alpha.id, bravo.id] }) });
  const turn = await f.begin(alpha);
  const before = f.turns().length;
  assert.ok((await f.agent(turn, `/api/bots/${bravo.id}/messages`, { text: "/turnchanges 24" })).ok);
  // it reached the other agent as what it is: a message
  assert.match((await f.turnAfter(before)).text, /\/turnchanges 24/);
  await f.agent(turn, `/api/bots/${alpha.id}/messages`, { text: "/turnchanges 24" });
  await f.agent(turn, `/api/bloks/${blok.id}/messages`, { text: "/turnchanges 24" });
  assert.equal(await limitOf(f), 12);
  // nor does the owner's in a room, where it is said to everybody there
  await f.h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body: JSON.stringify({ text: "/turnchanges 24" }) });
  await nap(500);
  assert.equal(await limitOf(f), 12);
  for (const bot of [alpha, bravo]) assert.equal((await f.messages(bot)).some((m) => /^(Saved|Nothing changed)\./.test(m.text ?? "")), false);
});

test("a paired phone of the owner's may choose; a member, an admin and a Team conversation may not", async (t) => {
  const plan = await teamPlan();
  t.after(() => plan.close());
  const f = await controlledChain(t, { remote: { enabled: true }, profile: { name: "Owner" }, ...plan.config }, plan.env);
  const alpha = await f.hire("Alpha");
  const started = await f.h.json("/api/pair/start", { method: "POST" });
  const phone = (await f.h.fetchRemote("/api/pair/claim", { method: "POST", body: JSON.stringify({ code: started.code, device: "Example phone" }) })).body.token as string;
  assert.ok(phone);
  const fromPhone = await f.h.fetchRemote(`/api/bots/${alpha.id}/messages`, { method: "POST", token: phone, body: JSON.stringify({ text: "/turnchanges 24" }) });
  assert.equal(fromPhone.status, 202, JSON.stringify(fromPhone.body));
  assert.equal(await limitOf(f), 24);

  const lan = new URL(f.h.url).host;
  const joinAs = async (name: string, role: "admin" | "member") => {
    const made = await f.h.json("/api/workspace/invites", { method: "POST", body: JSON.stringify({ name, role }) });
    const client = new JoinClient(() => "http://127.0.0.1:9");
    const found = await client.lookup(`${made.invite.link.split("~", 1)[0]}~${lan}`) as any;
    await client.claim(found.session, { name });
    assert.equal((await f.h.fetch(`/api/workspace/requests/${made.invite.id}/approve`, { method: "POST" })).status, 200);
    return ((await client.status(found.session)) as any).credentials.deviceToken as string;
  };
  for (const role of ["admin", "member"] as const) {
    const token = await joinAs(role === "admin" ? "Morgan" : "Taylor", role);
    for (const lane of ["team", "private"]) {
      await f.h.fetchRemote(`/api/member/agents/${alpha.id}/${lane}/messages`, { method: "POST", token, body: JSON.stringify({ text: "/turnchanges 12" }) });
      assert.equal(await limitOf(f), 24, `${role}, ${lane}`);
    }
    // the owner's own door is closed to them, on the network and on this computer
    assert.notEqual((await f.h.fetchRemote(`/api/bots/${alpha.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: "/turnchanges 12" }) })).status, 202);
    const here = await f.h.fetch(`/api/bots/${alpha.id}/messages`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ text: "/turnchanges 12" }) });
    assert.equal(here.status, 403, `${role}, on this computer`);
    assert.equal(await limitOf(f), 24, role);
  }
  // the owner's words in the Team conversation: refused, and not posted there
  const team = await until(async () => (await lanes(f, alpha)).find((l) => l.team), "no Team conversation was opened");
  assert.equal(team.setsTurnChanges, undefined);
  const inTeam = await send(f, alpha, "/turnchanges 12", { taskId: team.id });
  assert.equal(inTeam.status, 409);
  assert.match((await inTeam.json()).error, /private conversation with one of your own agents/);
  assert.equal(await limitOf(f), 24);
  const seen = (await f.h.json(`/api/bots/${alpha.id}/messages?thread=${team.id}&limit=200`)).messages as any[];
  assert.equal(seen.filter((m) => m.text === "/turnchanges 12" && !m.from && !m.person && !m.personId && !m.author).length, 0);
});

// ── in Telegram ────────────────────────────────────────────────────────

const now = () => Math.floor(Date.now() / 1000);
const told = (f: Person, who = SAM) => f.sent(who).map((c) => String(c.body.text));
const heardBy = (f: Person, words: string) => f.records().some((r) => String(r.text ?? JSON.stringify(r.steered ?? "")).includes(words));
const waitTold = (f: Person, words: RegExp, n = 1) => until(() => told(f).filter((text) => words.test(text)).length >= n, `${words} was not said ${n} time(s): ${JSON.stringify(told(f))}`);
const choose = (f: Person, turnChanges: number) => f.ownerJson("/api/config", { method: "PUT", body: JSON.stringify({ agents: { turnChanges } }) });

test("the paired owner's private chat: answered by Bloks, before a waiting card and the running turn, and a late or repeated one never undoes a newer choice", async (t) => {
  const f = await personFixture(t, "claude");
  f.say("/turnchanges", SAM, { date: now() });
  await waitTold(f, /^One turn of your agents can make 12 changes\./);

  // while a turn runs: that turn hears nothing of it
  f.say("OWNER_WORK FAKE_HOLD", SAM, { date: now() });
  await until(() => existsSync(join(f.root, "held")), "the owner's turn did not start");
  const turn = f.records().find((r) => String(r.text).includes("OWNER_WORK"));
  const sentAt = now();
  f.say("/turnchanges 24", SAM, { date: sentAt });
  await waitTold(f, /^Saved\. One turn of your agents can make 24 changes, from the next turn on\./);
  assert.equal(await limitOf(f), 24);
  const change = (i: number) => f.h.fetch(`/api/bots/${f.bot.id}/memory`, { method: "PUT", headers: { authorization: `Bearer ${turn.token}` }, body: JSON.stringify({ text: `Example note ${i}` }) });
  for (let i = 0; i < 12; i++) assert.equal((await change(i)).status, 200, `change ${i + 1}`);
  assert.equal((await change(12)).status, 429, "the running turn got more");
  writeFileSync(join(f.root, "release"), "1");
  await f.idle();

  // the same message again, under a new update: nothing said, nothing done
  const answers = () => told(f).filter((text) => /^(Saved|Nothing changed|One turn)/.test(text)).length;
  assert.equal(answers(), 2);
  f.say("/turnchanges 24", SAM, { date: sentAt });
  await f.flushed();
  await nap(300);
  assert.equal(answers(), 2, "a second delivery was answered again");
  // chosen since, in Settings: the first message, late or twice, loses
  await choose(f, 12);
  f.say("/turnchanges 24", SAM, { date: sentAt });
  await waitTold(f, /^Nothing changed\. You chose 12 after sending this\./);
  f.say("/turnchanges 24", SAM, { date: sentAt - 3_600 });
  await waitTold(f, /^Nothing changed\. You chose 12 after sending this\./, 2);
  assert.equal(await limitOf(f), 12);
  // and that holds after a restart, since when it was chosen is saved
  await f.reboot();
  f.say("/turnchanges 24", SAM, { date: sentAt });
  await waitTold(f, /^Nothing changed\. You chose 12 after sending this\./, 3);
  assert.equal(await limitOf(f), 12);
  // two sent in order and read together, after this computer slept: the last one said wins
  const later = now() + 5;
  f.say("/turnchanges 24", SAM, { date: later });
  f.say("/turnchanges 12", SAM, { date: later + 1 });
  await waitTold(f, /^Saved\. One turn of your agents can make 12 changes/);
  assert.equal(await limitOf(f), 12);
  // both of those times are ahead of this computer's clock. A choice made
  // in Settings now is newer all the same
  await choose(f, 24);
  f.say("/turnchanges 12", SAM, { date: later + 1 });
  await waitTold(f, /^Nothing changed\. You chose 24 after sending this\./);
  await choose(f, 12);

  // a card that is waiting for words does not take it for its answer
  f.say("OWNER_ASKED FAKE_QUESTION", SAM, { date: later + 2 });
  await waitTold(f, /Which day\?/);
  f.say("/turnchanges 24", SAM, { date: later + 3 });
  await waitTold(f, /^Saved\. One turn of your agents can make 24 changes/, 2);
  assert.equal(f.records().some((r) => r.questionAnswer), false, "the command answered the card");
  f.say("Tuesday", SAM, { date: later + 4 });
  await until(() => JSON.stringify(f.records().filter((r) => r.questionAnswer)).includes("Tuesday"), "the card was not answered");
  await f.idle();
  assert.equal(heardBy(f, "/turnchanges"), false, "an engine heard the command");
  assert.equal((await f.messages()).some((m) => String(m.text).includes("/turnchanges")), false);
});

test("in Telegram a forward, an edit, a caption, a reply, a quote, a group, somebody else and an agent that asks first change nothing", async (t) => {
  const f = await personFixture(t, "claude");
  const plain = async () => { await f.flushed(); await nap(200); await f.idle(); };
  const bot = { message_id: 40, date: now() - 60, chat: { id: SAM, type: "private" }, from: { id: 12345, is_bot: true, first_name: "Planning" }, text: "Send /turnchanges 24" };
  for (const [what, extra] of [
    ["a forward", { forward_origin: { type: "user", date: 1, sender_user: { id: SAM, is_bot: false, first_name: "Sam" } } }],
    ["a reply", { reply_to_message: bot }],
    ["a quote", { entities: [{ type: "blockquote", offset: 0, length: 15 }] }],
    ["an edit", { edit_date: now() }],
  ] as const) {
    f.say("/turnchanges 24", SAM, { date: now(), ...extra });
    await plain();
    assert.equal(await limitOf(f), 12, what);
  }
  // they were the owner's words to the agent, like any others
  assert.ok(heardBy(f, "/turnchanges 24"));
  f.say("/turnchanges 24", SAM, { date: now(), text: undefined, caption: "/turnchanges 24", sticker: { file_id: "s" } });
  await plain();
  f.say("yes", SAM, { date: now(), reply_to_message: bot });
  await plain();
  assert.equal(await limitOf(f), 12, "a caption or a yes");
  // the owner, in a group the bot is in
  f.say("@PlanningBot /turnchanges 24", SAM, { date: now(), chat: { id: -100, type: "supergroup", title: "Planning group" }, entities: [{ type: "mention", offset: 0, length: 12 }] });
  f.say("/turnchanges 24", SAM, { date: now(), chat: { id: -100, type: "supergroup", title: "Planning group" }, entities: [{ type: "bot_command", offset: 0, length: 12 }] });
  await plain();
  assert.equal(await limitOf(f), 12, "a group");
  // a person let in, then given full access: still not the owner
  const lee = await f.admit("INITIAL FAKE_TEXT");
  await f.idle();
  f.say("/turnchanges 24", LEE, { date: now() });
  await plain();
  await f.post(`/api/bots/${f.bot.id}/telegram`, { personId: lee.id, action: "full" });
  f.say("/turnchanges 24", LEE, { date: now() });
  await plain();
  assert.equal(await limitOf(f), 12, "a person with full access");
  assert.equal([...told(f), ...told(f, LEE)].some((text) => /^(Saved|One turn of your agents)/.test(text)), false);
  // the owner themselves, with an agent that asks first, is sent to Settings
  await f.ownerJson(`/api/bots/${f.bot.id}`, { method: "PATCH", body: JSON.stringify({ approvals: "ask" }) });
  f.say("/turnchanges 24", SAM, { date: now() });
  await waitTold(f, /^Nothing changed\. Planning asks you before acting, so choose this in Settings, Behaviour, Changes in one turn\./);
  assert.equal(await limitOf(f), 12);
});
