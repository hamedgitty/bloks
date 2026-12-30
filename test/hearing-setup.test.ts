import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { controlledChain } from "./helpers/agent-chain.ts";
import { STRANGER, telegramStub, waitFor } from "./helpers/telegram-native.ts";

test("owner-device approval alone activates the approved source, and changed bytes do not fall back", { skip: process.platform !== "linux" }, async (t) => {
  const requests: Array<{ path: string; authorization: string | undefined }> = [];
  const provider = createServer((req, res) => {
    requests.push({ path: req.url ?? "", authorization: req.headers.authorization });
    if (req.url === "/v1/models") return void res.writeHead(200).end("{}");
    if (req.url === "/v1/audio/transcriptions") return void res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "synthetic transcript" }));
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, { NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: url });
  const source = join(f.home, "fixture.env");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-hearing-key\n", { mode: 0o600 });
  const bot = await f.hire("Test agent");
  const turn = await f.begin(bot, "Set up voice transcription");
  const requested = await f.agent(turn, "/api/agent/hearing/setup", { file: source });
  const result = await requested.json();
  assert.equal(requested.status, 200, JSON.stringify(result));
  assert.equal(result.waiting, true);
  assert.equal(requests.length, 0, "the offer performs no provider check");
  const card = (await f.messages(bot)).find((m: any) => m.card?.hearingOffer);
  assert.ok(card, "the server presented an owner card");
  assert.ok(card.card.hearingOffer.text.includes(source));
  assert.equal((await f.agent(turn, "/api/speech/hearing-key", { offer: result.offer.id }, "PUT")).status, 403);
  assert.equal(requests.length, 0);
  const approve = await f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ offer: result.offer.id }) });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  assert.deepEqual(requests, [{ path: "/v1/models", authorization: "Bearer synthetic-hearing-key" }]);
  assert.equal(approve.body.offer.state, "approved");
  const { speech } = await f.h.json("/api/config");
  assert.equal(speech.hearing.engine, "openai");
  assert.ok(!speech.openai, "approving hearing turned on voices");
  assert.ok(!readFileSync(join(f.home, ".bloks", "config.json"), "utf8").includes("synthetic-hearing-key"));
  const agentView = await (await f.agent(turn, "/api/agent/settings?category=workspace.voices", undefined, "GET")).text();
  assert.ok(!agentView.includes("synthetic-hearing-key") && !agentView.includes(source));
  assert.ok(!agentView.includes(createHash("sha256").update("synthetic-hearing-key").digest("hex")));
  assert.ok(!f.h.logs().includes("synthetic-hearing-key"));
  const backup = (await f.h.json("/api/backups", { method: "POST", body: "{}" })).backup;
  const contents = execFileSync("/usr/bin/tar", ["-xOzf", join(f.home, ".bloks-backups", backup.name)], { maxBuffer: 20_000_000 });
  assert.ok(!contents.includes(Buffer.from("synthetic-hearing-key")), "a plain backup does not contain the key");
  assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ offer: result.offer.id }) })).status, 409, "a second tap does nothing");
  await f.finish(turn, bot);
  // the approved source, asked for again after another hearer was chosen,
  // is a new prompt: an earlier yes selects nothing by itself
  const whisper = await f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "whisper", whisperUrl: "http://127.0.0.1:9000" } }) });
  assert.equal(whisper.status, 200);
  const back = await f.begin(bot, "Set up openai voice transcription");
  const again = await (await f.agent(back, "/api/agent/hearing/setup", {})).json();
  assert.equal(again.waiting, true, JSON.stringify(again));
  assert.equal((await f.h.json("/api/config")).speech.hearing.choice, "whisper");
  assert.equal(requests.length, 1, "asking again sends nothing");
  await f.finish(back, bot);
  const explicit = await f.begin(bot, `Set up voice transcription using ${source}.other`);
  assert.equal((await f.agent(explicit, "/api/agent/hearing/setup", { file: source })).status, 409, "an owner-named source cannot silently become the agent's different path");
  assert.equal((await f.h.json("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "openai" } }) })).speech.hearing.engine, "openai");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-new-key\n", { mode: 0o600 });
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, null);
  assert.equal(requests.length, 1, "status on changed bytes sends nothing");
});

/** A server whose key check always succeeds, one owner phone and one
 * agent. `requests` is every key that reached the provider. */
async function world(t: TestContext, env: Record<string, string> = {}, preloads: string[] = []) {
  const requests: string[] = [];
  const provider = createServer((req, res) => {
    requests.push(`${req.url} ${req.headers.authorization}`);
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const imports = ["./helpers/telegram-fetch.mjs", ...preloads].map((p) => `--import=${new URL(p, import.meta.url).href}`).join(" ");
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: imports, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, ...env,
  });
  const bot = await f.hire("Test agent");
  return {
    f, bot, requests,
    /** The owner's words, and what the agent is told when it acts on them. */
    async ask(words: string, body: Record<string, unknown> = {}) {
      const turn = await f.begin(bot, words);
      const res = await f.agent(turn, "/api/agent/hearing/setup", body);
      const said = (await res.json()) as Record<string, any>;
      await f.finish(turn, bot);
      return { status: res.status, body: said };
    },
    approve: (id: string) => f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ offer: id }) }),
    cards: async () => (await f.messages(bot)).filter((m: any) => m.card?.hearingOffer).map((m: any) => m.card.hearingOffer),
    saved: () => JSON.parse(readFileSync(join(f.home, ".bloks", "config.json"), "utf8")).speech ?? {},
  };
}

test("where a key file cannot be read safely, the owner is not asked", async (t) => {
  const w = await world(t, {}, ["./helpers/no-procfs.mjs"]);
  const file = join(w.f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  for (const [words, body] of [["Set up voice messages", { file }], [`Set up voice messages using ${file}`, {}]] as const) {
    const asked = await w.ask(words, body);
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    assert.match(asked.body.error, /not available on this computer/);
  }
  assert.deepEqual(await w.cards(), []);
  assert.deepEqual(w.requests, []);
});

test("a file the owner did not write alone is never put to them, and one that changes after is not read", { skip: process.platform !== "linux" }, async (t) => {
  const w = await world(t);
  const file = join(w.f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  for (const mode of [0o620, 0o602]) {
    chmodSync(file, mode);
    const asked = await w.ask("Set up voice messages", { file });
    assert.equal(asked.status, 409, JSON.stringify(asked.body));
    assert.match(asked.body.error, /writable by nobody else/);
  }
  // root's, unless root runs this
  if (process.geteuid?.() !== 0) assert.equal((await w.ask("Set up voice messages", { file: "/etc/hosts" })).status, 409);
  assert.equal((await w.ask("Set up voice messages", { file: join(w.f.home, "nothing.env") })).status, 409);
  assert.deepEqual(await w.cards(), []);

  chmodSync(file, 0o600);
  const link = join(w.f.home, "link.env");
  symlinkSync(file, link);
  const asked = await w.ask("Set up voice messages", { file: link });
  assert.equal(asked.body.waiting, true, JSON.stringify(asked.body));
  const [card] = await w.cards();
  assert.equal(card.key.path, link);
  assert.equal(card.key.resolved, realpathSync(file), "the card says where the path leads");
  assert.ok(Math.abs(card.key.changedAt - Date.now()) < 60_000, "and when the file last changed");
  assert.ok(card.text.includes(realpathSync(file)));

  // another file under the same name, after the owner was shown the first
  writeFileSync(`${file}.new`, "OPENAI_API_KEY=somebody-elses\n", { mode: 0o600 });
  renameSync(`${file}.new`, file);
  const swapped = await w.approve(asked.body.offer.id);
  assert.equal(swapped.status, 409, JSON.stringify(swapped.body));
  assert.match(swapped.body.error, /not as it was when you were asked/);
  assert.deepEqual(w.requests, [], "nothing was sent");
  assert.equal(w.saved().hearingKey, undefined);

  // asked about as it is now, and approved
  const again = await w.ask("Set up voice messages", { file });
  assert.equal((await w.approve(again.body.offer.id)).status, 200);
  assert.equal((await w.f.h.json("/api/config")).speech.hearing.engine, "openai");
  // opened to others later: the same bytes are no longer the owner's alone
  chmodSync(file, 0o666);
  assert.equal((await w.f.h.json("/api/config")).speech.hearing.engine, null);
});

test("a key pasted in Settings after a file was approved is the one that hears", { skip: process.platform !== "linux" }, async (t) => {
  const w = await world(t);
  const file = join(w.f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  assert.equal((await w.approve((await w.ask("Set up voice messages", { file })).body.offer.id)).status, 200);
  assert.equal(w.saved().hearingKey.path, file);
  const pasted = await w.f.h.json("/api/config", { method: "PUT", body: JSON.stringify({ speech: { openaiKey: "synthetic-pasted" } }) });
  assert.equal(pasted.speech.hearing.openaiSource, "pasted");
  assert.equal(pasted.speech.hearingKey, undefined);
  assert.equal(w.saved().hearingKey, undefined);
  // and another setting saved later leaves an approval alone
  const offer = await w.ask(`Set up voice messages using ${file}`);
  assert.equal((await w.approve(offer.body.offer.id)).status, 200);
  await w.f.h.json("/api/config", { method: "PUT", body: JSON.stringify({ speech: { dictation: "hearer" } }) });
  assert.equal(w.saved().hearingKey.path, file);
});

for (const change of ["settings", "remove", "no", "restore"] as const) test(`${change} during validation prevents the older offer from committing`, { skip: process.platform !== "linux" }, async (t) => {
  let release: (() => void) | undefined;
  let checks = 0;
  const provider = createServer((req, res) => {
    if (req.url === "/v1/models") {
      checks++;
      release = () => { release = undefined; res.writeHead(200).end("{}"); };
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { release?.(); provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, { NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: url });
  const source = join(f.home, "fixture.env");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  const bot = await f.hire("Test agent");
  const backup = change === "restore" ? (await f.h.json("/api/backups", { method: "POST", body: "{}" })).backup : null;
  const turn = await f.begin(bot, "Set up voice transcription");
  const requested = await (await f.agent(turn, "/api/agent/hearing/setup", { file: source })).json();
  const pending = f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ offer: requested.offer.id }) });
  await waitFor(() => checks === 1 && release, "provider check did not start");
  if (change === "settings") {
    const changed = await f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "whisper", whisperUrl: "http://127.0.0.1:9000" } }) });
    assert.equal(changed.status, 200, await changed.clone().text());
  } else if (change === "remove") {
    const removed = await f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token });
    assert.equal(removed.status, 200);
  } else if (change === "no") {
    const refused = await f.h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "no" }) });
    assert.ok(refused.ok);
    await waitFor(async () => (await f.messages(bot)).some((m: any) => m.role === "user" && m.text === "no"), "the refusal was not saved");
  } else {
    const restore = await f.h.fetch(`/api/backups/${backup.name}/restore`, { method: "POST", body: JSON.stringify({ drainSeconds: 120 }) });
    assert.equal(restore.status, 202, await restore.clone().text());
  }
  release?.();
  const answer = await pending;
  assert.equal(answer.status, 409, JSON.stringify(answer.body));
  const speech = (await f.h.json("/api/config")).speech;
  if (change === "settings") assert.equal(speech.hearing.choice, "whisper");
  assert.equal(speech.hearingKey, undefined);
  if (change === "restore") assert.equal((await f.h.fetch("/api/backups/restore", { method: "DELETE" })).status, 200);
});

test("a Telegram instruction gets a server prompt that only its paired owner can approve", { skip: process.platform !== "linux" }, async (t) => {
  const requests: string[] = [];
  const provider = createServer((req, res) => {
    requests.push(req.url ?? "");
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const url = `http://127.0.0.1:${(provider.address() as AddressInfo).port}`;
  const f = await controlledChain(t, { brief: { enabled: false } }, { NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url, BLOKS_TEST_SPEECH_URL: url });
  const source = join(f.home, "fixture.env");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  await waitFor(() => tg.calls("sendMessage").some((c) => String(c.body.text).startsWith("Paired.")), "Telegram did not pair");
  const before = f.turns().length;
  tg.say("Set up voice transcription");
  const turn = await f.turnAfter(before);
  const response = await f.agent(turn, "/api/agent/hearing/setup", { file: source });
  const requested = await response.json();
  assert.equal(requested.waiting, true, JSON.stringify(requested));
  const first = await waitFor(() => tg.sent().find((m) => m.method === "sendMessage" && String(m.body.text).startsWith("Set up OpenAI transcription with a key file?")), "no owner prompt on Telegram");
  await f.finish(turn, bot);
  const next = f.turns().length;
  tg.say("Set up voice transcription");
  const secondTurn = await f.turnAfter(next);
  const second = await (await f.agent(secondTurn, "/api/agent/hearing/setup", { file: source })).json();
  assert.equal(second.waiting, true, JSON.stringify(second));
  const card = await waitFor(() => tg.sent().find((m) => m.id !== first.id && m.method === "sendMessage" && String(m.body.text).startsWith("Set up OpenAI transcription with a key file?")), "no replacement prompt on Telegram");
  assert.equal(card.body.text, first.body.text, "identical wording still represents a different offer");
  assert.ok(card.body.text.includes(source));
  const approve = card.body.reply_markup.inline_keyboard[0][0].callback_data;
  tg.say("yes");
  await waitFor(async () => (await f.messages(bot)).some((m: any) => m.role === "user" && m.text === "yes"), "typed yes was not recorded");
  assert.equal(requests.length, 0, "typed yes is not approval");
  tg.press(first.id, first.body.reply_markup.inline_keyboard[0][0].callback_data);
  tg.press(card.id + 1, approve);
  tg.press(card.id, approve, { from: STRANGER });
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(requests.length, 0, "a forwarded prompt or stranger cannot approve");
  tg.press(card.id, approve);
  await waitFor(() => requests.length === 1, "paired owner approval did not start validation");
  await waitFor(async () => (await f.h.json("/api/config")).speech.hearing.engine === "openai", "approval did not select hearing");
  assert.deepEqual(requests, ["/v1/models"]);
  tg.press(card.id, approve);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(requests.length, 1, "a stale tap cannot check again");
});

test("no candidate file access or provider call precedes consent, and a 403 activates nothing", { skip: process.platform !== "linux" }, async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hearing-audit-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "candidate.env");
  const audit = join(dir, "audit");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  let calls = 0;
  const provider = createServer((_req, res) => { calls++; res.writeHead(403).end(); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const trace = new URL("./helpers/hearing-read-audit.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload} --import=${trace}`,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    BLOKS_TEST_HEARING_WATCH: source, BLOKS_TEST_HEARING_AUDIT: audit,
  });
  const bot = await f.hire("Test agent");
  const unrelated = await f.begin(bot, "Read a file");
  const refused = await (await f.agent(unrelated, "/api/agent/hearing/setup", { file: source })).json();
  assert.equal(refused.ask, true);
  assert.equal(existsSync(audit), false);
  assert.equal(calls, 0);
  await f.finish(unrelated, bot);
  const turn = await f.begin(bot, "Set up voice transcription");
  const offer = await (await f.agent(turn, "/api/agent/hearing/setup", { file: source })).json();
  assert.equal(offer.waiting, true, JSON.stringify(offer));
  assert.equal(existsSync(audit), false, "the file was looked at, never opened");
  assert.equal(calls, 0);
  const answered = await f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ offer: offer.offer.id }) });
  assert.equal(answered.status, 502);
  assert.equal(calls, 1);
  assert.match(readFileSync(audit, "utf8"), /openSync/);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
});

test("two different approvals racing perform at most one validation and one commit", { skip: process.platform !== "linux" }, async (t) => {
  let release: (() => void) | undefined;
  let checks = 0;
  const provider = createServer((_req, res) => {
    checks++;
    release = () => { release = undefined; res.writeHead(200).end("{}"); };
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { release?.(); provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const firstFile = join(f.home, "first.env");
  const secondFile = join(f.home, "second.env");
  writeFileSync(firstFile, "OPENAI_API_KEY=synthetic-first\n", { mode: 0o600 });
  writeFileSync(secondFile, "OPENAI_API_KEY=synthetic-second\n", { mode: 0o600 });
  const firstBot = await f.hire("First");
  const secondBot = await f.hire("Second");
  const firstTurn = await f.begin(firstBot, "Set up voice transcription");
  const secondTurn = await f.begin(secondBot, "Set up voice transcription");
  const first = await (await f.agent(firstTurn, "/api/agent/hearing/setup", { file: firstFile })).json();
  const second = await (await f.agent(secondTurn, "/api/agent/hearing/setup", { file: secondFile })).json();
  const send = (id: string) => f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ offer: id }) });
  const pending = send(first.offer.id);
  await waitFor(() => checks === 1 && release, "first validation did not start");
  const other = await send(second.offer.id);
  assert.equal(other.status, 409, JSON.stringify(other.body));
  assert.equal(checks, 1);
  release?.();
  assert.equal((await pending).status, 200);
  const saved = JSON.parse(readFileSync(join(f.home, ".bloks", "config.json"), "utf8"));
  assert.equal(saved.speech.hearingKey.path, firstFile);
  assert.equal(checks, 1);
});

test("a request forwarded or quoted on Telegram is not the owner's, and the same words typed are", async (t) => {
  const tg = await telegramStub(t);
  const w = await world(t, { BLOKS_TEST_TELEGRAM_URL: tg.url });
  const pair = await w.f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: w.bot.id, pair: true }) });
  tg.say(pair.pairing);
  await waitFor(() => tg.calls("sendMessage").some((c) => String(c.body.text).startsWith("Paired.")), "Telegram did not pair");
  const words = "Set up voice messages";
  const over = [{ forward_origin: { type: "user", sender_user: { id: 5, is_bot: false, first_name: "Lee" } } }, { entities: [{ type: "blockquote", offset: 0, length: words.length }] }, {}];
  for (const extra of over) {
    const before = w.f.turns().length;
    tg.say(words);
    Object.assign(tg.state.updates.at(-1)!.message, extra);
    const turn = await w.f.turnAfter(before);
    const id = (await w.f.messages(w.bot)).filter((m: any) => m.role === "user").at(-1).id;
    const res = await w.f.agent(turn, "/api/agent/hearing/setup", { message: id });
    const said = JSON.stringify(await res.json());
    if (Object.keys(extra).length) {
      assert.equal(res.status, 403, said);
      assert.match(said, /forwarded or quoted/);
      assert.equal((await w.f.agent(turn, "/api/agent/hearing/setup", {})).status, 404, "nor is it taken as the newest of the owner's");
    } else assert.ok(![403, 404].includes(res.status), said);
    await w.f.finish(turn, w.bot);
  }
  assert.deepEqual(await w.cards(), []);
  assert.deepEqual(w.requests, []);
});

test("a failed Telegram delivery cannot become an approval", { skip: process.platform !== "linux" }, async (t) => {
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, { NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url });
  const source = join(f.home, "fixture.env");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n", { mode: 0o600 });
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  await waitFor(() => tg.calls("sendMessage").some((c) => String(c.body.text).startsWith("Paired.")), "Telegram did not pair");
  tg.state.answer = (c) => String(c.body.text).startsWith("Set up OpenAI transcription with a key file?") ? "refuse" : undefined;
  const before = f.turns().length;
  tg.say("Set up voice transcription");
  const turn = await f.turnAfter(before);
  const result = await (await f.agent(turn, "/api/agent/hearing/setup", { file: source })).json();
  assert.equal(result.waiting, true);
  assert.deepEqual(result.offer.shownIn, ["Bloks"]);
  assert.match(result.note, /could not be sent/);
  const attempted = tg.calls("sendMessage").find((c) => String(c.body.text).startsWith("Set up OpenAI transcription with a key file?"));
  assert.ok(attempted);
  tg.press(999, attempted.body.reply_markup.inline_keyboard[0][0].callback_data);
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
});
