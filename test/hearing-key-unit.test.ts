import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { mkdtempSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AppConfig } from "../server/config.ts";
import { KEYS_FILE_MAX_BYTES, keyIn, keysFilePath, keysFileSnapshot } from "../server/keys-file.ts";
import { hear, hearer, listVoices, speak, speechConfigured } from "../server/speech.ts";

const field = "OPENAI_API_KEY";
const oldKey = "test-old-key";
const nextKey = "test-new-key";
const envNames = ["BLOKS_KEYS_FILE", "BLOKS_KEYS_FILE_ATOMIC", "HOME", "OPENAI_API_KEY"] as const;
function restoreEnv(saved: NodeJS.ProcessEnv) {
  for (const name of envNames) {
    if (saved[name] === undefined) delete process.env[name];
    else process.env[name] = saved[name];
  }
}

test("qualified publication reads only complete snapshots, with stable identity and bounded parsing", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-source-"));
  try {
    const path = join(dir, "key.env");
    const temp = join(dir, "key.tmp");
    writeFileSync(path, `${field}=${oldKey}\n`);
    assert.equal(keysFilePath({ BLOKS_KEYS_FILE: path }), null);
    assert.equal(keysFilePath({ BLOKS_KEYS_FILE: path, BLOKS_KEYS_FILE_ATOMIC: "1" }), path);
    assert.equal(keysFilePath({ BLOKS_KEYS_FILE: "relative", BLOKS_KEYS_FILE_ATOMIC: "1" }), null);
    assert.equal(keyIn(`${field}=${oldKey}\n${field}=\n`, field), null);
    assert.equal(keyIn(`${field}=${oldKey}\n${field}="bad"trailing\n`, field), null);
    assert.equal(keyIn(`${field}=${oldKey}\n${field} invalid\n`, field), null);
    assert.equal(keyIn(`${field}=${oldKey}\n${field}="${nextKey}" # comment\n`, field), nextKey);
    const before = keysFileSnapshot(path)!;
    assert.equal(before.key, oldKey);
    // An isolated writer pauses after a valid-looking partial value. Its
    // temporary file is not the published path, even across repeated reads.
    writeFileSync(temp, `${field}=${nextKey.slice(0, 5)}`);
    assert.equal(keysFileSnapshot(path)?.key, oldKey);
    assert.equal(keysFileSnapshot(path)?.key, oldKey);
    writeFileSync(temp, `${field}=${nextKey}\n`);
    renameSync(temp, path);
    const after = keysFileSnapshot(path)!;
    assert.equal(after.id, before.id);
    assert.equal(after.key, nextKey);
    writeFileSync(path, `${field}=${nextKey}\n${field}=\n`);
    assert.equal(keysFileSnapshot(path), null);
    writeFileSync(path, `${field}=${oldKey}\n`.padEnd(KEYS_FILE_MAX_BYTES + 1, "#"));
    assert.equal(keysFileSnapshot(path), null);
    assert.equal(keysFileSnapshot(dir), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("retargeting the leaf or a parent between resolution and open is unavailable", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-race-"));
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    writeFileSync(join(a, "key"), `${field}=${oldKey}\n`);
    writeFileSync(join(b, "key"), `${field}=${nextKey}\n`);
    const leaf = join(dir, "leaf");
    symlinkSync(join(a, "key"), leaf);
    assert.equal(keysFileSnapshot(leaf, () => { rmSync(leaf); symlinkSync(join(b, "key"), leaf); }), null);
    const path = join(a, "key");
    assert.equal(keysFileSnapshot(path, () => { renameSync(a, join(dir, "old-a")); symlinkSync(b, a); }), null);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a parent retarget during an actual transcription cannot send the other source", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-request-race-"));
  const savedEnv = { ...process.env };
  const originalOpen = fs.openSync;
  const originalFetch = globalThis.fetch;
  let requests = 0;
  try {
    const a = join(dir, "a");
    const b = join(dir, "b");
    mkdirSync(a);
    mkdirSync(b);
    const path = join(a, "key");
    writeFileSync(path, `${field}=${oldKey}\n`);
    writeFileSync(join(b, "key"), `${field}=${nextKey}\n`);
    process.env.BLOKS_KEYS_FILE = path;
    process.env.BLOKS_KEYS_FILE_ATOMIC = "1";
    process.env.HOME = dir;
    delete process.env.OPENAI_API_KEY;
    const offered = keysFileSnapshot()!;
    const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "file", id: offered.id, label: offered.label, at: 1 } } };
    globalThis.fetch = async () => { requests++; return Response.json({ text: "fixture" }); };
    let swapped = false;
    fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
      if (!swapped && args[0] === path) {
        swapped = true;
        renameSync(a, join(dir, "old-a"));
        symlinkSync(b, a);
      }
      return originalOpen(...args);
    }) as typeof fs.openSync;
    syncBuiltinESMExports();
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"));
    assert.equal(swapped, true);
    assert.equal(requests, 0, "the substituted file never reached the provider");
  } finally {
    fs.openSync = originalOpen;
    syncBuiltinESMExports();
    globalThis.fetch = originalFetch;
    restoreEnv(savedEnv);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("provider and billing selection honors consent, precedence, rotation and revocation", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-select-"));
  const oldEnv = { ...process.env };
  const fetchBefore = globalThis.fetch;
  const billed: string[] = [];
  try {
    const path = join(dir, "key.env");
    writeFileSync(path, `${field}=${oldKey}\n`);
    process.env.BLOKS_KEYS_FILE = path;
    process.env.BLOKS_KEYS_FILE_ATOMIC = "1";
    process.env.HOME = dir;
    delete process.env.OPENAI_API_KEY;
    globalThis.fetch = async (_input, init) => {
      billed.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ text: "fixture" });
    };
    const offer = speechConfigured({}).hearingKeyOffer!;
    const binding = { source: "file" as const, id: offer.id, label: offer.label, at: 1 };
    const cfg: AppConfig = { speech: { hearing: "auto", hearingKey: binding, whisperUrl: "http://127.0.0.1:1234" } };
    assert.equal(hearer(cfg), "whisper");
    cfg.speech!.whisperUrl = "";
    assert.equal(hearer(cfg), null, "the new binding is not automatic fallback");
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"));
    assert.equal(billed.length, 0);
    cfg.speech!.hearing = "openai";
    assert.equal(speechConfigured(cfg).hearing.openaiSource, "hearing-file");
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), `Bearer ${oldKey}`);
    const temp = join(dir, "temp");
    writeFileSync(temp, `${field}=${nextKey.slice(0, 5)}`);
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), `Bearer ${oldKey}`, "a paused partial temporary file is never sent");
    writeFileSync(temp, `${field}=${nextKey}\n`);
    renameSync(temp, path);
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), `Bearer ${nextKey}`);
    cfg.speech!.openaiKey = "independent-pasted";
    assert.equal(speechConfigured(cfg).hearing.openaiSource, "pasted");
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), "Bearer independent-pasted");
    cfg.speech!.openaiKey = "";
    process.env.OPENAI_API_KEY = "independent-environment";
    cfg.speech!.useDiscoveredOpenAI = true;
    assert.equal(speechConfigured(cfg).hearing.openaiSource, "environment");
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), "Bearer independent-environment");
    cfg.speech!.hearing = "auto";
    assert.equal(hearer(cfg), "openai", "independently authorized discovery keeps its existing auto behavior");
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), "Bearer independent-environment");
    delete process.env.OPENAI_API_KEY;
    mkdirSync(join(dir, ".codex"));
    writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "independent-codex" }));
    assert.equal(speechConfigured(cfg).hearing.openaiSource, "codex");
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), "Bearer independent-codex");
    cfg.speech!.hearing = "openai";
    cfg.speech!.useDiscoveredOpenAI = false;
    assert.equal((await listVoices(cfg)).filter(v => v.provider === "openai").length, 0);
    await assert.rejects(speak(cfg, { provider: "openai", id: "nova" }, "fixture"));
    globalThis.fetch = async (_input, init) => {
      billed.push(new Headers(init?.headers).get("authorization") ?? "");
      return new Response(`vendor echoed ${nextKey} private audio`, { status: 503 });
    };
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), (error: Error) => {
      assert.ok(!error.message.includes(nextKey) && !error.message.includes("private audio"));
      return true;
    });
    const retry = () => hear(cfg, new Uint8Array([1]), "audio/ogg");
    cfg.speech!.hearingKey = undefined;
    const count = billed.length;
    await assert.rejects(retry());
    assert.equal(billed.length, count, "a queued retry cannot use a revoked key");
    cfg.speech!.openaiKey = "independent-pasted";
    globalThis.fetch = async (_input, init) => {
      billed.push(new Headers(init?.headers).get("authorization") ?? "");
      return Response.json({ text: "fixture" });
    };
    await hear(cfg, new Uint8Array([1]), "audio/ogg");
    assert.equal(billed.at(-1), "Bearer independent-pasted", "revocation leaves an independently approved key in effect");
  } finally {
    globalThis.fetch = fetchBefore;
    restoreEnv(oldEnv);
    rmSync(dir, { recursive: true, force: true });
  }
});
