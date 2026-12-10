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
import { hear, hearer, hearingAdvice, listVoices, nobodyHears, speak, speechConfigured, transcribe, Untranscribed } from "../server/speech.ts";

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

test("a refused key is fixed where it comes from, 429 stays either cause, and a vanished file is not called a refusal", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-refused-"));
  const oldEnv = { ...process.env };
  const fetchBefore = globalThis.fetch;
  let status = 401;
  const voice = () => transcribe(cfg, new Uint8Array([1]), "voice.ogg", "audio/ogg");
  let cfg: AppConfig = {};
  try {
    const path = join(dir, "key.env");
    writeFileSync(path, `${field}=${oldKey}\n`);
    process.env.BLOKS_KEYS_FILE = path;
    process.env.BLOKS_KEYS_FILE_ATOMIC = "1";
    process.env.HOME = dir;
    delete process.env.OPENAI_API_KEY;
    // what a vendor echoes back never reaches anyone
    globalThis.fetch = async () => new Response(`vendor echoed ${oldKey} private audio`, { status });
    const offer = speechConfigured({}).hearingKeyOffer!;
    cfg = { speech: { hearing: "openai", hearingKey: { source: "file", id: offer.id, label: offer.label, at: 1 } } };
    const atSource = "OpenAI did not accept the approved transcription key. Check its source in Settings, Voices.";
    for (const refused of [401, 403]) {
      status = refused;
      await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), (e: Error) => e.message === atSource);
      await assert.rejects(voice(), (e: Error) => {
        assert.ok(e instanceof Untranscribed);
        assert.equal(e.message, `OpenAI answered ${refused}`, "any other chat keeps the status alone");
        assert.equal(e.advice, atSource);
        assert.equal(hearingAdvice(cfg, e), atSource);
        return true;
      });
    }
    status = 429;
    await assert.rejects(voice(), (e: Error) => {
      assert.ok(e instanceof Untranscribed);
      assert.equal(e.advice, "OpenAI is limiting requests just now, or the account is out of credit. Try again shortly.");
      assert.ok(!e.advice.includes(oldKey) && !e.advice.includes("private audio"));
      return true;
    });
    // a pasted key and a consented discovered key have different sources
    status = 401;
    const paste = "OpenAI did not accept the key. Paste a new one in Settings, Voices.";
    cfg.speech!.openaiKey = "independent-pasted";
    await assert.rejects(hear(cfg, new Uint8Array([1]), "audio/ogg"), (e: Error) => e.message === paste);
    cfg.speech!.openaiKey = "";
    process.env.OPENAI_API_KEY = "independent-environment";
    cfg.speech!.useDiscoveredOpenAI = true;
    const envAdvice = "OpenAI did not accept the key from the environment. Check the environment key used for hearing.";
    await assert.rejects(voice(), (e: Error) => e instanceof Untranscribed && e.advice === envAdvice);
    delete process.env.OPENAI_API_KEY;
    mkdirSync(join(dir, ".codex"), { recursive: true });
    writeFileSync(join(dir, ".codex", "auth.json"), JSON.stringify({ OPENAI_API_KEY: "independent-codex" }));
    const codexAdvice = "OpenAI did not accept the key from Codex. Check the Codex key used for hearing.";
    await assert.rejects(voice(), (e: Error) => e instanceof Untranscribed && e.advice === codexAdvice);
    cfg.speech!.useDiscoveredOpenAI = false;
    // the approved file gone between the check and the read: unavailable,
    // as Settings says it, not refused and not a missing approval
    rmSync(path);
    const unavailable = "The approved transcription key is unavailable. Check its source in Settings, Voices.";
    assert.equal(hearingAdvice(cfg), unavailable);
    await assert.rejects(voice(), (e: Error) => e instanceof Untranscribed && e.message === "no service was available to hear it" && e.advice === unavailable);
    // with no approval at all it is the missing setup instead
    cfg.speech!.hearingKey = undefined;
    assert.equal(hearingAdvice(cfg), "Hearing is set to OpenAI, but no OpenAI key is saved for speech. Add one in Settings, Voices.");
    assert.equal(hearingAdvice(cfg, new Error("socket hang up")), undefined, "an error not from hearing has no advice");
  } finally {
    globalThis.fetch = fetchBefore;
    restoreEnv(oldEnv);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a refusal is told for the key that was sent: a consented key before the approved file, and a change while it is heard", { skip: process.platform !== "linux" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-sent-"));
  const oldEnv = { ...process.env };
  const fetchBefore = globalThis.fetch;
  const sent: string[] = [];
  let hold = false;
  let answer: (() => void) | undefined;
  try {
    const path = join(dir, "key.env");
    writeFileSync(path, `${field}=${oldKey}\n`);
    process.env.BLOKS_KEYS_FILE = path;
    process.env.BLOKS_KEYS_FILE_ATOMIC = "1";
    process.env.HOME = dir;
    delete process.env.OPENAI_API_KEY;
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      sent.push(String((init?.headers as Record<string, string> | undefined)?.authorization ?? ""));
      if (hold) await new Promise<void>((r) => { answer = r; });
      return new Response("refused", { status: 401 });
    }) as typeof fetch;
    const offer = speechConfigured({}).hearingKeyOffer!;
    const cfg: AppConfig = { speech: { hearing: "openai", hearingKey: { source: "file", id: offer.id, label: offer.label, at: 1 } } };
    const atSource = "OpenAI did not accept the approved transcription key. Check its source in Settings, Voices.";
    const paste = "OpenAI did not accept the key. Paste a new one in Settings, Voices.";
    const envAdvice = "OpenAI did not accept the key from the environment. Check the environment key used for hearing.";
    const told = async () => {
      try {
        await transcribe(cfg, new Uint8Array([1]), "voice.ogg", "audio/ogg");
      } catch (e) {
        return hearingAdvice(cfg, e);
      }
      return "heard";
    };
    const asked = async () => {
      for (let i = 0; i < 400 && !answer; i++) await new Promise((r) => setTimeout(r, 5));
      assert.ok(answer, "the request never went");
    };
    const reply = () => { const go = answer!; answer = undefined; go(); };

    // a key found elsewhere, once consented to, comes before the approved file
    process.env.OPENAI_API_KEY = "independent-environment";
    cfg.speech!.useDiscoveredOpenAI = true;
    assert.equal(await told(), envAdvice);
    assert.equal(sent.at(-1), "Bearer independent-environment");

    // it remains the environment source even if settings change before the refusal
    hold = true;
    let pending = told();
    await asked();
    cfg.speech!.openaiKey = "independent-pasted";
    delete process.env.OPENAI_API_KEY;
    reply();
    assert.equal(await pending, envAdvice);
    assert.equal(sent.at(-1), "Bearer independent-environment");
    cfg.speech!.openaiKey = "";
    cfg.speech!.useDiscoveredOpenAI = false;

    // the file's key went, and a key was pasted while it was heard
    pending = told();
    await asked();
    cfg.speech!.openaiKey = "independent-pasted";
    reply();
    assert.equal(await pending, atSource);
    assert.equal(sent.at(-1), `Bearer ${oldKey}`);

    // the pasted key went, and was taken away while it was heard
    pending = told();
    await asked();
    cfg.speech!.openaiKey = "";
    reply();
    assert.equal(await pending, paste);
    assert.equal(sent.at(-1), "Bearer independent-pasted");

    // the file's key went, and the file changed to another key meanwhile
    pending = told();
    await asked();
    writeFileSync(path, `${field}=${nextKey}\n`);
    reply();
    assert.equal(await pending, atSource);
    assert.equal(sent.at(-1), `Bearer ${oldKey}`);
  } finally {
    globalThis.fetch = fetchBefore;
    restoreEnv(oldEnv);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("nothing hears: no grant, a key waiting for approval, an approved key gone and one not selected are each told apart", { skip: process.platform !== "linux" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hearing-states-"));
  const oldEnv = { ...process.env };
  try {
    const path = join(dir, "key.env");
    process.env.BLOKS_KEYS_FILE = path;
    process.env.BLOKS_KEYS_FILE_ATOMIC = "1";
    process.env.HOME = dir;
    delete process.env.OPENAI_API_KEY;
    const told: string[] = [];
    const say = (cfg: AppConfig) => { const text = nobodyHears(cfg); told.push(text); return text; };

    // no grant, and no key to grant: what the chosen hearer lacks
    writeFileSync(path, "OTHER=1\n");
    assert.equal(say({}), "Nothing is set up to hear you. Add an OpenAI or ElevenLabs key, or a Whisper server of your own, in Settings, Voices.");
    assert.equal(say({ speech: { hearing: "openai" } }), "Hearing is set to OpenAI, but no OpenAI key is saved for speech. Add one in Settings, Voices.");

    // a key in the file, not approved: the owner approves it, and selects OpenAI
    writeFileSync(path, `${field}=${oldKey}\n`);
    const waiting = "An OpenAI key for hearing is waiting for your approval. Approve it in Settings, Voices";
    assert.equal(say({}), `${waiting}, then select OpenAI for hearing.`);
    assert.equal(say({ speech: { hearing: "mac" } }), `${waiting}, then select OpenAI for hearing.`);
    assert.equal(say({ speech: { hearing: "openai" } }), `${waiting}.`);
    assert.equal(say({ speech: { hearing: "whisper" } }), "Hearing is set to your Whisper server, but none is saved. Add its address in Settings, Voices.");

    // approved and there, with OpenAI not selected
    const offer = speechConfigured({}).hearingKeyOffer!;
    const approved = { source: "file" as const, id: offer.id, label: offer.label, at: 1 };
    const select = "An OpenAI transcription key is approved. Select OpenAI in Settings, Voices to use it.";
    assert.equal(say({ speech: { hearingKey: approved } }), select);
    assert.equal(say({ speech: { hearing: "mac", hearingKey: approved } }), select);

    // approved and gone
    rmSync(path);
    const unavailable = "The approved transcription key is unavailable. Check its source in Settings, Voices.";
    assert.equal(say({ speech: { hearingKey: approved } }), unavailable);
    assert.equal(say({ speech: { hearing: "openai", hearingKey: approved } }), unavailable);

    // whether, never where
    for (const text of told) assert.ok(!text.includes(dir) && !text.includes("key.env") && !text.includes(oldKey), text);
  } finally {
    restoreEnv(oldEnv);
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a Whisper server's address stays where it was typed: a voice message's notice names the server instead", async () => {
  const fetchBefore = globalThis.fetch;
  const at = "http://127.0.0.1:8000/private-path-7f3a";
  const cfg: AppConfig = { speech: { hearing: "whisper", whisperUrl: at } };
  const clip = new Uint8Array([1]);
  const voice = () => transcribe(cfg, clip, "voice.ogg", "audio/ogg");
  const untranscribed = (message: string, advice: string) => (e: Error) => {
    assert.ok(e instanceof Untranscribed);
    assert.equal(e.message, message);
    assert.equal(e.advice, advice);
    assert.equal(hearingAdvice(cfg, e), advice);
    return true;
  };
  try {
    globalThis.fetch = async () => new Response("", { status: 404 });
    await assert.rejects(hear(cfg, clip, "audio/ogg"), (e: Error) => e.message.startsWith(`${at} answered, but not as a Whisper server`));
    await assert.rejects(voice(), untranscribed(
      "The Whisper server answered 404",
      "Your Whisper server answered, but not as a Whisper server: it has no /v1/audio/transcriptions. Check the address in Settings, Voices.",
    ));
    globalThis.fetch = async () => new Response("", { status: 418 });
    await assert.rejects(hear(cfg, clip, "audio/ogg"), (e: Error) => e.message === `The Whisper server at ${at} answered 418.`);
    await assert.rejects(voice(), untranscribed("The Whisper server answered 418", "Your Whisper server answered 418."));
    globalThis.fetch = async () => { throw new TypeError("fetch failed"); };
    await assert.rejects(hear(cfg, clip, "audio/ogg"), (e: Error) => e.message === `Nothing answered at ${at}. Start the Whisper server, or check the address in Settings, Voices.`);
    const nothing = "Nothing answered at your Whisper server's address. Start the Whisper server, or check the address in Settings, Voices.";
    // the owner's chat gets the advice; the message others see names the
    // service alone
    await assert.rejects(voice(), untranscribed("The Whisper server did not answer", nothing));
    globalThis.fetch = async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); };
    const slow = "Your Whisper server took too long to answer. A first request can be slow while the model loads; try again.";
    await assert.rejects(voice(), untranscribed("The Whisper server did not answer", slow));
  } finally {
    globalThis.fetch = fetchBefore;
  }
});
