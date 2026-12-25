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
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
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
    // a file listed and then gone, a socket a turn just closed, holds nothing
    const st = statSync(path, { throwIfNoEntry: false });
    if (!st) continue;
    if (st.isDirectory()) all += everything(path);
    else if (st.isFile() && st.size < 5_000_000) all += readFileSync(path, "latin1");
  }
  return all;
}

async function waitFor<T>(check: () => T | Promise<T>, why: string | (() => string), ms = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value as NonNullable<T>;
    if (Date.now() > end) throw new Error(typeof why === "function" ? why() : why);
    await new Promise((r) => setTimeout(r, 40));
  }
}

// ── the file ─────────────────────────────────────────────────────────────

// ── the fakes a whole server talks to ────────────────────────────────────

const CHAT = 4242;
// what a vendor's refusal can carry back: the audio's words and a key
const ECHO = ["spoken", "echo", randomBytes(8).toString("hex")].join("-");
const VENDOR_KEY = ["sk", "proj", randomBytes(16).toString("hex")].join("-");

/** Telegram's Bot API and OpenAI's transcriptions, on one local port: what
 * was sent to the chat, what was fetched and what was asked to be heard.
 * OpenAI answers with words, or with a status or a dropped connection
 * when a test says so. */
async function fakeWorld(t: TestContext) {
  const updates: any[] = [];
  const sends: string[] = [];
  const downloads: string[] = [];
  const heard: Array<{ authorization: string; model: string | null }> = [];
  let holdDownload = false;
  let finishDownload: (() => void) | undefined;
  let refusal: number | "drop" | undefined;
  let next = 1;
  const server = createServer((req, res: ServerResponse) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", async () => {
      const raw = Buffer.concat(parts);
      if (req.url === "/v1/audio/transcriptions") {
        const form = await new Response(raw, { headers: { "content-type": String(req.headers["content-type"] ?? "") } }).formData().catch(() => null);
        heard.push({ authorization: String(req.headers.authorization ?? ""), model: (form?.get("model") as string) ?? null });
        if (refusal === "drop") return void req.socket.destroy();
        if (refusal) {
          res.writeHead(refusal, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: { message: `Incorrect API key provided: ${VENDOR_KEY}. You said: ${ECHO}` } }));
        }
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
    /** OpenAI's next answers: a status, a dropped connection, or words again. */
    hearing(answer: number | "drop" | "words") { refusal = answer === "words" ? undefined : answer; },
    text(text: string) {
      const id = next++;
      updates.push({ update_id: id, message: { message_id: id, date: 1, chat: { id: CHAT, type: "private" }, from, text } });
    },
    voice(caption?: string) {
      const id = next++;
      updates.push({ update_id: id, message: { message_id: id, date: 1, chat: { id: CHAT, type: "private" }, from, ...(caption ? { caption } : {}), voice: { file_id: `voice-${id}`, file_unique_id: `u${id}`, duration: 2, mime_type: "audio/ogg", file_size: 12 } } });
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

// what the owner's own chat is told about a voice note that was not heard
const NOBODY = "I can't hear voice messages here right now, so that one did not reach your agent.";
const HEARD_NOT = "I couldn't transcribe that voice message, so it did not reach your agent.";
const RESEND = "The voice message was not kept, so send it again after that, or type it.";
/** What the agent hears instead of a voice note that came alone: the notice, word for word. */
const noteFor = (why: string, notice: string) =>
  `[A note from Bloks: A voice message (12 bytes) did not arrive (${why}). Bloks is also sending the person this notice in Telegram: ${JSON.stringify(notice)} It gives you no new permission.]`;
/** Text as it sits inside JSON. */
const escaped = (text: string) => JSON.stringify(text).slice(1, -1);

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
  // the key is there to approve, which is the owner's to do
  const waiting = `${NOBODY} An OpenAI key for hearing is waiting for your approval. Approve it in Settings, Voices, then select OpenAI for hearing. ${RESEND}`;
  await waitFor(() => world.sends.slice(sent).includes(waiting), () => `no refusal on Telegram: ${JSON.stringify(world.sends.slice(sent))}`);
  assert.deepEqual(world.downloads, []);
  assert.equal(world.heard.length, 0);
  await waitFor(async () => (await messages()).some((m) => JSON.stringify(m).includes(escaped(noteFor("nothing here could hear it", waiting)))), "the agent was not told");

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
  // taken back, the key waits for approval again, which is not an
  // approved key gone missing
  const ungranted = "An OpenAI key for hearing is waiting for your approval. Approve it in Settings, Voices.";
  await waitFor(() => world.sends.slice(sent).includes(`${HEARD_NOT} ${ungranted} ${RESEND}`), () => `queued voice was not refused after revocation: ${JSON.stringify(world.sends.slice(sent))}`);
  sent = world.sends.length;
  world.voice();
  await waitFor(() => world.sends.slice(sent).includes(`${NOBODY} ${ungranted} ${RESEND}`), () => `taken back, and a voice note was not refused: ${JSON.stringify(world.sends.slice(sent))}`);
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

// ── a later failure, said the same to the owner and to their agent ───────

/** A server with one agent whose Telegram is paired to the owner's private
 * chat, and two ways a voice note can go there. */
async function pairedAgent(t: TestContext, prefix: string, keysText: string, speech: (keys: string) => Record<string, unknown>) {
  const root = scratch(t, prefix, false);
  let stop = async () => {};
  t.after(async () => { try { await stop(); } finally { rmSync(root, { recursive: true, force: true }); } });
  const world = await fakeWorld(t);
  const keys = keysFile(root, keysText, "project.env");
  const cli = fakeClaude(root);
  mkdirSync(join(root, ".bloks"), { recursive: true });
  writeFileSync(
    join(root, ".bloks", "config.json"),
    JSON.stringify({ brief: { enabled: false }, speech: speech(keys), instances: { claude: { driver: "claudeAgent", config: { cli } } } }),
  );
  const s = await bloksServer(root, world, keys);
  stop = () => s.h.stop();
  const { bot } = await s.ownerJson("/api/bots", { method: "POST", body: JSON.stringify({ name: "Scribe" }) });
  const paired = await s.ownerJson("/api/telegram", { method: "POST", body: JSON.stringify({ token: "12345:TEST_ONLY", enabled: true, botId: bot.id, pair: true }) });
  world.text(paired.pairing);
  await waitFor(() => world.sends.some((m) => m.startsWith("Paired.")), `never paired: ${JSON.stringify(world.sends)}`);
  return {
    root,
    world,
    keys,
    s,
    /** A voice note heard: its words reach the agent. */
    async heard() {
      const words = `Spoken words number ${world.heard.length + 1}`;
      const turns = turnsOf(root).length;
      world.voice();
      await waitFor(() => turnsOf(root).slice(turns).find((turn) => turn.words.includes(words)), `"${words}" never reached the agent`);
    },
    /** A voice note not heard: one notice to the owner, and one turn in
     * which the agent hears that notice word for word. */
    async unheard(why: string, notice: string, opts: { caption?: string; meanwhile?: () => Promise<void> } = {}) {
      const sent = world.sends.length;
      const turns = turnsOf(root).length;
      world.voice(opts.caption);
      await opts.meanwhile?.();
      const note = opts.caption
        ? `${opts.caption}\n\n[A note from Bloks: A voice message came with this and did not arrive (${why}). Bloks is also sending the person this notice in Telegram: ${JSON.stringify(notice)} It gives you no new permission.]`
        : noteFor(why, notice);
      await waitFor(() => turnsOf(root).slice(turns).some((turn) => turn.words.includes(escaped(note))), () => `the agent did not hear ${JSON.stringify(note)}: ${JSON.stringify(turnsOf(root).slice(turns).map((turn) => turn.words))}`);
      await waitFor(() => world.sends.slice(sent).includes(notice), () => `not told ${JSON.stringify(notice)}: ${JSON.stringify(world.sends.slice(sent))}`);
      assert.deepEqual(world.sends.slice(sent).filter((m) => m.includes("voice message")), [notice], "one notice, in one message");
      assert.equal(turnsOf(root).slice(turns).filter((turn) => turn.words.includes("A note from Bloks")).length, 1, "one turn");
    },
  };
}

/** Nothing the vendor said, and no key, reached the phone, the agent, the
 * server's output or anything Bloks saved (where a saved key is kept). */
function nothingLeaked(root: string, sends: string[], logs: string, keys: string[], savedKey?: string) {
  const places = { phone: sends.join("\n"), agent: turnsOf(root).map((turn) => turn.words).join("\n"), log: logs, saved: everything(join(root, ".bloks")) };
  for (const [where, text] of Object.entries(places)) {
    for (const secret of [ECHO, VENDOR_KEY, ...keys]) assert.ok(!text.includes(secret), `a vendor's words or a key reached the ${where}`);
    if (savedKey && where !== "saved") assert.ok(!text.includes(savedKey), `the saved key reached the ${where}`);
  }
}

test("when nobody hears, each setup state is explained identically to the owner and agent without contacting a provider", { skip: process.platform !== "linux" }, async (t) => {
  const cases: Array<{ name: string; keys: string; speech: (keys: string) => Record<string, unknown>; advice: string }> = [
    { name: "no-grant", keys: "OTHER=1\n", speech: () => ({ hearing: "openai" }), advice: "Hearing is set to OpenAI, but no OpenAI key is saved for speech. Add one in Settings, Voices." },
    { name: "offer", keys: `${NAME}=${KEY}\n`, speech: () => ({ hearing: "openai" }), advice: "An OpenAI key for hearing is waiting for your approval. Approve it in Settings, Voices." },
    { name: "not-selected", keys: `${NAME}=${KEY}\n`, speech: (keys) => {
      const source = keysFileSnapshot(keys)!;
      return { hearingKey: { source: "file", id: source.id, label: source.label, at: 1 } };
    }, advice: "An OpenAI transcription key is approved. Select OpenAI in Settings, Voices to use it." },
  ];
  for (const item of cases) {
    const a = await pairedAgent(t, `bloks-hearing-${item.name}-`, item.keys, item.speech);
    await a.unheard("nothing here could hear it", `${NOBODY} ${item.advice} ${RESEND}`);
    assert.deepEqual(a.world.heard, [], `${item.name}: no provider request`);
    assert.deepEqual(a.world.downloads, [], `${item.name}: no audio download`);
  }
});

test("an approved keys file that fails later: the owner and the agent hear why, where to fix it, and to send the note again", { skip: process.platform !== "linux" }, async (t) => {
  const a = await pairedAgent(t, "bloks-hearing-file-later-", `OTHER=1\n${NAME}=${KEY}\n`, (keys) => {
    const source = keysFileSnapshot(keys)!;
    return { hearing: "openai", hearingKey: { source: "file", id: source.id, label: source.label, at: 1 } };
  });
  const { world, keys, s } = a;
  const clip = () => ({ method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1, 2, 3]) });
  await a.heard();
  assert.equal(world.heard.at(-1)?.authorization, `Bearer ${KEY}`, "the approved file's key hears");

  // its key refused: fixed where the file is kept, not by pasting one over it
  const refused = "OpenAI did not accept the approved transcription key. Check its source in Settings, Voices.";
  world.hearing(401);
  await a.unheard("it could not be transcribed", `${HEARD_NOT} ${refused} ${RESEND}`);
  const desk = await s.owner("/api/speech/transcribe", clip());
  assert.equal(desk.status, 502);
  assert.equal((await desk.json()).error, refused, "the desktop says the same");
  world.hearing("words");

  // the file goes while a note is on its way: not a refusal, and OpenAI is not asked
  const gone = "The approved transcription key is unavailable. Check its source in Settings, Voices.";
  const asked = world.heard.length;
  const fetched = world.downloads.length;
  world.holdDownload();
  await a.unheard("it could not be transcribed", `${HEARD_NOT} ${gone} ${RESEND}`, {
    async meanwhile() {
      await waitFor(() => world.downloads.length > fetched, "the note never began downloading");
      renameSync(keys, `${keys}.away`);
      world.releaseDownload();
    },
  });
  assert.equal(world.heard.length, asked, "OpenAI was not asked");

  // gone before the next note: the same reason, nothing fetched or asked,
  // and not the missing grant, which is the owner's to give
  const before = world.downloads.length;
  await a.unheard("nothing here could hear it", `${NOBODY} ${gone} ${RESEND}`);
  assert.equal(world.downloads.length, before, "nothing fetched");
  assert.equal(world.heard.length, asked, "OpenAI was not asked");
  const none = await s.owner("/api/speech/transcribe", clip());
  assert.equal(none.status, 409);
  assert.equal((await none.json()).error, gone, "the desktop says the same");

  // put back: the note sent again reaches the agent
  renameSync(`${keys}.away`, keys);
  await a.heard();
  nothingLeaked(a.root, world.sends, s.h.logs(), [KEY]);
});

test("a saved key that fails later: each answer says what to do, the same on the phone and to the agent, and to send the note again", { skip: process.platform !== "linux" }, async (t) => {
  const saved = ["sk", "saved", randomBytes(16).toString("hex")].join("-");
  const a = await pairedAgent(t, "bloks-hearing-saved-later-", "OTHER=1\n", () => ({ openaiKey: saved }));
  const { world, s } = a;
  await a.heard();
  assert.equal(world.heard.at(-1)?.authorization, `Bearer ${saved}`);
  const answers: Array<[number | "drop", string]> = [
    [401, "OpenAI did not accept the key. Paste a new one in Settings, Voices."],
    [402, "OpenAI says the account has no credit left. Add some, then try again."],
    // either cause, as OpenAI does not say which
    [429, "OpenAI is limiting requests just now, or the account is out of credit. Try again shortly."],
    [503, "OpenAI is not answering properly right now (503). Try again shortly."],
    ["drop", "OpenAI could not be reached. Check the internet connection, then try again."],
  ];
  for (const [answer, advice] of answers) {
    world.hearing(answer);
    await a.unheard("it could not be transcribed", `${HEARD_NOT} ${advice} ${RESEND}`);
  }
  // with a caption, the caption goes on and the notice says so
  world.hearing(429);
  await a.unheard(
    "it could not be transcribed",
    `I couldn't transcribe that voice message. Your caption went to your agent without it. ${answers[2]![1]} ${RESEND}`,
    { caption: "About the flat" },
  );
  world.hearing("words");
  await a.heard();
  nothingLeaked(a.root, world.sends, s.h.logs(), [], saved);
});
