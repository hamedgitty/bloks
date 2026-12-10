// What an owner's instruction to set up hearing cannot carry across:
// Remove, a restore, a restart or a crash, a delivery that repeats, a
// Telegram reply that cannot show it came after them, and the owner's
// device or Telegram pairing ending before the grant is saved. Each refusal is
// followed by a fresh complete instruction after the same boundary, which
// succeeds, so a refusal here is the boundary's and not a broken path.
// Every case counts the requests that reach the provider and reads the
// saved grant back from config.json.
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { controlledChain, type ChainTurn } from "./helpers/agent-chain.ts";
import { telegramStub, waitFor } from "./helpers/telegram-native.ts";

const linux = { skip: process.platform !== "linux", timeout: 180_000 };
const BOT_TOKEN = "12345:TEST_ONLY_TOKEN";
const OWNER_CHAT = 10101;
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function world(t: TestContext, opts: { telegram?: boolean; crashAfterGrant?: boolean } = {}) {
  let checks = 0;
  let holdNext = false;
  // a held check answers when a test releases it, or never: its server
  // goes before it could
  const held: ServerResponse[] = [];
  const provider = createServer((_req, res) => {
    checks++;
    if (holdNext) { holdNext = false; held.push(res); return; }
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = opts.telegram ? await telegramStub(t) : undefined;
  const arm = join(tmpdir(), `bloks-crash-arm-${randomBytes(6).toString("hex")}`);
  t.after(() => rmSync(arm, { force: true }));
  const token = randomBytes(24).toString("hex");
  const laptopToken = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const laptop = { id: "laptop", name: "Owner laptop", hash: createHash("sha256").update(laptopToken).digest("hex"), pairedAt: 1 };
  const preloads = [new URL("./helpers/telegram-fetch.mjs", import.meta.url).href];
  if (opts.crashAfterGrant) preloads.push(new URL("./helpers/crash-after-grant.mjs", import.meta.url).href);
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device, laptop] } }, {
    NODE_OPTIONS: preloads.map((url) => `--import=${url}`).join(" "),
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    ...(tg ? { BLOKS_TEST_TELEGRAM_URL: tg.url } : {}),
    ...(opts.crashAfterGrant ? { BLOKS_TEST_CRASH_AFTER_GRANT: arm } : {}),
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  let paired = { id: 0 };
  if (tg) {
    const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: BOT_TOKEN, enabled: true, botId: bot.id, pair: true }) });
    tg.say(pair.pairing);
    paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
    await pause(100);
  }
  const w = {
    f, tg: tg!, bot, file, instruction, token, laptopToken, arm, paired,
    checks: () => checks,
    holdNextCheck: () => { holdNext = true; },
    checkHeld: () => held.length > 0,
    releaseCheck: () => { for (const res of held.splice(0)) res.writeHead(200).end("{}"); },
    /** The grant as saved in config.json, the record Settings shows. */
    saved: () => JSON.parse(readFileSync(join(f.home, ".bloks/config.json"), "utf8"))?.speech?.hearingKey,
    engine: async () => (await f.h.json("/api/config")).speech?.hearing?.engine,
    remove: async () => (await f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token })).status,
    async setup(turn: ChainTurn, body: unknown = {}) {
      const res = await f.agent(turn, "/api/agent/hearing/setup", body);
      return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, any> };
    },
    async granted(turn: ChainTurn, expectedChecks: number) {
      const done = await w.setup(turn);
      assert.equal(done.status, 200, JSON.stringify(done.body));
      assert.equal(done.body.ok, true, JSON.stringify(done.body));
      assert.equal(checks, expectedChecks);
      assert.equal(await w.engine(), "openai");
      const grant = w.saved();
      assert.equal(grant?.source, "path");
      assert.equal(grant?.path, file);
      return grant;
    },
    /** Each turn the agent has open, finished, until none is left. A
     * message queued behind one starts the next as this one ends. */
    async settle() {
      for (let round = 0; round < 6; round++) {
        const seen = f.turns().length;
        await waitFor(async () => {
          for (const turn of f.turns()) writeFileSync(join(f.home, `finish-${turn.pid}`), "");
          const { bots } = await f.h.json("/api/bots?messages=0");
          return bots.find((b: any) => b.id === bot.id)?.busy ? null : true;
        }, "the agent stayed busy");
        await pause(500);
        if (f.turns().length === seen) return;
      }
    },
    // ── the app ──
    epoch: async () => (await f.h.json("/api/config")).speech.instructionEpoch as string,
    async post(marker: string, as = token) {
      const res = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token: as, body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
      assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res.body));
    },
    async sendApp(marker: string, as = token) {
      const n = f.turns().length;
      await w.post(marker, as);
      return f.turnAfter(n);
    },
    /** The owner's request at the computer, carried out by the agent: a
     * prompt on a card in Bloks, answered from a paired device. */
    async appOffer() {
      const turn = await f.begin(bot, "Set up voice transcription");
      const asked = await w.setup(turn, { file });
      assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
      await f.finish(turn, bot);
      return asked.body.offer.id as string;
    },
    approve: (id: string, as: string) => f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: as, body: JSON.stringify({ source: "path", id }) }),
    unpairDevice: async (id: string) => (await f.h.fetch(`/api/pair/devices/${id}`, { method: "DELETE" })).status,
    /** A prompt's state as its card in Bloks shows it. */
    async offerState(id: string) {
      return (await f.messages(bot)).find((m: any) => m.card?.hearingOffer?.id === id)?.card.hearingOffer.state as string | undefined;
    },
    // ── Telegram ──
    target: (id: number, fromBot = true) => ({ message_id: id, chat: { id: OWNER_CHAT, type: "private" }, from: fromBot ? { id: 12345, is_bot: true } : { id: OWNER_CHAT, is_bot: false, first_name: "Sam" }, text: fromBot ? "Complete" : "Hello" }),
    /** The owner's complete instruction as a native reply to `id`. */
    async reply(id: number, fromBot = true) {
      const n = f.turns().length;
      tg!.say(instruction, BOT_TOKEN, OWNER_CHAT, w.target(id, fromBot));
      return f.turnAfter(n);
    },
    /** A bot reply Telegram confirmed, sent after message `id`. */
    async confirmedAfter(id: number) {
      const found = await waitFor(() => tg!.sent().find((call) => call.id > id && call.body.text === "Complete"), "no confirmed bot reply");
      await pause(100);
      return found;
    },
    /** An ordinary exchange, so the bot has a current confirmed message. */
    async freshTarget(after: number) {
      const n = f.turns().length;
      tg!.say("Hello");
      const turn = await f.turnAfter(n);
      await f.finish(turn, bot);
      return w.confirmedAfter(after);
    },
    /** The owner's standalone request on Telegram, carried out by the
     * agent: a prompt with Approve and Decline in their private chat. */
    async telegramOffer() {
      const seen = tg!.sent().length;
      const n = f.turns().length;
      tg!.say("Set up voice transcription");
      const turn = await f.turnAfter(n);
      const asked = await w.setup(turn, { file });
      assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
      const card = await waitFor(() => tg!.sent().slice(seen).find((m) => String(m.body.text).startsWith("Set up OpenAI transcription with a key file?")) ?? null, "no owner prompt on Telegram");
      await f.finish(turn, bot);
      return { id: asked.body.offer.id as string, card: card.id as number, approve: card.body.reply_markup.inline_keyboard[0][0].callback_data as string };
    },
    /** Unpaired in Settings: the owner is forgotten, on a new connection. */
    async unpairTelegram() {
      await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ botId: bot.id, unpair: true }) });
    },
    async pairTelegram() {
      const seen = tg!.sent().length;
      const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ botId: bot.id, pair: true }) });
      tg!.say(pair.pairing);
      const done = await waitFor(() => tg!.sent().slice(seen).find((call) => String(call.body.text).startsWith("Paired.")) ?? null, "Telegram did not pair again");
      await pause(100);
      return done;
    },
    async holdPolls() {
      tg!.state.holdToken = BOT_TOKEN;
      await waitFor(() => tg!.state.heldPolls.length > 0 || null, "Telegram poll was not held");
    },
    releasePolls() {
      tg!.state.holdToken = "";
      for (const release of tg!.state.heldPolls.splice(0)) release();
    },
  };
  return w;
}

test("a bot message Telegram confirms only after Remove cannot carry the owner's reply across it", linux, async (t) => {
  const w = await world(t, { telegram: true });
  const n = w.f.turns().length;
  w.tg.say("Hello");
  const hello = await w.f.turnAfter(n);
  // its reply leaves before Remove and Telegram confirms it after
  w.tg.state.answer = (call) => call.method === "sendMessage" && call.body.text === "Complete" ? "hold" : undefined;
  writeFileSync(join(w.f.home, `finish-${hello.pid}`), "");
  await waitFor(() => w.tg.state.heldReplies.length > 0 || null, "the bot's reply was not sent");
  const late = w.tg.sent().at(-1)!;
  assert.equal(late.body.text, "Complete");
  assert.equal(await w.remove(), 200);
  w.tg.state.answer = undefined;
  for (const release of w.tg.state.heldReplies.splice(0)) release();
  await w.f.finish(hello, w.bot);
  await pause(100);
  const stale = await w.reply(late.id);
  const refused = await w.setup(stale);
  assert.equal(refused.status, 200, JSON.stringify(refused.body));
  assert.equal(refused.body.waiting, true, "a reply target confirmed after Remove needs fresh approval");
  assert.equal(w.checks(), 0);
  assert.equal(w.saved(), undefined);
  // after the same Remove, a reply to a message confirmed after it grants once
  await w.f.finish(stale, w.bot);
  const fresh = await w.confirmedAfter(late.id);
  await w.granted(await w.reply(fresh.id), 1);
});

for (const shape of ["unthreaded, with a higher message id than any seen", "a reply to a bot message confirmed before Remove"] as const) {
  test(`an owner message sent before Remove and first fetched after it needs fresh consent: ${shape}`, linux, async (t) => {
    const w = await world(t, { telegram: true });
    const before = await w.freshTarget(w.paired.id);
    await w.holdPolls();
    const n = w.f.turns().length;
    if (shape.startsWith("unthreaded")) {
      w.tg.say(w.instruction);
      w.tg.state.updates.at(-1).message.message_id = 1_000_000;
    } else {
      w.tg.say(w.instruction, BOT_TOKEN, OWNER_CHAT, w.target(before.id));
    }
    assert.equal(await w.remove(), 200);
    w.releasePolls();
    const turn = await w.f.turnAfter(n);
    const refused = await w.setup(turn);
    assert.equal(refused.status, 200, JSON.stringify(refused.body));
    assert.equal(refused.body.waiting, true);
    assert.equal(w.checks(), 0);
    assert.equal(w.saved(), undefined);
    await w.f.finish(turn, w.bot);
    const fresh = await w.confirmedAfter(before.id);
    await w.granted(await w.reply(fresh.id), 1);
  });
}

test("a reply to an unknown high message id or to the owner's own message needs fresh consent", linux, async (t) => {
  const w = await world(t, { telegram: true });
  const unknown = await w.reply(1_000_000);
  const first = await w.setup(unknown);
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(first.body.waiting, true, "a message id the bot never sent proves nothing");
  assert.equal(w.checks(), 0);
  const ownId = w.tg.state.updates.at(-1).message.message_id;
  await w.f.finish(unknown, w.bot);
  const confirmed = await w.confirmedAfter(w.paired.id);
  const own = await w.reply(ownId, false);
  const second = await w.setup(own);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.equal(second.body.waiting, true, "a reply to the owner's own message proves nothing");
  assert.equal(w.checks(), 0);
  assert.equal(w.saved(), undefined);
  await w.f.finish(own, w.bot);
  const fresh = await w.confirmedAfter(confirmed.id);
  await w.granted(await w.reply(fresh.id), 1);
});

// An owner message said while a turn runs waits, and the answer goes back
// to it through its held return address (server/telegram-returns.ts) as
// well as to the message that started the turn, in either order. Every
// answer Telegram confirmed after the owner's last words is a reply
// target: the first and the last, each in a world of its own.
for (const which of ["first", "last"] as const) {
  test(`an answer sent after a waiting Telegram message can be the target of a granting reply: the ${which}`, linux, async (t) => {
    const w = await world(t, { telegram: true });
    // two messages in one poll: the first starts a turn, the second waits
    await w.holdPolls();
    const n = w.f.turns().length;
    w.tg.say("Hello");
    w.tg.say("And one more thing");
    w.releasePolls();
    await w.f.turnAfter(n);
    const lane = async () => {
      const body = await w.f.h.json(`/api/bots/${w.bot.id}/messages?thread=${encodeURIComponent(w.bot.threadId)}`);
      return (Array.isArray(body) ? body : body.messages) as any[];
    };
    await waitFor(async () => (await lane()).find((m) => m.text === "And one more thing" && m.queued) ?? null, "the second message did not wait");
    await w.settle();
    await waitFor(async () => (await lane()).find((m) => m.text === "And one more thing" && m.telegramReply?.state === "sent") ?? null, "the waiting message was not answered on return");
    const answers = await waitFor(() => {
      const sent = w.tg.sent().filter((call) => call.body.text === "Complete");
      return sent.length >= 2 ? sent : null;
    }, "both answers were not sent");
    await pause(100);
    await w.granted(await w.reply((which === "first" ? answers[0] : answers.at(-1)!).id), 1);
  });
}

test("a Telegram instruction delivered twice grants at most once and reads the key once", linux, async (t) => {
  const w = await world(t, { telegram: true });
  const target = await w.freshTarget(w.paired.id);
  // the same update twice in one answer, before anything is applied
  await w.holdPolls();
  const n = w.f.turns().length;
  w.tg.say(w.instruction, BOT_TOKEN, OWNER_CHAT, w.target(target.id));
  w.tg.state.updates.push(structuredClone(w.tg.state.updates.at(-1)));
  w.releasePolls();
  const turn = await w.f.turnAfter(n);
  // the second copy is newer owner input, so the first can no longer grant
  const doubled = await w.setup(turn);
  assert.equal(doubled.status, 409, JSON.stringify(doubled.body));
  assert.equal(w.checks(), 0);
  assert.equal(w.saved(), undefined);
  await w.settle();
  const fresh = await w.confirmedAfter(target.id);
  const grantTurn = await w.reply(fresh.id);
  const grant = await w.granted(grantTurn, 1);
  const delivered = structuredClone(w.tg.state.updates.at(-1));
  await w.f.finish(grantTurn, w.bot);
  // the granting message once more, after it was carried out
  const m = w.f.turns().length;
  w.tg.state.updates.push({ ...delivered, update_id: w.tg.state.next++ });
  // taken as new words whose reply target is no longer current
  const repeated = await w.setup(await w.f.turnAfter(m));
  assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
  assert.equal(repeated.body.waiting, true, JSON.stringify(repeated.body));
  assert.equal(w.checks(), 1, "a repeated delivery is not checked again");
  assert.deepEqual(w.saved(), grant, "nor granted again");
});

test("an app instruction sent twice grants at most once and reads the key once", linux, async (t) => {
  const w = await world(t);
  const epoch = await w.epoch();
  const first = await w.sendApp(epoch);
  // the same send again, as a client retry makes it
  await w.post(epoch);
  const owners = async () => {
    const body = await w.f.h.json(`/api/bots/${w.bot.id}/messages?thread=${encodeURIComponent(w.bot.threadId)}`);
    return (Array.isArray(body) ? body : body.messages).filter((m: any) => m.role === "user" && m.text === w.instruction);
  };
  const both = await waitFor(async () => { const list = await owners(); return list.length === 2 ? list : null; }, "both sends were not stored");
  for (const message of both) {
    const refused = await w.setup(first, { id: message.id });
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
  }
  assert.equal(w.checks(), 0);
  assert.equal(w.saved(), undefined);
  await w.settle();
  const freshEpoch = await w.epoch();
  const fresh = await w.sendApp(freshEpoch);
  const grant = await w.granted(fresh, 1);
  await w.f.finish(fresh, w.bot);
  // the granting send repeated by the client after it was carried out
  const retry = await w.sendApp(freshEpoch);
  const repeated = await w.setup(retry);
  assert.equal(repeated.status, 409, JSON.stringify(repeated.body));
  assert.equal(w.checks(), 1);
  assert.deepEqual(w.saved(), grant);
});

for (const channel of ["app", "telegram"] as const) {
  test(`a crash after the key check began and before the grant was saved leaves no grant (${channel})`, linux, async (t) => {
    const w = await world(t, { telegram: channel === "telegram" });
    const target = channel === "telegram" ? await w.freshTarget(w.paired.id) : undefined;
    w.holdNextCheck();
    const turn = channel === "app" ? await w.sendApp(await w.epoch()) : await w.reply(target!.id);
    const pending = w.setup(turn).then(() => "answered", () => "dropped");
    await waitFor(() => w.checks() === 1 || null, "the key check did not start");
    const n = w.f.turns().length;
    await w.f.h.crash();
    await w.f.restart();
    assert.equal(await pending, "dropped");
    assert.equal(w.saved(), undefined);
    assert.notEqual(await w.engine(), "openai");
    // the cut-off turn is picked up, and the agent tries the same words again
    const pickup = await w.f.turnAfter(n);
    const retry = await w.setup(pickup);
    assert.equal(retry.status, 409, JSON.stringify(retry.body));
    assert.equal(w.checks(), 1);
    assert.equal(w.saved(), undefined);
    await w.f.finish(pickup, w.bot);
    // a fresh complete instruction after the same restart
    const fresh = channel === "app" ? await w.sendApp(await w.epoch()) : await w.reply((await w.freshTarget(target!.id)).id);
    await w.granted(fresh, 2);
  });

  test(`a crash after the grant was saved and before the reply keeps one grant and checks once (${channel})`, linux, async (t) => {
    const w = await world(t, { telegram: channel === "telegram", crashAfterGrant: true });
    const target = channel === "telegram" ? await w.freshTarget(w.paired.id) : undefined;
    const turn = channel === "app" ? await w.sendApp(await w.epoch()) : await w.reply(target!.id);
    writeFileSync(w.arm, "");
    const n = w.f.turns().length;
    assert.equal(await w.setup(turn).then(() => "answered", () => "dropped"), "dropped");
    assert.equal(existsSync(w.arm), false, "the server did not die at the save");
    await w.f.restart();
    const grant = w.saved();
    assert.equal(grant?.source, "path");
    assert.equal(grant?.path, w.file);
    assert.equal(w.checks(), 1);
    const pickup = await w.f.turnAfter(n);
    const retry = await w.setup(pickup);
    assert.equal(retry.status, 409, JSON.stringify(retry.body));
    assert.equal(w.checks(), 1);
    assert.deepEqual(w.saved(), grant);
    await w.f.finish(pickup, w.bot);
    // a fresh complete instruction finds the saved grant: no second check
    const fresh = channel === "app" ? await w.sendApp(await w.epoch()) : await w.reply((await w.freshTarget(target!.id)).id);
    const kept = await w.granted(fresh, 1);
    assert.deepEqual(kept, grant);
  });
}

test("an app instruction composed before a restore cannot grant after it, and a fresh one can", { ...linux, timeout: 240_000 }, async (t) => {
  const w = await world(t);
  const passphrase = "synthetic-backup-passphrase";
  const backup = (await w.f.h.json("/api/backups", { method: "POST", body: JSON.stringify({ passphrase }) })).backup;
  const before = await w.epoch();
  const started = await w.f.h.fetch(`/api/backups/${backup.name}/restore`, { method: "POST", body: JSON.stringify({ passphrase, drainSeconds: 0 }) });
  assert.equal(started.status, 202, await started.clone().text());
  await waitFor(() => existsSync(join(w.f.home, ".bloks.restore-pending.json")) || null, "the built-in restore was not staged");
  await w.f.restart();
  const old = await w.sendApp(before);
  const refused = await w.setup(old);
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(w.checks(), 0);
  assert.equal(w.saved(), undefined);
  await w.f.finish(old, w.bot);
  await w.granted(await w.sendApp(await w.epoch()), 1);
});

// The owner's go-ahead is checked again before the key file is read and
// before the grant is saved: an Approve from a device unpaired, or a
// Telegram chat unpaired, while the tap was acknowledged or the key
// checked, saves nothing. Each is followed by the same owner granting
// after the same change, from a device or chat that is still theirs.

test("an app Approve whose device is unpaired while the key is checked saves nothing, and another device's Approve grants", linux, async (t) => {
  const w = await world(t);
  const offer = await w.appOffer();
  w.holdNextCheck();
  const pending = w.approve(offer, w.token);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  assert.equal(await w.unpairDevice("phone"), 200);
  w.releaseCheck();
  const refused = await pending;
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(w.checks(), 1);
  assert.equal(w.saved(), undefined);
  assert.notEqual(await w.engine(), "openai");
  assert.equal(await w.offerState(offer), "failed");
  const again = await w.appOffer();
  const approved = await w.approve(again, w.laptopToken);
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(w.checks(), 2);
  assert.equal(await w.engine(), "openai");
  assert.equal(w.saved()?.path, w.file);
});

for (const when of ["the tap is acknowledged", "the key is checked"] as const) {
  test(`a Telegram Approve whose pairing ends while ${when} saves nothing, and one after pairing again grants`, linux, async (t) => {
    const w = await world(t, { telegram: true });
    const offer = await w.telegramOffer();
    if (when === "the tap is acknowledged") w.tg.state.holdPressAnswers = true;
    else w.holdNextCheck();
    w.tg.press(offer.card, offer.approve);
    if (when === "the tap is acknowledged") await waitFor(() => w.tg.state.pressAnswers.length > 0 || null, "the tap was not acknowledged");
    else await waitFor(() => w.checkHeld() || null, "the key check did not start");
    await w.unpairTelegram();
    w.tg.state.holdPressAnswers = false;
    for (const release of w.tg.state.pressAnswers.splice(0)) release();
    w.releaseCheck();
    await waitFor(async () => (await w.offerState(offer.id)) === "failed" || null, "the approval did not end");
    const read = when === "the tap is acknowledged" ? 0 : 1;
    assert.equal(w.checks(), read, "nothing is read once the pairing ended");
    assert.equal(w.saved(), undefined);
    assert.notEqual(await w.engine(), "openai");
    await w.pairTelegram();
    const again = await w.telegramOffer();
    w.tg.press(again.card, again.approve);
    await waitFor(async () => (await w.engine()) === "openai" || null, "the Approve after pairing again did not grant");
    assert.equal(w.checks(), read + 1);
    assert.equal(w.saved()?.path, w.file);
  });
}

test("a direct app instruction whose device is unpaired while the key is checked saves nothing, and one from another device grants", linux, async (t) => {
  const w = await world(t);
  w.holdNextCheck();
  const turn = await w.sendApp(await w.epoch());
  const pending = w.setup(turn);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  assert.equal(await w.unpairDevice("phone"), 200);
  w.releaseCheck();
  const refused = await pending;
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(w.checks(), 1);
  assert.equal(w.saved(), undefined);
  assert.notEqual(await w.engine(), "openai");
  await w.f.finish(turn, w.bot);
  await w.granted(await w.sendApp(await w.epoch(), w.laptopToken), 2);
});

test("a direct Telegram reply whose pairing ends while the key is checked saves nothing, and one after pairing again grants", linux, async (t) => {
  const w = await world(t, { telegram: true });
  const target = await w.freshTarget(w.paired.id);
  w.holdNextCheck();
  const turn = await w.reply(target.id);
  const pending = w.setup(turn);
  await waitFor(() => w.checkHeld() || null, "the key check did not start");
  await w.unpairTelegram();
  w.releaseCheck();
  const refused = await pending;
  assert.equal(refused.status, 409, JSON.stringify(refused.body));
  assert.equal(w.checks(), 1);
  assert.equal(w.saved(), undefined);
  assert.notEqual(await w.engine(), "openai");
  await w.settle();
  const paired = await w.pairTelegram();
  const fresh = await w.freshTarget(paired.id);
  await w.granted(await w.reply(fresh.id), 2);
});
