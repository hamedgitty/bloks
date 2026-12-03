// A key for hearing alone, read where the person keeps it: an OpenAI key in
// the keys file the server was started with (BLOKS_KEYS_FILE) turns speech
// into text once the owner says yes on a device of their own, and gives
// agents nothing else. The file and its bounds; who may say yes and who may
// take it back; that a yes reaches hearing and nothing that speaks; that the
// key stays out of every status, log, file and child; and the whole of it,
// from an agent's card in its private General to a Telegram voice note
// reaching that agent, through restarts. Never a real vendor or Telegram.
// before anything loads server/config.ts, so nothing lands in ~/.bloks
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { LOCAL_KEY_FILE, LOCAL_KEY_HEADER } from "../server/local-key.ts";
import { keysFileSnapshot } from "../server/keys-file.ts";
import { startHarness } from "./helpers/server.ts";

// keys built at run time, so nothing key-shaped sits in the source
const KEY = ["sk", "hearing", randomBytes(16).toString("hex")].join("-");
const NAME = "OPENAI_API_KEY";
const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
const bloksCli = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));

function scratch(t: TestContext, prefix = "bloks-hearing-key-", cleanup = true): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (cleanup) t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function keysFile(dir: string, text: string, name = ".env"): string {
  const path = join(dir, name);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

/** Everything under a folder, as text, for looking for a leak. */
function everything(dir: string): string {
  let all = "";
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    const st = statSync(path);
    if (st.isDirectory()) all += everything(path);
    else if (st.isFile() && st.size < 5_000_000) all += readFileSync(path, "latin1");
  }
  return all;
}

async function waitFor<T>(check: () => T | Promise<T>, why: string, ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(why);
    await new Promise((r) => setTimeout(r, 40));
  }
}

// ── the file ─────────────────────────────────────────────────────────────

// ── the fakes a whole server talks to ────────────────────────────────────

const CHAT = 4242;

/** Telegram's Bot API and OpenAI's transcriptions, on one local port: what
 * was sent to the chat, what was fetched and what was asked to be heard. */
async function fakeWorld(t: TestContext) {
  const updates: any[] = [];
  const sends: string[] = [];
  const downloads: string[] = [];
  const heard: Array<{ authorization: string; model: string | null }> = [];
  let holdDownload = false;
  let finishDownload: (() => void) | undefined;
  let next = 1;
  const server = createServer((req, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(parts);
      if (req.url === "/v1/audio/transcriptions") {
        const form = await new Response(raw, { headers: { "content-type": String(req.headers["content-type"] ?? "") } }).formData().catch(() => null);
        heard.push({ authorization: String(req.headers.authorization ?? ""), model: (form?.get("model") as string) ?? null });
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ text: `Spoken words number ${heard.length}` }));
      }
      if (req.url?.startsWith("/file/")) {
        downloads.push(req.url);
        res.writeHead(200, { "content-type": "audio/ogg" });
        if (holdDownload) { finishDownload = () => res.end("OggS-fixture"); return; }
        return void res.end("OggS-fixture");
      }
      let body: any = {};
      try {
        body = JSON.parse(raw.toString("utf8") || "{}");
      } catch {
        /* a form, or nothing */
      }
      res.setHeader("content-type", "application/json");
      const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
      if (req.url?.endsWith("/getMe")) return reply({ id: 777, is_bot: true, username: "ScribeBot", first_name: "Scribe" });
      if (req.url?.endsWith("/getFile")) return reply({ file_id: body.file_id, file_path: `voice/${body.file_id}.oga`, file_size: 12 });
      if (req.url?.endsWith("/getUpdates")) {
        return void setTimeout(() => reply(updates.filter((u) => u.update_id >= (body.offset ?? 0))), 30);
      }
      if (req.url?.endsWith("/sendMessage")) {
        sends.push(String(body.text ?? ""));
        return reply({ message_id: 1000 + sends.length, chat: { id: CHAT }, date: 1 });
      }
      return reply(true);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const from = { id: CHAT, is_bot: false, first_name: "Sam" };
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    sends,
    downloads,
    heard,
    holdDownload() { holdDownload = true; },
    releaseDownload() { holdDownload = false; finishDownload?.(); finishDownload = undefined; },
    text(text: string) {
      const id = next++;
      updates.push({ update_id: id, message: { message_id: id, date: 1, chat: { id: CHAT, type: "private" }, from, text } });
    },
    voice() {
      const id = next++;
      updates.push({ update_id: id, message: { message_id: id, date: 1, chat: { id: CHAT, type: "private" }, from, voice: { file_id: `voice-${id}`, file_unique_id: `u${id}`, duration: 2, mime_type: "audio/ogg", file_size: 12 } } });
    },
  };
}

/** A Claude Code stand-in: each turn's words, its credential and its whole
 * environment written down; a turn whose words say PLEASE_HOLD waits for a
 * release file, so a test can act with that turn's credential. */
function fakeClaude(root: string): string {
  const cli = join(root, "claude.mjs");
  writeFileSync(
    cli,
    `#!${process.execPath}
import { appendFileSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
const argv = process.argv.slice(2);
if (argv[0] === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (argv[0] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const root = ${JSON.stringify(root)};
const send = (v) => process.stdout.write(JSON.stringify(v) + "\\n");
const session = "s-" + process.pid;
let n = 0;
createInterface({ input: process.stdin }).on("line", (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.type !== "user") return;
  n++;
  const words = JSON.stringify(m.message ?? m);
  writeFileSync(root + "/env-" + process.pid + "-" + n + ".json", JSON.stringify(process.env));
  appendFileSync(root + "/turns.jsonl", JSON.stringify({ words, token: process.env.BLOKS_TOKEN, url: process.env.BLOKS_URL }) + "\\n");
  send({ type: "system", subtype: "init", session_id: session, model: "claude-sonnet-5" });
  const done = () => send({ type: "result", subtype: "success", is_error: false, result: "Noted.", session_id: session, total_cost_usd: 0 });
  if (!words.includes("PLEASE_HOLD")) return done();
  const wait = setInterval(() => {
    if (!existsSync(root + "/release")) return;
    clearInterval(wait);
    rmSync(root + "/release", { force: true });
    done();
  }, 40);
});
process.stdin.on("end", () => setTimeout(() => process.exit(0), 20));
`,
    { mode: 0o755 },
  );
  return cli;
}

interface Turn {
  words: string;
  token: string;
  url: string;
}
const turnsOf = (root: string): Turn[] =>
  existsSync(join(root, "turns.jsonl"))
    ? readFileSync(join(root, "turns.jsonl"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
const envsOf = (root: string): string[] =>
  readdirSync(root).filter((n) => n.startsWith("env-")).map((n) => readFileSync(join(root, n), "utf8"));

/** A server started the way bloks-server starts one: loopback only, the
 * local key on, the keys file named, Telegram and OpenAI faked. */
async function bloksServer(root: string, world: { url: string }, keys: string) {
  const h = await startHarness({
    HOME: root,
    USERPROFILE: root,
    BLOKS_LOCAL_KEY: "1",
    BLOKS_LOOPBACK_ONLY: "1",
    BLOKS_KEYS_FILE: keys,
    BLOKS_KEYS_FILE_ATOMIC: "1",
    NODE_OPTIONS: `--import=${preload}`,
    BLOKS_TEST_TELEGRAM_URL: world.url,
    BLOKS_OPENAI_SPEECH_URL: world.url,
  });
  const localKey = readFileSync(join(root, ".bloks", LOCAL_KEY_FILE), "utf8");
  const owner = (path: string, init: RequestInit = {}) => h.fetch(path, { ...init, headers: { ...init.headers, [LOCAL_KEY_HEADER]: localKey } });
  const ownerJson = async (path: string, init: RequestInit = {}) => (await owner(path, init)).json();
  return { h, owner, ownerJson };
}

/** The owner's phone, paired already (bloks-server pairs a phone through
 * Bloks Cloud, which a test does not have): its record for the settings
 * file, and the token it sends. */
function ownerPhone(): { device: Record<string, unknown>; token: string } {
  const token = randomBytes(24).toString("hex");
  return { token, device: { id: "owner-phone", name: "Owner phone", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 } };
}

const speechOnDisk = (root: string) => JSON.parse(readFileSync(join(root, ".bloks", "config.json"), "utf8")).speech ?? {};

// ── who may say yes, and who may take it back ─────────────────────────────

test("tokenless desktop loopback cannot grant or revoke", { skip: process.platform !== "linux" }, async (t) => {
  const root = scratch(t, "bloks-hearing-desktop-", false);
  let stop = async () => {};
  t.after(async () => { try { await stop(); } finally { rmSync(root, { recursive: true, force: true }); } });
  const file = keysFile(root, `${NAME}=${KEY}\n`);
  const source = keysFileSnapshot(file)!;
  mkdirSync(join(root, ".bloks"), { recursive: true });
  const binding = { source: "file", id: source.id, label: source.label, at: 1 };
  writeFileSync(join(root, ".bloks", "config.json"), JSON.stringify({ brief: { enabled: false }, speech: { hearingKey: binding } }));
  const h = await startHarness({ HOME: root, USERPROFILE: root, BLOKS_KEYS_FILE: file, BLOKS_KEYS_FILE_ATOMIC: "1" });
  stop = () => h.stop();
  const before = readFileSync(join(root, ".bloks", "config.json"), "utf8");
  assert.equal((await h.fetch("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "file", id: source.id }) })).status, 403);
  assert.equal((await h.fetch("/api/speech/hearing-key", { method: "DELETE" })).status, 403);
  assert.equal(readFileSync(join(root, ".bloks", "config.json"), "utf8"), before);
});

test("only an authenticated owner can approve an offered source, including after a source change", { skip: process.platform !== "linux" }, async (t) => {
  const root = scratch(t, "bloks-hearing-boundary-", false);
  let stop = async () => {};
  t.after(async () => { try { await stop(); } finally { rmSync(root, { recursive: true, force: true }); } });
  const world = await fakeWorld(t);
  const fileA = keysFile(root, `${NAME}=${KEY}\n`, "a.env");
  const fileB = keysFile(root, `${NAME}=different-fixture-key\n`, "b.env");
  const { device, token: phone } = ownerPhone();
  const memberToken = "member-fixture";
  const member = { id: "member", name: "Member", personId: "p_member", hash: createHash("sha256").update(memberToken).digest("hex"), pairedAt: 1 };
  mkdirSync(join(root, ".bloks"), { recursive: true });
  writeFileSync(join(root, ".bloks", "config.json"), JSON.stringify({
    brief: { enabled: false }, speech: { hearing: "openai" },
    remote: { enabled: true, devices: [device], memberDevices: [member] },
  }));
  writeFileSync(join(root, ".bloks", "people.json"), JSON.stringify({ people: [{ id: "p_member", name: "Member", createdAt: 1, relayTokenHash: member.hash }], memberships: [], invites: [], knocks: [] }));
  let s = await bloksServer(root, world, fileA);
  stop = () => s.h.stop();
  const offerA = (await s.ownerJson("/api/config")).speech.hearingKeyOffer.id;
  const grantA = JSON.stringify({ source: "file", id: offerA });
  const before = readFileSync(join(root, ".bloks", "config.json"), "utf8");
  assert.equal((await s.owner("/api/speech/hearing-key", { method: "PUT", body: grantA })).status, 403, "local service credential");
  assert.equal((await s.h.fetch("/api/speech/hearing-key", { method: "PUT", body: grantA })).status !== 200, true, "bare loopback");
  assert.notEqual((await s.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: memberToken, body: grantA })).status, 200);
  const localKey = readFileSync(join(root, ".bloks", LOCAL_KEY_FILE), "utf8");
  assert.equal((await s.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: phone, headers: { [LOCAL_KEY_HEADER]: localKey }, body: grantA })).status, 403, "mixed owner and local credentials");
  assert.notEqual((await s.owner("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearingKey: { source: "file", id: offerA } } }) })).status, 200);
  assert.equal(readFileSync(join(root, ".bloks", "config.json"), "utf8"), before);
  assert.equal((await s.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: phone, body: grantA })).status, 200);
  assert.equal(speechOnDisk(root).hearingKey.id, offerA);

  assert.equal((await s.owner("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "auto", whisperUrl: "http://127.0.0.1:9" } }) })).status, 200);
  assert.equal((await s.ownerJson("/api/config")).speech.hearing.engine, "whisper");
  assert.equal((await s.owner("/api/config", { method: "PUT", body: JSON.stringify({ speech: { whisperUrl: "" } }) })).status, 200);
  assert.equal((await s.ownerJson("/api/config")).speech.hearing.engine, null);
  await s.h.stop();
  s = await bloksServer(root, world, fileA);
  assert.equal((await s.ownerJson("/api/config")).speech.hearing.engine, null, "auto did not arm the file key after restart");
  assert.equal(world.heard.length, 0);
  await s.h.stop();
  s = await bloksServer(root, world, fileB);
  const statusB = await s.ownerJson("/api/config");
  assert.equal(statusB.speech.hearingKey.found, false);
  assert.notEqual(statusB.speech.hearingKeyOffer.id, offerA);
  assert.equal((await s.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: phone, body: grantA })).status, 409);
  assert.equal(speechOnDisk(root).hearingKey.id, offerA, "stale approval changes nothing");
  assert.equal((await s.owner("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "openai" } }) })).status, 200);
  const clip = { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1, 2, 3]) };
  assert.equal((await s.owner("/api/speech/transcribe", clip)).status, 409);
  assert.equal(world.heard.length, 0);
  const grantB = JSON.stringify({ source: "file", id: statusB.speech.hearingKeyOffer.id });
  assert.equal((await s.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: phone, body: grantB })).status, 200);
  assert.equal(speechOnDisk(root).hearingKey.id, statusB.speech.hearingKeyOffer.id);
  assert.equal((await s.owner("/api/speech/transcribe", clip)).status, 200);
  assert.equal(world.heard.at(-1)?.authorization, "Bearer different-fixture-key");
});

// ── the whole of it, through restarts ────────────────────────────────────

test("private General to a Telegram voice note, allowed on the owner's phone, kept through restarts, then taken back", { skip: process.platform !== "linux" }, async (t) => {
  const root = scratch(t, "bloks-hearing-key-life-", false);
  let stop = async () => {};
  t.after(async () => { try { await stop(); } finally { rmSync(root, { recursive: true, force: true }); } });
  const world = await fakeWorld(t);
  const keys = keysFile(root, `OTHER=1\n${NAME}=${KEY}\n`, "project.env");
  const cli = fakeClaude(root);
  const { device, token: phone } = ownerPhone();
  mkdirSync(join(root, ".bloks"), { recursive: true });
  writeFileSync(
    join(root, ".bloks", "config.json"),
    JSON.stringify({ brief: { enabled: false }, remote: { enabled: true, devices: [device] }, instances: { claude: { driver: "claudeAgent", config: { cli } } } }),
  );
  const config = () => readFileSync(join(root, ".bloks", "config.json"), "utf8");
  const label = join("~", "project.env");

  let s = await bloksServer(root, world, keys);
  stop = () => s.h.stop();
  const { bot } = await s.ownerJson("/api/bots", { method: "POST", body: JSON.stringify({ name: "Scribe" }) });
  const general = bot.threadId;
  assert.equal(bot.tasks.find((l: any) => l.id === general)?.title, "General", "the agent's own conversation");
  const messages = async () => (await s.ownerJson(`/api/bots/${bot.id}/messages?thread=${general}`)).messages as any[];

  // Telegram, paired to this agent the way a person pairs it
  const paired = await s.ownerJson("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY", enabled: true, botId: bot.id, pair: true }) });
  assert.equal(typeof paired.pairing, "string", JSON.stringify(paired));
  world.text(paired.pairing);
  await waitFor(() => world.sends.some((m) => m.startsWith("Paired.")), `never paired: ${JSON.stringify(world.sends)}`);

  // 1. nothing allowed: the voice note is refused before it is fetched
  const offered = await s.ownerJson("/api/config");
  assert.equal(offered.speech.hearingKeyOffer.label, label);
  const offerId = offered.speech.hearingKeyOffer.id;
  assert.equal(offered.speech.hearingKey, undefined);
  let sent = world.sends.length;
  world.voice();
  await waitFor(() => world.sends.slice(sent).some((m) => /did not reach your agent/.test(m)), "no refusal on Telegram");
  assert.deepEqual(world.downloads, []);
  assert.equal(world.heard.length, 0);
  await waitFor(async () => (await messages()).some((m) => /there is no speech key to transcribe it/.test(JSON.stringify(m))), "the agent was not told");

  // 2. the agent, in its private General, takes the person to the row; that changes nothing
  const before = config();
  await s.owner(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "PLEASE_HOLD and help me turn on voice notes" }) });
  const held = await waitFor(() => turnsOf(root).find((turn) => turn.words.includes("PLEASE_HOLD")), "no held turn");
  const asAgent = (path: string, init: RequestInit = {}) =>
    fetch(held.url + path, { ...init, headers: { authorization: `Bearer ${held.token}`, origin: held.url, "content-type": "application/json", ...init.headers } });
  const where = await (await asAgent("/api/agent/where?q=openai%20key%20for%20hearing")).json();
  assert.match(JSON.stringify(where), /OpenAI key for hearing/);
  const opened = await promisify(execFile)(process.execPath, [bloksCli, "open", "voices", "--row", "OpenAI key for hearing"], {
    env: { HOME: root, BLOKS_URL: held.url, BLOKS_TOKEN: held.token },
    timeout: 20_000,
  });
  assert.equal(JSON.parse(opened.stdout).ok, true);
  const card = (await messages()).find((m) => m.kind === "options" && m.card?.open?.page === "voices");
  assert.ok(card, "the card is in the agent's private General");
  assert.equal(card.card.open.row, "OpenAI key for hearing");
  assert.equal((await asAgent("/api/speech/hearing-key", { method: "PUT", body: JSON.stringify({ source: "file" }) })).status, 403);
  assert.equal((await asAgent("/api/speech/hearing-key", { method: "DELETE" })).status, 403);
  assert.equal((await asAgent("/api/config", { method: "PUT", body: JSON.stringify({ speech: { useDiscoveredOpenAI: true } }) })).status, 403);
  const seenByAgent = await (await asAgent("/api/agent/settings?category=workspace.voices")).text();
  assert.match(seenByAgent, /"speech\.hearingKeyFound"/);
  assert.ok(!seenByAgent.includes(KEY) && !seenByAgent.includes(keys) && !seenByAgent.includes("project.env"), "the agent sees whether, never what or where");
  writeFileSync(join(root, "release"), "");
  await waitFor(() => !existsSync(join(root, "release")), "the held turn never ended");
  assert.equal(config(), before, "opening the row and the refused calls changed nothing");

  // 3. the owner allows it on their phone; a voice note now reaches the agent as text
  const yes =await s.h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token: phone, body: JSON.stringify({ source: "file", id: offerId }) });
  assert.equal(yes.status, 200, JSON.stringify(yes.body));
  assert.equal((await s.owner("/api/config", { method: "PUT", body: JSON.stringify({ speech: { hearing: "openai" } }) })).status, 200);
  sent = world.sends.length;
  const turnsBefore = turnsOf(root).length;
  world.voice();
  await waitFor(() => turnsOf(root).slice(turnsBefore).find((turn) => turn.words.includes("Spoken words number 1")), "the transcript never reached the agent");
  assert.deepEqual(world.heard, [{ authorization: `Bearer ${KEY}`, model: "gpt-transcribe" }]);
  assert.equal(world.downloads.length, 1);
  assert.ok((await messages()).some((m) => JSON.stringify(m).includes("Spoken words number 1")), "and it is in the conversation");

  // 4. stopped and started again: the yes is still there, read back without the key
  await s.h.stop();
  s = await bloksServer(root, world, keys);
  const after1 = await s.ownerJson("/api/config");
  assert.deepEqual(after1.speech.hearingKey, { source: "file", label, found: true });
  assert.equal(after1.speech.hearing.engine, "openai");
  await s.owner(`/api/bots/${bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "PLEASE_HOLD what hears my voice notes now?" }) });
  const fresh = await waitFor(() => turnsOf(root).filter((turn) => turn.words.includes("PLEASE_HOLD"))[1], "no fresh turn after the restart");
  const read = await (await fetch(`${fresh.url}/api/agent/settings?category=workspace.voices`, { headers: { authorization: `Bearer ${fresh.token}`, origin: fresh.url } })).json();
  const field = (id: string) => read.fields?.find?.((f: any) => f.id === id) ?? JSON.stringify(read).includes(id);
  assert.ok(field("speech.hearingKey.source"), JSON.stringify(read).slice(0, 400));
  assert.match(JSON.stringify(read), /"speech\.hearingKey\.source"[^}]*"value":"file"/);
  assert.ok(!JSON.stringify(read).includes(KEY));
  writeFileSync(join(root, "release"), "");
  await waitFor(() => !existsSync(join(root, "release")), "the held turn never ended");
  const turnsNow = turnsOf(root).length;
  world.voice();
  await waitFor(() => turnsOf(root).slice(turnsNow).find((turn) => turn.words.includes("Spoken words number 2")), "after a restart, the transcript never reached the agent");

  // 5. A voice is already queued on download. Revoke before its dispatch:
  // the previously acquired transcriber must recheck the current binding.
  world.holdDownload();
  sent = world.sends.length;
  world.voice();
  await waitFor(() => world.downloads.length === 3, "the queued voice did not begin downloading");
  const no = await s.owner("/api/speech/hearing-key", { method: "DELETE" });
  assert.equal(no.status, 200);
  assert.equal(speechOnDisk(root).hearingKey, undefined);
  world.releaseDownload();
  await waitFor(() => world.sends.slice(sent).some((m) => /did not reach your agent/.test(m)), "queued voice was not refused after revocation");
  sent = world.sends.length;
  world.voice();
  await waitFor(() => world.sends.slice(sent).some((m) => /did not reach your agent/.test(m)), "taken back, and a voice note was not refused");
  await s.h.stop();
  s = await bloksServer(root, world, keys);
  const after2 = await s.ownerJson("/api/config");
  assert.equal(after2.speech.hearingKey, undefined, "taking it back lasts");
  assert.equal(after2.speech.hearingKeyOffer.label, label);
  sent = world.sends.length;
  world.voice();
  await waitFor(() => world.sends.slice(sent).some((m) => /did not reach your agent/.test(m)), "after a restart, a voice note was not refused");
  assert.equal(world.heard.length, 2, "OpenAI heard only the two notes sent while it was allowed");
  assert.equal(world.downloads.length, 3, "the queued voice downloaded but was not dispatched");

  // 6. and the key is nowhere: no setting, log, transcript or agent's environment
  assert.ok(!everything(join(root, ".bloks")).includes(KEY), "not in anything Bloks saved");
  assert.ok(!s.h.logs().includes(KEY), "not in the server's output");
  const envs = envsOf(root);
  assert.ok(envs.length >= 4, `every turn's environment was written down (${envs.length})`);
  for (const env of envs) assert.ok(!env.includes(KEY), "not in any agent's environment");
});
