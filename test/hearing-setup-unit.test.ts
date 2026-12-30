import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AppConfig } from "../server/config.ts";
import { checkSourcePath, checkWithOpenAI, hearingBasis, HearingOffers, keyHash, OPENAI_ORIGIN, offerText, plainNo, readSetupWords, type HearingOffer } from "../server/hearing-setup.ts";
import { keysFileSnapshot } from "../server/keys-file.ts";
import { hear, hearer, nobodyHears, pathGrantKey } from "../server/speech.ts";

test("the owner instruction and exact source are bounded and fail closed", () => {
  assert.equal(readSetupWords("налаштуй голосові").ok, true);
  assert.equal(readSetupWords("set up voice transcription").ok, true);
  for (const text of ["do not set up hearing", "if cheap set up voice transcription", "set up hearing for project X", "set up hearing using my work account", "налаштуй голосові з проєктом приклад", "set up hearing with a $5 limit", "set up only voice messages", "налаштуй тільки голосові", "set up voice transcription and voices", "can you set up voice transcription?"]) {
    assert.equal(readSetupWords(text).ok, false, text);
  }
  for (const value of ["relative", "/tmp/../secret", "/tmp//secret", "/tmp/key\nother", "/" + "a".repeat(513), "/tmp/\u2028key"]) {
    assert.equal(checkSourcePath(value).ok, false, value);
  }
  assert.deepEqual(checkSourcePath("/tmp/key file"), { ok: true, path: "/tmp/key file" });
  assert.equal(plainNo("Ні, дякую!"), true);
  assert.equal(plainNo("Do not set up hearing"), true);
  assert.equal(plainNo("Не налаштовуй голосові"), true);
  assert.equal(plainNo("Do not set up hearing until tomorrow"), false);
  assert.equal(plainNo("yes"), false);
  const offer = offerText({ agentName: "Test", path: "/tmp/key file" });
  assert.ok(offer.includes("\n/tmp/key file\n"));
  assert.match(offer, /has not verified which OpenAI project/);
  assert.match(offer, /bills the project/);
  assert.ok(offer.includes(OPENAI_ORIGIN));
});

test("checking a key uses the fixed destination and only 200 establishes model listing", async () => {
  for (const status of [200, 401, 403, 429, 500]) {
    const seen: { url?: string; init?: RequestInit } = {};
    const result = await checkWithOpenAI("fixture-key", async (url, init) => {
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
  const failed = await checkWithOpenAI("fixture-key", async () => { throw new Error("redirect or network failure"); });
  assert.equal(failed.ok, false);
});

test("offers replace only their own lane and revoke includes an in-flight approval", () => {
  const registry = new HearingOffers(() => 100);
  const offer = (id: string, laneId: string): HearingOffer => ({ id, botId: "bot", laneId, instructionId: id, createdAt: 1, expiresAt: 200, channel: "app", basis: "before", epoch: registry.epoch, state: "pending", agentName: "Test", path: "/tmp/key" });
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
    writeFileSync(source, "OPENAI_API_KEY=fixture-one\n");
    writeFileSync(other, "OPENAI_API_KEY=fixture-one\n");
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
    writeFileSync(next, "OPENAI_API_KEY=fixture-two\n");
    renameSync(next, source);
    assert.equal(pathGrantKey(cfg)?.state, "changed");
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"));
    assert.equal(sent.length, 1);
    writeFileSync(next, "OPENAI_API_KEY=fixture-one\n");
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
