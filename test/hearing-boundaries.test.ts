// What the owner's Approve cannot outlive: a crash, their device unpaired,
// or their Telegram pairing ending before the grant is saved. Each refusal
// is followed by the same owner approving after the same change, which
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
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  const bot = await f.hire("Test agent");
  let paired = { id: 0 };
  if (tg) {
    const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: BOT_TOKEN, enabled: true, botId: bot.id, pair: true }) });
    tg.say(pair.pairing);
    paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
    await pause(100);
  }
  const w = {
    f, tg: tg!, bot, file, token, laptopToken, arm, paired,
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
    // ── the app ──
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
  };
  return w;
}

test("a crash after the key check began and before the grant was saved leaves no grant", linux, async (t) => {
  const w = await world(t);
  const offer = await w.appOffer();
  w.holdNextCheck();
  const pending = w.approve(offer, w.token).then(() => "answered", () => "dropped");
  await waitFor(() => w.checks() === 1 || null, "the key check did not start");
  await w.f.h.crash();
  await w.f.restart();
  assert.equal(await pending, "dropped");
  assert.equal(w.saved(), undefined);
  assert.notEqual(await w.engine(), "openai");
  // the prompt ended with the process, and a press on it says so
  assert.equal((await w.approve(offer, w.token)).status, 410);
  assert.equal(w.checks(), 1);
  assert.equal((await w.approve(await w.appOffer(), w.token)).status, 200);
  assert.equal(w.saved()?.path, w.file);
});

test("a crash after the grant was saved and before the reply keeps one grant and checks once", linux, async (t) => {
  const w = await world(t, { crashAfterGrant: true });
  const offer = await w.appOffer();
  writeFileSync(w.arm, "");
  assert.equal(await w.approve(offer, w.token).then(() => "answered", () => "dropped"), "dropped");
  assert.equal(existsSync(w.arm), false, "the server did not die at the save");
  await w.f.restart();
  const grant = w.saved();
  assert.equal(grant?.source, "path");
  assert.equal(grant?.path, w.file);
  assert.equal(await w.engine(), "openai");
  assert.equal((await w.approve(offer, w.token)).status, 410);
  assert.equal(w.checks(), 1);
  assert.deepEqual(w.saved(), grant);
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
