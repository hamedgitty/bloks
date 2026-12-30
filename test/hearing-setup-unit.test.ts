import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import fs, { chmodSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AppConfig } from "../server/config.ts";
import { checkSourcePath, checkWithOpenAI, endedByChoice, hearingBasis, HearingOffers, keyHash, OPENAI_ORIGIN, offerText, readHearingWords, standingGrant, type HearingGrant, type HearingOffer } from "../server/hearing-setup.ts";
import { keysFileSnapshot, ownKeyFile, ownKeyFileSnapshot } from "../server/keys-file.ts";
import { hear, hearer, nobodyHears, pathGrantKey, speechConfigured } from "../server/speech.ts";

test("the owner's words are read whole, or left to the agent to ask about", () => {
  const read = (text: string) => readHearingWords(text, "/home/me");
  const plain = { kind: "setup", openai: false, fix: false };
  for (const text of ["set up voice transcription", "Set up voice messages.", "Please turn on hearing", "enable my voice notes, please", "налаштуй голосові", "Увімкни транскрипцію, будь ласка", "set up hearing with the key file"]) {
    assert.deepEqual(read(text), plain, text);
  }
  assert.deepEqual(read("Set up OpenAI hearing"), { ...plain, openai: true });
  assert.deepEqual(read("set up voice messages with my OpenAI key"), { ...plain, openai: true });
  assert.deepEqual(read("Fix voice messages"), { ...plain, fix: true });
  assert.deepEqual(read("полагодь голосові"), { ...plain, fix: true });
  // the stop that ends the sentence is not part of the file's name
  for (const text of ["Set up hearing with /home/u/.env.", "set up hearing using the key in /home/u/.env", "налаштуй голосові з /home/u/.env."]) {
    assert.deepEqual(read(text), { ...plain, file: "/home/u/.env" }, text);
  }
  assert.deepEqual(read("set up hearing with ~/keys/openai.env"), { ...plain, file: "/home/me/keys/openai.env" });
  for (const text of [
    "", "yes", "if cheap set up voice transcription", "set up hearing for project X", "set up hearing using my work account", "налаштуй голосові з проєктом приклад",
    "set up hearing with a $5 limit", "set up only voice messages", "налаштуй тільки голосові", "set up voice transcription and voices", "can you set up voice transcription?",
    "set up voice messages?", '"set up voice messages"', "> set up voice messages", "Sam said set up voice messages", "set up voice messages with /home/u/.env and /home/u/b.env",
    "set up hearing with whisper", "set up voice messages tomorrow", "Forwarded: set up voice messages", `set up voice messages ${"x".repeat(400)}`,
  ]) assert.equal(read(text).kind, "unclear", text);
  for (const text of ["no", "Ні, дякую!", "Do not set up hearing", "don’t enable voice messages.", "Не налаштовуй голосові"]) assert.equal(read(text).kind, "no", text);
  assert.equal(read("Do not set up hearing until tomorrow").kind, "unclear");
});

test("the source is one exact path, and the prompt says where it leads and when it changed", () => {
  for (const value of ["relative", "/tmp/../secret", "/tmp//secret", "/tmp/key\nother", "/" + "a".repeat(513), "/tmp/\u2028key"]) {
    assert.equal(checkSourcePath(value).ok, false, value);
  }
  assert.deepEqual(checkSourcePath("/tmp/key file"), { ok: true, path: "/tmp/key file" });
  const shown = { resolved: "/tmp/key file", dev: 1, ino: 2, changedAt: Date.UTC(2026, 11, 3, 10, 12) };
  const offer = offerText({ agentName: "Test", base: OPENAI_ORIGIN, key: { kind: "path", path: "/tmp/key file", shown } });
  assert.ok(offer.includes("\n/tmp/key file\n"));
  assert.ok(!offer.includes("leads to"));
  assert.match(offer, /last changed on 2026-12-03 at 10:12 UTC/);
  assert.match(offer, /has not verified which OpenAI project/);
  assert.match(offer, /bills the project/);
  assert.ok(offer.includes(OPENAI_ORIGIN));
  assert.match(offerText({ agentName: "Test", base: OPENAI_ORIGIN, key: { kind: "path", path: "/tmp/link", shown } }), /\/tmp\/link\nThat path leads to:\n\/tmp\/key file\n/);
});

test("a key file is taken only as it was shown, from this account's own file, asked of the file that was opened", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-own-"));
  const euid = process.geteuid;
  try {
    const path = join(dir, "key");
    const other = join(dir, "other");
    writeFileSync(path, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
    writeFileSync(other, "OPENAI_API_KEY=fixture-two\n", { mode: 0o600 });
    const shown = ownKeyFile(path)!;
    assert.equal(ownKeyFileSnapshot(path, shown)?.key, "fixture-one");
    // somebody else's
    process.geteuid = () => euid!() + 1;
    assert.equal(ownKeyFile(path), null);
    assert.equal(ownKeyFileSnapshot(path), null);
    process.geteuid = euid;
    // opened to others once the path was looked at, before it was opened
    assert.equal(ownKeyFileSnapshot(path, undefined, () => chmodSync(path, 0o620)), null);
    assert.equal(ownKeyFile(path), null);
    chmodSync(path, 0o600);
    assert.equal(ownKeyFileSnapshot(path, shown), null, "a change since it was shown, even one put back");
    // another file moved into its place, before and during the read
    const now = ownKeyFile(path)!;
    assert.equal(ownKeyFileSnapshot(path, now, () => renameSync(other, path)), null);
    assert.equal(ownKeyFileSnapshot(path, now), null);
    assert.equal(ownKeyFileSnapshot(path, ownKeyFile(path)!)?.key, "fixture-two");
  } finally {
    process.geteuid = euid;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("one look at Settings reads the approved file once", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-once-"));
  const open = fs.openSync;
  try {
    const path = join(dir, "key");
    writeFileSync(path, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
    const snap = ownKeyFileSnapshot(path)!;
    const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "path", id: snap.id, label: "~/key", at: 1, path, keyHash: keyHash(snap.key), origin: OPENAI_ORIGIN } } };
    let opened = 0;
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => { if (String(args[0]).startsWith(fs.realpathSync(dir))) opened++; return open(...args); }) as typeof fs.openSync;
    syncBuiltinESMExports();
    const said = speechConfigured(cfg);
    assert.equal(said.hearing.engine, "openai");
    assert.equal(said.hearingKey?.found, true);
    assert.equal(opened, 1);
  } finally {
    fs.openSync = open;
    syncBuiltinESMExports();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a key pasted later ends a yes to a key file, and nothing else does", () => {
  const path = { hearingKey: { source: "path", id: "f" } };
  assert.deepEqual(endedByChoice(path, { openaiKey: "k" }), { hearingKey: undefined });
  assert.ok("hearingKey" in endedByChoice(path, { openaiKey: "k" }));
  assert.deepEqual(endedByChoice(path, { openaiKey: "" }), {});
  assert.deepEqual(endedByChoice(path, {}), {});
  assert.deepEqual(endedByChoice({ hearingKey: { source: "file", id: "f" } }, { openaiKey: "k" }), {});
});

test("an agent's leave to reconnect lasts exactly as long as the key it was given for", () => {
  const grant = (over: Partial<HearingGrant>): HearingGrant => ({ id: "g", botId: "bot", agent: "Test", source: "pasted", keyHash: keyHash("mine"), at: 1, ...over });
  const pasted = { hearing: "openai", openaiKey: "mine", hearingGrant: grant({}) };
  assert.equal(standingGrant(pasted)?.id, "g");
  assert.equal(standingGrant({ ...pasted, openaiKey: "another" }), null);
  assert.equal(standingGrant({ ...pasted, openaiKey: undefined }), null);
  // a file approved since is the key that hears now, and not the one it was given for
  assert.equal(standingGrant({ ...pasted, hearingKey: { source: "path", id: "f", keyHash: keyHash("mine") } }), null);
  const path = { hearingKey: { source: "path", id: "f", keyHash: keyHash("mine") }, hearingGrant: grant({ source: "path", sourceId: "f" }) };
  assert.equal(standingGrant(path)?.id, "g");
  assert.equal(standingGrant({ ...path, hearingKey: { ...path.hearingKey, id: "other" } }), null);
  assert.equal(standingGrant({ ...path, hearingKey: { ...path.hearingKey, keyHash: keyHash("another") } }), null);
  assert.equal(standingGrant({ hearingGrant: path.hearingGrant }), null);
  assert.equal(standingGrant(undefined), null);
  assert.equal(standingGrant({ hearingGrant: { botId: "bot" } as HearingGrant, openaiKey: "mine" }), null, "half a grant is none");

  const ends = (speech: Parameters<typeof endedByChoice>[0], change: Parameters<typeof endedByChoice>[1]) => "hearingGrant" in endedByChoice(speech, change);
  for (const change of [{ openaiKey: "new" }, { openaiKey: "" }, { hearing: "whisper" }, { hearing: "auto" }, { hearing: "mac" }]) assert.ok(ends(pasted, change), JSON.stringify(change));
  for (const change of [{}, { hearing: "openai" }, { useDiscoveredOpenAI: true }]) assert.ok(!ends(pasted, change), JSON.stringify(change));
  assert.ok(ends({ hearingKey: { source: "file", id: "f" }, hearingGrant: grant({ source: "file", sourceId: "f" }) }, { useDiscoveredOpenAI: true }), "a found key comes before the keys file");
});

test("checking a key uses the fixed destination and only 200 establishes model listing", async () => {
  for (const status of [200, 401, 403, 429, 500]) {
    const seen: { url?: string; init?: RequestInit } = {};
    const result = await checkWithOpenAI("fixture-key", undefined, async (url, init) => {
      seen.url = String(url);
      seen.init = init;
      return new Response(null, { status });
    });
    assert.equal(seen.url, `${OPENAI_ORIGIN}/v1/models`);
    assert.equal(seen.init?.redirect, "error");
    assert.equal(new Headers(seen.init?.headers).get("authorization"), "Bearer fixture-key");
    assert.equal(result.ok, status === 200);
    if (!result.ok && status === 403) assert.equal(result.rejected, false);
  }
  const failed = await checkWithOpenAI("fixture-key", undefined, async () => { throw new Error("redirect or network failure"); });
  assert.equal(failed.ok, false);
});

test("offers replace only their own lane and revoke includes an in-flight approval", () => {
  const registry = new HearingOffers(() => 100);
  const offer = (id: string, laneId: string): HearingOffer => ({ id, botId: "bot", laneId, instructionId: id, createdAt: 1, expiresAt: 200, channel: "app", basis: "before", epoch: registry.epoch, state: "pending", agentName: "Test", base: OPENAI_ORIGIN, key: { kind: "path", path: "/tmp/key", shown: { resolved: "/tmp/key", dev: 1, ino: 1, changedAt: 1 } } });
  const first = offer("one", "lane");
  const second = offer("two", "lane");
  registry.add(first);
  assert.deepEqual(registry.add(second), [first]);
  assert.equal(first.state, "replaced");
  second.state = "applying";
  assert.deepEqual(registry.revokeAll("removed"), [second]);
  assert.equal(second.state, "revoked");
  assert.equal(registry.epoch, 1);
  assert.notEqual(hearingBasis({ hearing: "whisper" }), hearingBasis({ hearing: "openai" }));
  assert.notEqual(hearingBasis({ openaiKey: "one" }), hearingBasis({ openaiKey: "two" }));
});

test("a path grant pins source, bytes and destination and never falls back to another key", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-grant-"));
  const originalFetch = globalThis.fetch;
  const originalOverride = process.env.BLOKS_OPENAI_SPEECH_URL;
  try {
    process.env.BLOKS_OPENAI_SPEECH_URL = "http://127.0.0.1:9999";
    const source = join(dir, "one");
    const other = join(dir, "two");
    const link = join(dir, "selected");
    writeFileSync(source, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
    writeFileSync(other, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
    symlinkSync(source, link);
    const snap = keysFileSnapshot(link)!;
    const label = "~/owner-only/hearing.env";
    const cfg: AppConfig = { speech: { hearing: "openai", openaiKey: "other-account", hearingKey: { source: "path", id: snap.id, label, at: 1, path: link, keyHash: keyHash(snap.key), origin: OPENAI_ORIGIN } } };
    // said to whoever sent a recording, and to agents: never the file
    const unnamed = (error: Error) => !error.message.includes(label) && !error.message.includes(dir);
    const sent: Array<{ url: string; authorization: string | null; redirect?: RequestRedirect }> = [];
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      return Response.json({ text: "fixture" });
    };
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.deepEqual(sent, [{ url: `${OPENAI_ORIGIN}/v1/audio/transcriptions`, authorization: "Bearer fixture-one", redirect: "error" }]);
    globalThis.fetch = async () => new Response(null, { status: 302, headers: { location: "http://127.0.0.1:9999/elsewhere" } });
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"));
    globalThis.fetch = async () => new Response(null, { status: 403 });
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), (error: Error) => {
      assert.match(error.message, /^OpenAI did not accept the key from the approved key file\. Put a working key in that file, then ask an agent to set up hearing again\.$/);
      return unnamed(error);
    });
    assert.equal(pathGrantKey(cfg)?.state, "ok", "a transcription refusal does not replace or revoke the binding");
    globalThis.fetch = async (url, init) => {
      sent.push({ url: String(url), authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect });
      return Response.json({ text: "fixture" });
    };
    rmSync(link);
    symlinkSync(other, link);
    assert.equal(pathGrantKey(cfg)?.state, "changed", "same key under a different resolved source is not the approved source");
    assert.equal(hearer(cfg), null);
    assert.match(nobodyHears(cfg), /^The approved OpenAI key or its source changed, so Bloks is not using it\./);
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), unnamed);
    rmSync(link);
    assert.equal(pathGrantKey(cfg)?.state, "missing");
    assert.equal(nobodyHears(cfg), "The approved transcription key is unavailable. Check its source in Settings, Voices.");
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), unnamed);
    symlinkSync(other, link);
    assert.equal(sent.length, 1, "neither the replacement nor the saved fallback was sent");
    rmSync(link);
    symlinkSync(source, link);
    const next = join(dir, "new");
    writeFileSync(next, "OPENAI_API_KEY=fixture-two\n", { mode: 0o600 });
    renameSync(next, source);
    assert.equal(pathGrantKey(cfg)?.state, "changed");
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"));
    assert.equal(sent.length, 1);
    writeFileSync(next, "OPENAI_API_KEY=fixture-one\n", { mode: 0o600 });
    renameSync(next, source);
    assert.equal(pathGrantKey(cfg)?.state, "ok", "the approved source and exact bytes restore the same grant");
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(sent.length, 2);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalOverride === undefined) delete process.env.BLOKS_OPENAI_SPEECH_URL;
    else process.env.BLOKS_OPENAI_SPEECH_URL = originalOverride;
    rmSync(dir, { recursive: true, force: true });
  }
});
