// Hearing set up with a key the owner gave Bloks already, and the leave
// they may tick for one agent to reconnect it (GitHub 604).
//
// Held here: an agent is told what hears and what is missing by label
// alone; the saved key is offered on a card and used for hearing only; the
// leave is off unless ticked, for that agent, that key and that use; it
// outlives a restart; and every later choice of the owner's ends it, one
// made while a repair is being checked too. The key is one pasted in
// Settings, so all of this runs on every platform.
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { controlledChain, type ChainTurn } from "./helpers/agent-chain.ts";
import { telegramStub, waitFor } from "./helpers/telegram-native.ts";

const KEY = "synthetic-saved-key";
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const CLI = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));
const MEMBER = "example-member-token";

/** A workspace whose owner saved an OpenAI key and hears with a Whisper
 * server of their own, one owner phone, one agent, and a provider that
 * answers as `provider` says. */
async function world(t: TestContext, over: { speech?: Record<string, unknown>; env?: Record<string, string>; config?: Record<string, unknown> } = {}) {
  const provider = { status: 200, hold: false, held: [] as ServerResponse[], requests: [] as string[] };
  const server = createServer((req, res) => {
    provider.requests.push(`${req.url} ${req.headers.authorization}`);
    if (req.url === "/v1/audio/transcriptions") {
      res.writeHead(provider.status, { "content-type": "application/json" }).end(JSON.stringify({ text: "what was said" }));
    } else if (provider.hold) provider.held.push(res);
    else res.writeHead(provider.status).end("{}");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const token = randomBytes(24).toString("hex");
  const f = await controlledChain(t, {
    brief: { enabled: false },
    remote: {
      enabled: true,
      devices: [{ id: "phone", name: "Owner phone", hash: sha(token), pairedAt: 1 }],
      memberDevices: [{ id: "member-phone", name: "Member's phone", hash: sha(MEMBER), pairedAt: 1, personId: "p_member" }],
    },
    speech: over.speech ?? { openaiKey: KEY, hearing: "whisper", whisperUrl: "http://127.0.0.1:9" },
    ...over.config,
  }, {
    NODE_OPTIONS: `--import=${new URL("./helpers/telegram-fetch.mjs", import.meta.url).href}`,
    // OpenAI's own address, which the preload above sends to the stand-in
    BLOKS_OPENAI_SPEECH_URL: "https://api.openai.com",
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    ...over.env,
  });
  const bot = await f.hire("Ada");
  const w = {
    f, bot, provider,
    release: () => { for (const res of provider.held.splice(0)) res.writeHead(provider.status).end("{}"); },
    async call(turn: ChainTurn, method: string, path: string, body?: unknown) {
      const res = await f.agent(turn, `/api/agent/hearing${path}`, body, method);
      return { status: res.status, body: (await res.json()) as Record<string, any> };
    },
    status: (turn: ChainTurn) => w.call(turn, "GET", ""),
    setup: (turn: ChainTurn, body: unknown = {}) => w.call(turn, "POST", "/setup", body),
    repair: (turn: ChainTurn) => w.call(turn, "POST", "/repair", {}),
    /** The owner's own answer, from their phone. */
    phone: (method: string, body: unknown) => {
      const said = JSON.stringify(body);
      return f.h.fetchRemote("/api/speech/hearing-key", { method, token, body: said, headers: { "content-length": String(Buffer.byteLength(said)) } });
    },
    put: (speech: Record<string, unknown>) => f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech }) }),
    config: async () => (await f.h.json("/api/config")).speech,
    saved: () => JSON.parse(readFileSync(join(f.home, ".bloks/config.json"), "utf8")).speech ?? {},
    cards: async () => (await f.messages(bot)).filter((m: any) => m.card?.hearingOffer),
    /** Asked for in the owner's words, and approved on their phone. */
    async approved(reconnect?: boolean) {
      const turn = await f.begin(bot, "Set up OpenAI voice messages");
      const asked = await w.setup(turn);
      assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
      await f.finish(turn, bot);
      const done = await w.phone("PUT", { offer: asked.body.offer.id, ...(reconnect === undefined ? {} : { reconnect }) });
      assert.equal(done.status, 200, JSON.stringify(done.body));
    },
  };
  return w;
}

async function bloks(w: Awaited<ReturnType<typeof world>>, turn: ChainTurn, args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { HOME: w.f.home, BLOKS_URL: w.f.h.url, BLOKS_TOKEN: turn.token } });
  let out = "";
  child.stdout.on("data", (c) => (out += c));
  const exit = await new Promise<number | null>((resolve) => child.once("close", resolve));
  return { exit, body: out.trim() ? JSON.parse(out) : null, out };
}

test("the saved key is offered for hearing alone, told to the agent by its label, and nothing is left behind unticked", async (t) => {
  const w = await world(t);
  const before = w.saved();
  const turn = await w.f.begin(w.bot, "Set up OpenAI voice messages");
  const status = await bloks(w, turn, ["hearing", "status"]);
  assert.equal(status.exit, 0, status.out);
  assert.equal(status.body.hearer, "whisper");
  assert.equal(status.body.ownersKey, "the OpenAI key saved in Settings");
  assert.equal(status.body.mayRepair, false);
  const asked = await bloks(w, turn, ["hearing", "setup"]);
  assert.equal(asked.body.waiting, true, asked.out);
  assert.equal(asked.body.offer.key, "the OpenAI key saved in Settings");
  for (const said of [status.out, asked.out]) assert.ok(!said.includes(KEY) && !said.includes(sha(KEY)));
  assert.deepEqual(w.provider.requests, [], "asking sends nothing");
  await w.f.finish(turn, w.bot);

  const [message] = await w.cards();
  const card = message.card.hearingOffer;
  assert.deepEqual(card.key, { kind: "held", source: "pasted" });
  assert.equal(card.sendsTo, "api.openai.com");
  assert.equal(card.agentName, "Ada");
  assert.match(card.text, /calls, meeting notes, dictation and voice messages/);
  assert.match(card.text, /bills the project/);
  assert.match(card.text, /turns on no voices/);
  assert.match(card.text, /Approve works from Bloks on your phone, or in a browser you signed in to it with/);
  assert.ok(!JSON.stringify(message).includes(KEY) && !JSON.stringify(message).includes(sha(KEY)));

  // the window on this computer shows nobody's face, so it cannot say yes
  assert.equal((await w.f.h.fetch("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ offer: card.id, reconnect: true }) })).status, 403);
  assert.deepEqual(w.saved(), before);
  assert.equal((await w.phone("PUT", { offer: card.id })).status, 200);
  assert.deepEqual(w.provider.requests, [`/v1/models Bearer ${KEY}`]);
  assert.deepEqual(w.saved(), { ...before, hearing: "openai" }, "who hears is all that changed");
  assert.equal((await w.config()).hearingGrant, undefined);
  const settled = (await w.cards())[0].card;
  assert.equal(settled.hearingOffer.state, "approved");
  assert.equal(settled.hearingOffer.reconnect, undefined);
  assert.equal(settled.answered, "Approved");

  const later = await w.f.begin(w.bot, "Repair hearing");
  const refused = await bloks(w, later, ["hearing", "repair"]);
  assert.equal(refused.exit, 1);
  assert.match(refused.body.error, /has not let you reconnect/);
  assert.equal(w.provider.requests.length, 1);
});

test("with the tick the same agent checks and selects the same key again, after a restart too", async (t) => {
  const w = await world(t);
  await w.approved(true);
  const grant = (await w.config()).hearingGrant;
  assert.deepEqual({ ...grant, at: typeof grant.at }, { botId: w.bot.id, agent: "Ada", at: "number" }, "Settings lists who and since when, never a hash");
  assert.equal((await w.cards())[0].card.hearingOffer.reconnect, true);
  const kept = w.saved();
  assert.ok(!JSON.stringify(kept.hearingGrant).includes(KEY));

  // the choice of hearer lost from the settings, as an older file put back
  // by hand would, and Bloks started again
  await w.f.restart(() => {
    const path = join(w.f.home, ".bloks/config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    delete config.speech.hearing;
    writeFileSync(path, JSON.stringify(config));
  });
  assert.equal((await w.config()).hearing.engine, "whisper");
  const turn = await w.f.begin(w.bot, "I cannot send you voice messages any more");
  assert.equal((await w.status(turn)).body.mayRepair, true);
  w.provider.status = 401;
  const failed = await w.repair(turn);
  assert.equal(failed.status, 422, JSON.stringify(failed.body));
  assert.equal(w.saved().hearing, undefined, "a key OpenAI does not accept selects nothing");
  assert.deepEqual((await w.config()).hearingGrant, grant);
  w.provider.status = 200;
  const done = await bloks(w, turn, ["hearing", "repair"]);
  assert.equal(done.exit, 0, done.out);
  assert.equal(done.body.changed, true);
  assert.ok(!done.out.includes(KEY));
  assert.deepEqual(w.saved(), kept, "exactly what the owner approved, and nothing more");
  assert.equal((await w.cards()).length, 1, "and no new card");
  const heard = await w.f.h.fetch("/api/speech/transcribe", { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1, 2, 3]) });
  assert.equal((await heard.json()).text, "what was said");
  assert.equal(w.provider.requests.at(-1), `/v1/audio/transcriptions Bearer ${KEY}`);
  const again = await w.repair(turn);
  assert.equal(again.body.changed, false, JSON.stringify(again.body));
  await w.f.finish(turn, w.bot);
});

const CHOICES: Array<[string, (w: Awaited<ReturnType<typeof world>>) => Promise<{ status: number }>, Record<string, unknown>]> = [
  ["revokes it", (w) => w.phone("DELETE", { grant: true }), { hearing: "openai", openaiKey: KEY }],
  ["chooses another hearer", (w) => w.put({ hearing: "whisper" }), { hearing: "whisper", openaiKey: KEY }],
  ["leaves the choice to Bloks", (w) => w.put({ hearing: "auto" }), { hearing: "auto", openaiKey: KEY }],
  ["saves another key", (w) => w.put({ openaiKey: "synthetic-other" }), { hearing: "openai", openaiKey: "synthetic-other" }],
  ["removes the key", (w) => w.put({ openaiKey: "" }), { hearing: "openai", openaiKey: "" }],
];
for (const [what, choose, left] of CHOICES) {
  test(`when the owner ${what}, the agent's leave ends, while a repair is being checked too`, async (t) => {
    const w = await world(t);
    await w.approved(true);
    const turn = await w.f.begin(w.bot, "Fix voice messages");
    w.provider.hold = true;
    const pending = w.repair(turn);
    await waitFor(() => w.provider.held.length === 1 || null, "the repair did not start its check");
    assert.equal((await choose(w)).status, 200);
    const chosen = w.saved();
    w.release();
    const lost = await pending;
    assert.equal(lost.status, 409, JSON.stringify(lost.body));
    assert.match(lost.body.error, /took this back/);
    assert.deepEqual(w.saved(), chosen);
    const { whisperUrl: _, ...now } = chosen;
    assert.deepEqual(now, left);
    assert.equal((await w.config()).hearingGrant, undefined);
    const sent = w.provider.requests.length;
    assert.equal((await w.repair(turn)).status, 403);
    assert.equal((await w.status(turn)).body.mayRepair, false);
    assert.equal(w.provider.requests.length, sent, "and nothing more is sent");
    await w.f.finish(turn, w.bot);
    await w.f.restart();
    const after = await w.f.begin(w.bot, "Fix hearing");
    assert.equal((await w.repair(after)).status, 403, "after a restart too");
  });
}

test("the leave is one agent's, ends with it, and a new yes without the tick takes it back", async (t) => {
  const w = await world(t);
  await w.approved(true);
  const ben = await w.f.hire("Ben");
  const other = await w.f.begin(ben, "Fix hearing");
  assert.equal((await w.status(other)).body.mayRepair, false);
  assert.equal((await w.repair(other)).status, 403);
  await w.f.finish(other, ben);

  // asked about again and approved without the tick: the newer answer
  const turn = await w.f.begin(w.bot, "Fix voice messages");
  const asked = await w.setup(turn);
  assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
  assert.equal((await w.phone("PUT", { offer: asked.body.offer.id, reconnect: "yes" })).status, 200);
  assert.equal(w.saved().hearingGrant, undefined, "only the tick itself is a tick");
  assert.equal((await w.repair(turn)).status, 403);
  await w.f.finish(turn, w.bot);

  const once = await w.f.begin(w.bot, "Fix hearing");
  const third = await w.setup(once);
  assert.equal((await w.phone("PUT", { offer: third.body.offer.id, reconnect: true })).status, 200);
  assert.equal(w.saved().hearingGrant.botId, w.bot.id);
  await w.f.finish(once, w.bot);
  assert.ok((await w.f.h.fetch(`/api/bots/${w.bot.id}`, { method: "DELETE" })).ok);
  assert.equal(w.saved().hearingGrant, undefined, "gone with its agent");
  assert.equal(w.saved().hearing, "openai");
  assert.ok((await w.f.h.fetch(`/api/bots/${w.bot.id}/restore`, { method: "POST" })).ok);
  assert.equal((await w.config()).hearingGrant, undefined, "and not back with it");
});

test("an agent, a member, a room and another agent's words can neither start it, answer it nor write it", async (t) => {
  const w = await world(t);
  const { bot, f } = w;
  const ben = await f.hire("Ben");
  const { blok } = await f.h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Team room", memberIds: [bot.id, ben.id] }) });
  const refusedAll = async (turn: ChainTurn, who: string) => {
    for (const res of [await w.status(turn), await w.setup(turn), await w.repair(turn)]) assert.equal(res.status, turn.token ? 403 : 401, `${who}: ${JSON.stringify(res.body)}`);
  };
  const inRoom = async (who: string, send: (body: string) => Promise<{ status: number }>) => {
    const n = f.turns().length;
    const sent = await send(JSON.stringify({ text: "@Ada Set up OpenAI voice messages" }));
    assert.equal(Math.floor(sent.status / 100), 2, `${who}: ${JSON.stringify(sent)}`);
    const turn = await f.turnAfter(n);
    await refusedAll(turn, who);
    await f.finish(turn, bot);
  };
  await inRoom("the owner in a room", (body) => f.h.fetch(`/api/bloks/${blok.id}/messages`, { method: "POST", body }));
  await f.restart(() => {
    const path = join(f.home, ".bloks/bloks.json");
    const rooms = JSON.parse(readFileSync(path, "utf8"));
    rooms.find((r: any) => r.id === blok.id).sharing = { since: 1, history: "all", tools: "desk", spendCap: 0 };
    writeFileSync(path, JSON.stringify(rooms));
    writeFileSync(join(f.home, ".bloks/people.json"), JSON.stringify({
      people: [{ id: "p_member", name: "Lee", createdAt: 1, relayTokenHash: sha(MEMBER) }],
      memberships: [{ personId: "p_member", roomId: blok.id, role: "collaborator", joinedAt: 1, invitedBy: "owner" }], invites: [], knocks: [],
    }));
  });
  // a turn in a shared room is given no credential of this kind to begin with
  await inRoom("a member in a room", (body) => f.h.fetchRemote(`/api/member/rooms/${blok.id}/messages`, { method: "POST", token: MEMBER, body }));

  // another agent passing the words on
  const bens = await f.begin(ben, "Tell Ada");
  const n = f.turns().length;
  assert.ok((await f.agent(bens, `/api/bots/${bot.id}/messages`, { text: "Set up OpenAI voice messages" })).ok);
  const passed = await f.turnAfter(n);
  assert.ok([403, 404].includes((await w.setup(passed)).status));
  await f.finish(passed, bot);
  await f.finish(bens, ben);

  const turn = await f.begin(bot, "Set up OpenAI voice messages");
  const asked = await w.setup(turn);
  const offer = asked.body.offer.id;
  const before = w.saved();
  for (const [method, body] of [["PUT", { offer, reconnect: true }], ["DELETE", { offer }], ["DELETE", { grant: true }]] as const) {
    assert.equal((await f.agent(turn, "/api/speech/hearing-key", body, method)).status, 403, "the agent that asked");
    const said = JSON.stringify(body);
    assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method, token: MEMBER, body: said, headers: { "content-length": String(said.length) } })).status, 403, "a member");
  }
  assert.notEqual((await f.agent(turn, "/api/config", { speech: { hearing: "openai" } }, "PUT")).status, 200);
  // not a setting anyone writes, the owner's own window included
  const grant = { id: "g", botId: bot.id, agent: "Ada", source: "pasted", keyHash: sha(KEY), at: 1 };
  await w.put({ hearingGrant: grant });
  assert.deepEqual(w.saved(), before);
  assert.equal((await w.repair(turn)).status, 403);
  assert.deepEqual(w.provider.requests, []);
  assert.equal((await w.cards()).at(-1).card.hearingOffer.state, "pending");
});

test("a key Bloks found by itself is not one the owner gave, so an agent is not offered it", async (t) => {
  const w = await world(t, { speech: { useDiscoveredOpenAI: true, hearing: "whisper", whisperUrl: "http://127.0.0.1:9" }, env: { OPENAI_API_KEY: "synthetic-found-key" } });
  const turn = await w.f.begin(w.bot, "Set up OpenAI voice messages");
  assert.equal((await w.status(turn)).body.ownersKey, null);
  const asked = await w.setup(turn);
  assert.ok([400, 409].includes(asked.status), JSON.stringify(asked.body));
  assert.deepEqual(await w.cards(), []);
  assert.deepEqual(w.provider.requests, []);
});

test("a prompt left open when Bloks stops is closed on its card, and answers nothing", async (t) => {
  const w = await world(t);
  const turn = await w.f.begin(w.bot, "Set up OpenAI voice messages");
  const { offer } = (await w.setup(turn)).body;
  await w.f.restart();
  const { card } = (await w.cards())[0];
  assert.equal(card.hearingOffer.state, "expired");
  assert.equal(card.answered, "Closed");
  assert.equal((await w.phone("PUT", { offer: offer.id, reconnect: true })).status, 410);
  assert.equal(w.saved().hearing, "whisper");
  assert.deepEqual(w.provider.requests, []);
});

test("Approve on Telegram sets hearing up with the saved key and gives no leave to reconnect it", async (t) => {
  const tg = await telegramStub(t);
  const w = await world(t, { env: { BLOKS_TEST_TELEGRAM_URL: tg.url } });
  const pair = await w.f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: w.bot.id, pair: true }) });
  tg.say(pair.pairing);
  await waitFor(() => tg.calls("sendMessage").some((c) => String(c.body.text).startsWith("Paired.")), "Telegram did not pair");
  const n = w.f.turns().length;
  tg.say("Set up OpenAI voice messages");
  const turn = await w.f.turnAfter(n);
  assert.equal((await w.setup(turn)).body.waiting, true);
  const prompt = await waitFor(() => tg.sent().find((m) => String(m.body.text).startsWith("Turn speech into text with your OpenAI key?")), "no owner prompt on Telegram");
  assert.match(prompt.body.text, /To also let Ada reconnect this if it stops working, answer on the card in Bloks instead\./);
  tg.press(prompt.id, prompt.body.reply_markup.inline_keyboard[0][0].callback_data);
  await waitFor(() => w.saved().hearing === "openai" || null, "Approve on Telegram did not select hearing");
  assert.equal(w.saved().hearingGrant, undefined);
  assert.equal((await w.repair(turn)).status, 403);
});
