import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startRemoteProxy } from "../electron/remote.mjs";
import { LOCAL_KEY_FILE, LOCAL_KEY_HEADER } from "../server/local-key.ts";
import { controlledChain } from "./helpers/agent-chain.ts";
import { fakeOidc } from "./helpers/fake-oidc.ts";
import { sealedRelay } from "./helpers/sealed-relay.ts";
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
  writeFileSync(source, "OPENAI_API_KEY=synthetic-hearing-key\n");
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
  assert.equal((await f.agent(turn, "/api/speech/hearing-key", { source: "path", id: result.offer.id }, "PUT")).status, 403);
  assert.equal(requests.length, 0);
  const approve = await f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "path", id: result.offer.id }) });
  assert.equal(approve.status, 200, JSON.stringify(approve.body));
  assert.deepEqual(requests, [{ path: "/v1/models", authorization: "Bearer synthetic-hearing-key" }]);
  assert.equal(approve.body.offer.state, "approved");
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, "openai");
  assert.ok(!readFileSync(join(f.home, ".bloks", "config.json"), "utf8").includes("synthetic-hearing-key"));
  const agentView = await (await f.agent(turn, "/api/agent/settings?category=workspace.voices", undefined, "GET")).text();
  assert.ok(!agentView.includes("synthetic-hearing-key") && !agentView.includes(source));
  assert.ok(!agentView.includes(createHash("sha256").update("synthetic-hearing-key").digest("hex")));
  assert.ok(!f.h.logs().includes("synthetic-hearing-key"));
  const backup = (await f.h.json("/api/backups", { method: "POST", body: "{}" })).backup;
  const contents = execFileSync("/usr/bin/tar", ["-xOzf", join(f.home, ".bloks-backups", backup.name)], { maxBuffer: 20_000_000 });
  assert.ok(!contents.includes(Buffer.from("synthetic-hearing-key")), "a plain backup does not contain the key");
  assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "path", id: result.offer.id }) })).status, 409, "a second tap does nothing");
  await f.finish(turn, bot);
  const sendPaired = async (text: string) => {
    const n = f.turns().length;
    const instructionEpoch = (await f.h.json("/api/config")).speech.instructionEpoch;
    const sent = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text, instructionEpoch }) });
    assert.ok(sent.status >= 200 && sent.status < 300, JSON.stringify(sent.body));
    return f.turnAfter(n);
  };
  const explicit = await sendPaired(`Set up voice transcription using ${source}.other`);
  const mismatch = await (await f.agent(explicit, "/api/agent/hearing/setup", { file: source })).json();
  assert.equal(mismatch.pending, true, "an owner-named source cannot silently become the agent's different path");
  assert.equal(requests.length, 1);
  await f.finish(explicit, bot);
  const exact = await sendPaired(`Set up voice transcription using ${source}`);
  const sameSource = await (await f.agent(exact, "/api/agent/hearing/setup", { file: source })).json();
  assert.equal(sameSource.selected, "openai", JSON.stringify(sameSource));
  assert.equal(requests.length, 1, "the same named source reuses its existing grant");
  await f.finish(exact, bot);
  const whisper = await f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "whisper", whisperUrl: "http://127.0.0.1:9000" } }) });
  assert.equal(whisper.status, 200);
  const switchTurn = await sendPaired("Set up OpenAI voice transcription");
  const selected = await (await f.agent(switchTurn, "/api/agent/hearing/setup", {})).json();
  assert.equal(selected.selected, "openai", JSON.stringify(selected));
  assert.equal(requests.length, 1, "reuse does not ask the provider again");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-new-key\n");
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, null);
  assert.equal(requests.length, 1, "status on changed bytes sends nothing");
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
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n");
  const bot = await f.hire("Test agent");
  const backup = change === "restore" ? (await f.h.json("/api/backups", { method: "POST", body: "{}" })).backup : null;
  const turn = await f.begin(bot, "Set up voice transcription");
  const requested = await (await f.agent(turn, "/api/agent/hearing/setup", { file: source })).json();
  const pending = f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "path", id: requested.offer.id }) });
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
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n");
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
  const dir = mkdtempSync(join(tmpdir(), "hearing-audit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const source = join(dir, "candidate.env");
  const audit = join(dir, "audit");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n");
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
  assert.equal(existsSync(audit), false);
  assert.equal(calls, 0);
  const answered = await f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "path", id: offer.offer.id }) });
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
  writeFileSync(firstFile, "OPENAI_API_KEY=synthetic-first\n");
  writeFileSync(secondFile, "OPENAI_API_KEY=synthetic-second\n");
  const firstBot = await f.hire("First");
  const secondBot = await f.hire("Second");
  const firstTurn = await f.begin(firstBot, "Set up voice transcription");
  const secondTurn = await f.begin(secondBot, "Set up voice transcription");
  const first = await (await f.agent(firstTurn, "/api/agent/hearing/setup", { file: firstFile })).json();
  const second = await (await f.agent(secondTurn, "/api/agent/hearing/setup", { file: secondFile })).json();
  const send = (id: string) => f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "path", id }) });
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

test("a failed Telegram delivery cannot become an approval", { skip: process.platform !== "linux" }, async (t) => {
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, { NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url });
  const source = join(f.home, "fixture.env");
  writeFileSync(source, "OPENAI_API_KEY=synthetic-key\n");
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

test("a complete authenticated app instruction grants once and old inputs cannot undo Remove", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const epoch = (await f.h.json("/api/config")).speech.instructionEpoch;
  const send = async (marker: string) => {
    const n = f.turns().length;
    const res = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
    assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res.body));
    return f.turnAfter(n);
  };
  const refusal = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: "No", instructionEpoch: epoch }) });
  assert.ok(refusal.status >= 200 && refusal.status < 300, JSON.stringify(refusal.body));
  const refusalTurn = await f.turnAfter(0);
  await f.finish(refusalTurn, bot);
  const beforeRefusal = await send(epoch);
  assert.equal((await f.agent(beforeRefusal, "/api/agent/hearing/setup", {})).status, 409, "an old app outbox entry cannot overtake a newer refusal");
  assert.equal(checks, 0);
  await f.finish(beforeRefusal, bot);
  const afterRefusal = (await f.h.json("/api/config")).speech.instructionEpoch;
  const unused = await send(afterRefusal);
  assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token })).status, 200);
  assert.equal((await f.agent(unused, "/api/agent/hearing/setup", {})).status, 409, "a never-applied instruction admitted before Remove cannot grant");
  assert.equal(checks, 0);
  await f.finish(unused, bot);
  const firstEpoch = (await f.h.json("/api/config")).speech.instructionEpoch;
  const first = await send(firstEpoch);
  const done = await f.agent(first, "/api/agent/hearing/setup", {});
  assert.equal(done.status, 200, await done.clone().text());
  assert.equal((await done.json()).ok, true);
  assert.equal(checks, 1);
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, "openai");
  assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token })).status, 200);
  assert.equal((await f.agent(first, "/api/agent/hearing/setup", {})).status, 200, "a repeat may report the earlier result but cannot reapply it");
  assert.equal(checks, 1);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
  await f.finish(first, bot);
  const stale = await send(firstEpoch);
  assert.equal((await f.agent(stale, "/api/agent/hearing/setup", {})).status, 409, "a replayed pre-Remove client marker cannot grant");
  assert.equal(checks, 1);
  await f.finish(stale, bot);
  const nextEpoch = (await f.h.json("/api/config")).speech.instructionEpoch;
  assert.notEqual(nextEpoch, firstEpoch);
  const fresh = await send(nextEpoch);
  assert.equal((await f.agent(fresh, "/api/agent/hearing/setup", {})).status, 200);
  assert.equal(checks, 2);
});

for (const change of ["remove", "newer refusal", "Telegram refusal", "device removal", "settings", "saved key", "restore"] as const) test(`a direct app grant cannot commit after ${change} during validation`, { skip: process.platform !== "linux" }, async (t) => {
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
  const tg = change === "Telegram refusal" ? await telegramStub(t) : undefined;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    ...(tg ? { BLOKS_TEST_TELEGRAM_URL: tg.url } : {}),
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  if (tg) {
    const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
    tg.say(pair.pairing);
    await waitFor(() => tg.calls("sendMessage").some((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  }
  const backup = change === "restore" ? (await f.h.json("/api/backups", { method: "POST", body: "{}" })).backup : null;
  const marker = (await f.h.json("/api/config")).speech.instructionEpoch;
  const sent = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
  assert.ok(sent.status >= 200 && sent.status < 300, JSON.stringify(sent.body));
  const turn = await f.turnAfter(0);
  const applying = f.agent(turn, "/api/agent/hearing/setup", {});
  await waitFor(() => checks === 1 && release, "direct provider check did not start");
  if (change === "remove") {
    assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token })).status, 200);
  } else if (change === "newer refusal") {
    const later = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: "Do not set up hearing", instructionEpoch: marker, delivery: "wait" }) });
    assert.ok(later.status >= 200 && later.status < 300, JSON.stringify(later.body));
  } else if (change === "Telegram refusal") {
    const before = (await f.h.json("/api/config")).speech.instructionEpoch;
    tg!.say("no");
    await waitFor(async () => (await f.h.json("/api/config")).speech.instructionEpoch !== before, "Telegram refusal did not reach authenticated admission");
  } else if (change === "device removal") {
    assert.equal((await f.h.fetch("/api/pair/devices/phone", { method: "DELETE" })).status, 200);
  } else if (change === "settings") {
    assert.equal((await f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "whisper", whisperUrl: "http://127.0.0.1:9000" } }) })).status, 200);
  } else if (change === "saved key") {
    assert.equal((await f.h.fetch("/api/config", { method: "PUT", body: JSON.stringify({ speech: { openaiKey: "other-synthetic-key" } }) })).status, 200);
  } else {
    assert.equal((await f.h.fetch(`/api/backups/${backup.name}/restore`, { method: "POST", body: JSON.stringify({ drainSeconds: 120 }) })).status, 202);
  }
  release?.();
  const response = await applying;
  assert.equal(response.status, 409, await response.clone().text());
  const speech = (await f.h.json("/api/config")).speech;
  assert.equal(speech.hearingKey, undefined);
  if (change === "settings") assert.equal(speech.hearing.choice, "whisper");
  if (change === "saved key") assert.equal(speech.openai, true);
  if (change === "restore") {
    assert.equal((await f.h.fetch("/api/backups/restore", { method: "DELETE" })).status, 200);
    await f.finish(turn, bot);
    const n = f.turns().length;
    const stale = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
    assert.ok(stale.status >= 200 && stale.status < 300, JSON.stringify(stale.body));
    const replayed = await f.turnAfter(n);
    assert.equal((await f.agent(replayed, "/api/agent/hearing/setup", {})).status, 409, "cancelling a restore cannot revive an older app outbox entry");
    assert.equal(checks, 1);
  }
});

test("a private Telegram reply to a current confirmed bot message authorizes a fresh first grant and a post-Remove grant", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  const paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const target = (id: number) => ({ message_id: id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Previous bot reply" });
  const annotations = [{ type: "bot_command", offset: instruction.indexOf(file), length: "/tmp".length }, { type: "url", offset: instruction.indexOf("https://api.openai.com"), length: "https://api.openai.com".length }];
  tg.say(instruction);
  const unordered = await f.turnAfter(0);
  const unorderedResult = await f.agent(unordered, "/api/agent/hearing/setup", {});
  assert.equal(unorderedResult.status, 200);
  assert.equal((await unorderedResult.json()).waiting, true, "an unthreaded event needs a fresh owner approval");
  assert.equal(checks, 0);
  await f.finish(unordered, bot);
  const afterUnordered = await waitFor(() => tg.sent().find((call) => call.id > paired.id && call.body.text === "Complete"), "the bot did not confirm a reply after the unordered event");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const firstN = f.turns().length;
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, target(afterUnordered.id), annotations);
  const first = await f.turnAfter(firstN);
  const result = await f.agent(first, "/api/agent/hearing/setup", {});
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal(checks, 1);
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, "openai");
  assert.equal((await f.h.fetchRemote("/api/speech/hearing-key", { method: "DELETE", token })).status, 200);
  await f.finish(first, bot);
  const freshTarget = await waitFor(() => tg.sent().find((call) => call.id > afterUnordered.id && call.body.text === "Complete"), "the bot did not confirm a reply after Remove");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const n = f.turns().length;
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, target(paired.id));
  const stale = await f.turnAfter(n);
  const staleResult = await f.agent(stale, "/api/agent/hearing/setup", {});
  assert.equal(staleResult.status, 200);
  assert.equal((await staleResult.json()).waiting, true, "an old reply target cannot reactivate hearing without fresh owner approval");
  assert.equal(checks, 1);
  await f.finish(stale, bot);
  const newestTarget = await waitFor(() => tg.sent().find((call) => call.id > freshTarget.id && call.body.text === "Complete"), "the bot did not confirm a reply to the stale instruction");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const next = f.turns().length;
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, target(newestTarget.id), annotations);
  const fresh = await f.turnAfter(next);
  const again = await f.agent(fresh, "/api/agent/hearing/setup", {});
  assert.equal(again.status, 200, await again.clone().text());
  assert.equal(checks, 2);
});

test("an observed Telegram edit during direct validation prevents commit", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  let release: (() => void) | undefined;
  const provider = createServer((_req, res) => {
    checks++;
    release = () => { release = undefined; res.writeHead(200).end("{}"); };
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { release?.(); provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  const paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  await new Promise((resolve) => setTimeout(resolve, 100));
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, { message_id: paired.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Paired" });
  const raw = tg.state.updates.at(-1).message;
  const turn = await f.turnAfter(0);
  const applying = f.agent(turn, "/api/agent/hearing/setup", {});
  await waitFor(() => checks === 1 && release, "direct Telegram provider check did not start");
  const before = (await f.h.json("/api/config")).speech.instructionEpoch;
  tg.state.updates.push({ update_id: tg.state.next++, edited_message: { ...raw, edit_date: 123, text: "No, do not set up hearing" } });
  await waitFor(async () => (await f.h.json("/api/config")).speech.instructionEpoch !== before, "the owner edit did not reach admission");
  release?.();
  assert.equal((await applying).status, 409);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
  assert.equal(f.turns().length, 1, "an edit is not delivered as a new message");
});

test("Telegram wrappers and unrecognized restrictions cannot become a grant or a generic approval", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  let marker = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  await new Promise((resolve) => setTimeout(resolve, 100));
  for (const variant of ["forwarded", "blockquote", "copied wrapper", "trailing cap", "explicit refusal"] as const) {
    const text = variant === "copied wrapper" ? `Someone wrote: ${instruction}` : variant === "trailing cap" ? `${instruction} Spend no more than $1.` : variant === "explicit refusal" ? "Do not set up hearing" : instruction;
    const message = {
      message_id: 1000 + tg.state.next, chat: { id: 10101, type: "private" }, from: { id: 10101, is_bot: false, first_name: "Sam" }, text,
      reply_to_message: { message_id: marker.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Prior reply" },
      ...(variant === "forwarded" ? { forward_origin: { type: "user" } } : {}),
      ...(variant === "blockquote" ? { entities: [{ type: "blockquote", offset: 0, length: text.length }] } : {}),
    };
    const n = f.turns().length;
    tg.state.updates.push({ update_id: tg.state.next++, message });
    const turn = await f.turnAfter(n);
    const answer = await f.agent(turn, "/api/agent/hearing/setup", {});
    const body = await answer.json();
    assert.notEqual(body.waiting, true, variant);
    if (variant === "explicit refusal") assert.equal(body.declined, true);
    assert.equal(checks, 0, variant);
    assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined, variant);
    const lastMarker = marker.id;
    await f.finish(turn, bot);
    marker = await waitFor(() => tg.sent().find((call) => call.id > lastMarker && call.body.text === "Complete"), `no bot reply after ${variant}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
});

test("a newer Telegram refusal in the same poll prevents the earlier instruction from reading a key", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  const paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  tg.state.holdToken = "12345:TEST_ONLY_TOKEN";
  await waitFor(() => tg.state.heldPolls.length > 0, "Telegram poll was not held");
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, { message_id: paired.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Paired" });
  tg.say("no");
  tg.state.holdToken = "";
  tg.state.heldPolls.shift()!();
  const turn = await f.turnAfter(0);
  const result = await f.agent(turn, "/api/agent/hearing/setup", {});
  assert.equal(result.status, 409);
  assert.equal(checks, 0);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
});

test("an owner update waiting at Telegram before restart cannot authorize after restart", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  const paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  tg.state.holdToken = "12345:TEST_ONLY_TOKEN";
  await waitFor(() => tg.state.heldPolls.length > 0, "Telegram poll was not held");
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, { message_id: paired.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Paired" });
  await f.restart(() => { tg.state.holdToken = ""; });
  const turn = await f.turnAfter(0);
  const answer = await f.agent(turn, "/api/agent/hearing/setup", {});
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).waiting, true, "the unproven old message needs fresh consent");
  assert.equal(checks, 0);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
  await f.finish(turn, bot);
  const freshMarker = await waitFor(() => tg.sent().find((call) => call.id > paired.id && call.body.text === "Complete"), "no confirmed bot reply after restart");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const n = f.turns().length;
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, { message_id: freshMarker.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Complete" });
  const fresh = await f.turnAfter(n);
  const granted = await f.agent(fresh, "/api/agent/hearing/setup", {});
  assert.equal(granted.status, 200, await granted.clone().text());
  assert.equal(checks, 1);
});

test("an owner update first fetched after built-in restore needs fresh consent", { skip: process.platform !== "linux", timeout: 120_000 }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const tg = await telegramStub(t);
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const pair = await f.h.json("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true }) });
  tg.say(pair.pairing);
  const paired = await waitFor(() => tg.sent().find((call) => String(call.body.text).startsWith("Paired.")), "Telegram did not pair");
  const passphrase = "synthetic-backup-passphrase";
  const backup = (await f.h.json("/api/backups", { method: "POST", body: JSON.stringify({ passphrase }) })).backup;
  tg.state.holdToken = "12345:TEST_ONLY_TOKEN";
  await waitFor(() => tg.state.heldPolls.length > 0, "Telegram poll was not held");
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, { message_id: paired.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Paired" });
  const started = await f.h.fetch(`/api/backups/${backup.name}/restore`, { method: "POST", body: JSON.stringify({ passphrase, drainSeconds: 0 }) });
  assert.equal(started.status, 202, await started.clone().text());
  await waitFor(() => existsSync(join(f.home, ".bloks.restore-pending.json")), "the built-in restore was not staged");
  await f.restart(() => { tg.state.holdToken = ""; });
  const turn = await f.turnAfter(0);
  const answer = await f.agent(turn, "/api/agent/hearing/setup", {});
  assert.equal(answer.status, 200);
  assert.equal((await answer.json()).waiting, true, "the restored offset cannot grant authority to the old update");
  assert.equal(checks, 0);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
  await f.finish(turn, bot);
  const freshMarker = await waitFor(() => tg.sent().find((call) => call.id > paired.id && call.body.text === "Complete"), "no confirmed bot reply after restore");
  await new Promise((resolve) => setTimeout(resolve, 100));
  const n = f.turns().length;
  tg.say(instruction, "12345:TEST_ONLY_TOKEN", 10101, { message_id: freshMarker.id, chat: { id: 10101, type: "private" }, from: { id: 12345, is_bot: true }, text: "Complete" });
  const fresh = await f.turnAfter(n);
  const granted = await f.agent(fresh, "/api/agent/hearing/setup", {});
  assert.equal(granted.status, 200, await granted.clone().text());
  assert.equal(checks, 1);
});

test("a paired owner can give a complete instruction through the real relay entry", { skip: process.platform !== "linux", timeout: 120_000 }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const relay = await sealedRelay();
  t.after(() => relay.stop());
  const token = randomBytes(24).toString("hex");
  const device = { id: "owner-device", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { devices: [device] }, relay: { enabled: true, url: relay.url, agentToken: "fixture-relay-agent", clientToken: "fixture-relay-client" } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`, BLOKS_LOOPBACK_ONLY: "1",
  });
  await relay.connection;
  const files = mkdtempSync(join(tmpdir(), "hearing-relay-ui-"));
  t.after(() => rmSync(files, { recursive: true, force: true }));
  writeFileSync(join(files, "index.html"), "<!doctype html><title>Fixture</title>");
  const app = await startRemoteProxy({ relayUrl: relay.url, relayToken: "fixture-relay-client", deviceId: device.id, deviceToken: token }, { staticDir: files });
  t.after(() => app.stop());
  const at = (path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${app.port}${path}`, { ...init, headers: { "content-type": "application/json" } });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const marker = (await (await at("/api/config")).json()).speech.instructionEpoch;
  const sent = await at(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
  assert.ok(sent.ok, await sent.clone().text());
  const turn = await f.turnAfter(0);
  const result = await f.agent(turn, "/api/agent/hearing/setup", {});
  assert.equal(result.status, 200, await result.clone().text());
  assert.equal(checks, 1);
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, "openai");
  assert.equal((await at("/api/speech/hearing-key", { method: "DELETE" })).status, 200);
  await f.finish(turn, bot);
  const beforeReplay = f.turns().length;
  const replay = await at(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
  assert.ok(replay.ok, await replay.clone().text());
  const replayed = await f.turnAfter(beforeReplay);
  assert.equal((await f.agent(replayed, "/api/agent/hearing/setup", {})).status, 409, "a relay retry cannot reuse a pre-Remove marker");
  assert.equal(checks, 1);
  await f.finish(replayed, bot);
  const current = (await (await at("/api/config")).json()).speech.instructionEpoch;
  const beforeFresh = f.turns().length;
  const sentFresh = await at(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: instruction, instructionEpoch: current }) });
  assert.ok(sentFresh.ok, await sentFresh.clone().text());
  const fresh = await f.turnAfter(beforeFresh);
  const granted = await f.agent(fresh, "/api/agent/hearing/setup", {});
  assert.equal(granted.status, 200, await granted.clone().text());
  assert.equal(checks, 2);
});

test("an app outbox entry captured before restart cannot activate a first grant", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  let heard = 0;
  const provider = createServer((req, res) => {
    if (req.url === "/v1/models") { checks++; res.writeHead(200).end("{}"); return; }
    if (req.url === "/v1/audio/transcriptions") { heard++; res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "synthetic transcript" })); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const oldMarker = (await f.h.json("/api/config")).speech.instructionEpoch;
  await f.restart();
  const send = async (instructionEpoch: string) => {
    const n = f.turns().length;
    const res = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: instruction, instructionEpoch }) });
    assert.ok(res.status >= 200 && res.status < 300, JSON.stringify(res.body));
    return f.turnAfter(n);
  };
  const replayed = await send(oldMarker);
  assert.equal((await f.agent(replayed, "/api/agent/hearing/setup", {})).status, 409);
  assert.equal(checks, 0);
  await f.finish(replayed, bot);
  const newMarker = (await f.h.json("/api/config")).speech.instructionEpoch;
  const fresh = await send(newMarker);
  const granted = await f.agent(fresh, "/api/agent/hearing/setup", {});
  assert.equal(granted.status, 200, await granted.clone().text());
  assert.equal(checks, 1);
  await f.finish(fresh, bot);
  await f.restart();
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, "openai", "a normal restart keeps a saved grant");
  const clip = await f.h.fetch("/api/speech/transcribe", { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1, 2, 3]) });
  assert.equal(clip.status, 200, await clip.clone().text());
  assert.equal(heard, 1);
  assert.equal(checks, 1, "restart did not repeat the provider check");
});

test("loopback and the shared local key cannot supply first-grant authority", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    BLOKS_LOCAL_KEY: "1", BLOKS_LOOPBACK_ONLY: "1",
  });
  const localKey = readFileSync(join(f.home, ".bloks", LOCAL_KEY_FILE), "utf8");
  const owner = (path: string, init: RequestInit = {}) => f.h.fetch(path, { ...init, headers: { ...init.headers, [LOCAL_KEY_HEADER]: localKey } });
  const made = await owner("/api/bots", { method: "POST", body: JSON.stringify({ name: "Test agent" }) });
  const bot = (await made.json()).bot;
  const configured = await owner(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "claude", model: "claude-sonnet-5" }, approvals: "full" }) });
  assert.equal(configured.status, 200);
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const marker = (await (await owner("/api/config")).json()).speech.instructionEpoch;
  const bare = await f.h.fetch(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
  assert.ok(bare.status >= 400, "bare loopback must not be accepted as the owner");
  const sent = await owner(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
  assert.ok(sent.ok, await sent.clone().text());
  const turn = await f.turnAfter(0);
  assert.equal((await f.agent(turn, "/api/agent/hearing/setup", {})).status, 409);
  assert.equal(checks, 0);
  assert.equal((await (await owner("/api/config")).json()).speech.hearingKey, undefined);
});

test("an ordinary local message cannot mint owner authority even when the local API accepts it", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const turn = await f.begin(bot, instruction);
  assert.equal((await f.agent(turn, "/api/agent/hearing/setup", {})).status, 409);
  assert.equal(checks, 0);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
});

test("an agent cannot mint owner authority by sending the same words internally", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  const provider = createServer((_req, res) => { checks++; res.writeHead(200).end("{}"); });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { provider.closeAllConnections(); provider.close(); });
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const sender = await f.hire("Sender");
  const receiver = await f.hire("Receiver");
  const first = await f.begin(sender, "Begin the example");
  const n = f.turns().length;
  const sent = await f.agent(first, `/api/bots/${receiver.id}/messages`, { text: instruction });
  assert.ok(sent.ok, await sent.clone().text());
  const turn = await f.turnAfter(n);
  const result = await f.agent(turn, "/api/agent/hearing/setup", {});
  assert.ok(result.status >= 400, await result.clone().text());
  assert.equal(checks, 0);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
});

test("two direct instructions racing perform at most one provider check and one commit", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  let release: (() => void) | undefined;
  const provider = createServer((_req, res) => { checks++; release = () => { release = undefined; res.writeHead(200).end("{}"); }; });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { release?.(); provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const a = await f.hire("First");
  const b = await f.hire("Second");
  const send = async (bot: { id: string }) => {
    const instructionEpoch = (await f.h.json("/api/config")).speech.instructionEpoch;
    const n = f.turns().length;
    const sent = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: instruction, instructionEpoch }) });
    assert.ok(sent.status >= 200 && sent.status < 300, JSON.stringify(sent.body));
    return f.turnAfter(n);
  };
  const first = await send(a);
  const applying = f.agent(first, "/api/agent/hearing/setup", {});
  await waitFor(() => checks === 1 && release, "the first validation did not start");
  const second = await send(b);
  assert.equal((await f.agent(second, "/api/agent/hearing/setup", {})).status, 409);
  assert.equal(checks, 1);
  release?.();
  assert.equal((await applying).status, 200);
  assert.equal((await f.h.json("/api/config")).speech.hearing.engine, "openai");
});

test("new owner input supersedes a button approval while it is being validated", { skip: process.platform !== "linux" }, async (t) => {
  let checks = 0;
  let release: (() => void) | undefined;
  const provider = createServer((_req, res) => { checks++; release = () => { release = undefined; res.writeHead(200).end("{}"); }; });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { release?.(); provider.closeAllConnections(); provider.close(); });
  const token = randomBytes(24).toString("hex");
  const device = { id: "phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false }, remote: { enabled: true, devices: [device] } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
  });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const turn = await f.begin(bot, "Set up voice transcription");
  const offer = await (await f.agent(turn, "/api/agent/hearing/setup", { file })).json();
  const applying = f.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "path", id: offer.offer.id }) });
  await waitFor(() => checks === 1 && release, "button approval did not start validation");
  const marker = (await f.h.json("/api/config")).speech.instructionEpoch;
  const newer = await f.h.fetchRemote(`/api/bots/${bot.id}/messages`, { method: "POST", token, body: JSON.stringify({ text: instruction, instructionEpoch: marker, delivery: "wait" }) });
  assert.ok(newer.status >= 200 && newer.status < 300, JSON.stringify(newer.body));
  release?.();
  assert.equal((await applying).status, 409);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
  assert.equal(checks, 1);
});

test("a signed-in web owner can grant, and signing out during validation prevents commit", { skip: process.platform !== "linux", timeout: 120_000 }, async (t) => {
  let checks = 0;
  let hold = false;
  let release: (() => void) | undefined;
  const provider = createServer((_req, res) => {
    checks++;
    if (hold) { release = () => { release = undefined; res.writeHead(200).end("{}"); }; return; }
    res.writeHead(200).end("{}");
  });
  await new Promise<void>((resolve) => provider.listen(0, "127.0.0.1", resolve));
  t.after(() => { release?.(); provider.closeAllConnections(); provider.close(); });
  const idp = await fakeOidc();
  t.after(() => idp.close());
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const port = (probe.address() as AddressInfo).port;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  const door = `http://127.0.0.1:${port}`;
  const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
  const f = await controlledChain(t, { brief: { enabled: false } }, {
    NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_SPEECH_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}`,
    BLOKS_WEB_URL: door, BLOKS_WEB_LISTEN: `127.0.0.1:${port}`, BLOKS_OIDC_ISSUER: idp.issuer,
    BLOKS_OIDC_CLIENT_ID: idp.clientId, BLOKS_OIDC_CLIENT_SECRET: idp.clientSecret, BLOKS_OIDC_OWNER: "owner-sub",
  });
  const token = randomBytes(32).toString("base64url");
  writeFileSync(join(f.home, ".bloks", "web-sign-in.json"), JSON.stringify({ links: [], sessions: [{
    hash: createHash("sha256").update(token).digest("hex"), personId: "owner", issuer: idp.issuer, subject: "owner-sub", createdAt: Date.now(), expiresAt: Date.now() + 600_000,
  }] }));
  await f.restart();
  const at = (path: string, init: RequestInit = {}) => fetch(`${door}${path}`, { ...init, headers: { "content-type": "application/json", origin: door, cookie: `bloks_session=${token}` } });
  const file = join(f.home, "key.env");
  writeFileSync(file, "OPENAI_API_KEY=synthetic-key\n");
  const instruction = `Set up OpenAI hearing using OPENAI_API_KEY in ${file}. You may read it and send it to https://api.openai.com to check it and transcribe my voice messages, calls, meetings and dictation. Bill the OpenAI project that owns that key.`;
  const bot = await f.hire("Test agent");
  const send = async (marker?: string) => {
    marker ??= (await (await at("/api/config")).json()).speech.instructionEpoch;
    const n = f.turns().length;
    const sent = await at(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: instruction, instructionEpoch: marker }) });
    assert.ok(sent.ok, await sent.clone().text());
    return f.turnAfter(n);
  };
  const originalMarker = (await (await at("/api/config")).json()).speech.instructionEpoch;
  const first = await send(originalMarker);
  const saved = await f.agent(first, "/api/agent/hearing/setup", {});
  assert.equal(saved.status, 200, await saved.clone().text());
  assert.equal(checks, 1);
  assert.equal((await at("/api/speech/hearing-key", { method: "DELETE" })).status, 200);
  await f.finish(first, bot);
  const replayed = await send(originalMarker);
  assert.equal((await f.agent(replayed, "/api/agent/hearing/setup", {})).status, 409, "a web outbox retry cannot reuse a pre-Remove marker");
  assert.equal(checks, 1);
  await f.finish(replayed, bot);
  hold = true;
  const second = await send();
  const applying = f.agent(second, "/api/agent/hearing/setup", {});
  await waitFor(() => checks === 2 && release, "the web owner's provider check did not start");
  assert.equal((await at("/auth/logout", { method: "POST", body: "{}" })).status, 200);
  release?.();
  assert.equal((await applying).status, 409);
  assert.equal((await f.h.json("/api/config")).speech.hearingKey, undefined);
  assert.equal((await at("/api/config")).status, 401);
});
