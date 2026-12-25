// A Telegram request held by drain returns to its own chat after restart.
// Every server, engine and Telegram account here is an isolated fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { startHarness } from "./helpers/server.ts";
import { agentOn, idle, messagesOf, PICKUP, waitFor } from "./helpers/turns.ts";
import { TelegramReturns } from "../server/telegram-returns.ts";
import { extractUi } from "../server/genui.ts";
import type { Message, Store } from "../server/store.ts";
import { splitAttachments } from "../src/lib/attachments.ts";

const CHAT = 10101;
const OTHER_CHAT = 20202;
// A URL, not a path: NODE_OPTIONS splits on spaces, and a checkout under
// a folder with a space in its name would hand node half a path.
const preload = new URL("./helpers/telegram-fetch.mjs", import.meta.url).href;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const saved = (text: string) => text.startsWith("Your message is saved.");

async function telegramStub(t: TestContext) {
  const state = {
    updates: [] as any[],
    next: 1,
    sends: [] as { chat_id: number; text: string }[],
    accepted: [] as { chat_id: number; text: string }[],
    failPart: 0,
    failure: "refused" as "refused" | "dropped",
    answerParts: 0,
    held: false,
    release: [] as (() => void)[],
    getFiles: 0,
  };
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/file/bot")) return void res.end(Buffer.from([1, 2, 3, 4, 5]));
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      const body = JSON.parse(raw || "{}");
      res.setHeader("content-type", "application/json");
      const reply = (result: unknown) => res.end(JSON.stringify({ ok: true, result }));
      if (req.url?.endsWith("/getMe")) return reply({ id: 12345, is_bot: true, username: "PlanningBot" });
      if (req.url?.endsWith("/getFile")) { state.getFiles++; return reply({ file_path: "files/clip.mp4", file_size: 5 }); }
      if (req.url?.endsWith("/getUpdates")) return void setTimeout(() =>
        reply(state.updates.filter((u) => u.update_id >= body.offset)), 50);
      if (req.url?.endsWith("/sendMessage")) {
        state.sends.push(body);
        const answer = !saved(body.text) && !body.text.startsWith("Paired.");
        if (answer && ++state.answerParts === state.failPart) {
          if (state.failure === "dropped") return res.destroy();
          res.statusCode = 403;
          return res.end(JSON.stringify({ ok: false }));
        }
        const finish = () => { state.accepted.push(body); reply({ message_id: state.accepted.length }); };
        if (answer && state.held) return void state.release.push(finish);
        return finish();
      }
      reply(true);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { state.release.forEach((f) => f()); server.closeAllConnections(); server.close(); });
  return {
    state,
    url: `http://127.0.0.1:${(server.address() as any).port}`,
    push(text: string, chatId = CHAT, replyTo?: unknown) {
      state.updates.push({ update_id: state.next++, message: { chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false, first_name: "Sam" }, text, ...(replyTo ? { reply_to_message: replyTo } : {}) } });
    },
    pushFile(chatId = CHAT) {
      state.updates.push({ update_id: state.next++, message: { chat: { id: chatId, type: "private" }, from: { id: chatId, is_bot: false, first_name: "Sam" }, caption: "FILE_REQUEST",
        video: { file_id: "test-clip", file_size: 5, mime_type: "video/mp4" } } });
    },
    answers: () => state.accepted.filter((m) => !saved(m.text) && !m.text.startsWith("Paired.")),
  };
}

async function provider(t: TestContext) {
  const state = { calls: [] as string[], held: [] as ((text: string, error?: number) => void)[], immediate: false, text: "ANSWER" };
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => raw += chunk);
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "grok-4" }] }));
      state.calls.push(raw);
      const finish = (text: string, error = 0) => {
        if (error) { res.statusCode = error; return res.end(JSON.stringify({ error: { message: error === 429 ? "quota exceeded" : "synthetic failure" } })); }
        res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: text } }] }));
      };
      if (state.immediate) finish(state.text);
      else state.held.push(finish);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { state.held.forEach((f) => f("cleanup")); server.closeAllConnections(); server.close(); });
  return { state, port: (server.address() as any).port as number };
}

async function fixture(t: TestContext, nativeScript?: string, more: Record<string, string> = {}) {
  const dataRoot = mkdtempSync(join(tmpdir(), "bloks-telegram-drain-"));
  const tg = await telegramStub(t);
  const engine = await provider(t);
  if (nativeScript) {
    mkdirSync(join(dataRoot, ".bloks"), { recursive: true });
    writeFileSync(join(dataRoot, ".bloks", "config.json"), JSON.stringify({
      instances: { claude: { driver: "claudeAgent", config: { cli: join(dataRoot, "fake-claude.mjs") } } },
    }));
    writeFileSync(join(dataRoot, "fake-claude.mjs"), `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
if (process.argv[2] === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (process.argv[2] === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
const root = ${JSON.stringify(dataRoot)};
const n = (existsSync(root + "/spawns") ? Number(readFileSync(root + "/spawns", "utf8")) : 0) + 1;
writeFileSync(root + "/spawns", String(n));
const out = (frame) => console.log(JSON.stringify(frame));
const say = (text) => out({ type: "assistant", message: { content: [{ type: "text", text }] } });
const nap = (ms) => new Promise((r) => setTimeout(r, ms));
let lines = [], buf = "";
process.stdin.on("data", (c) => {
  buf += c;
  for (let i = buf.indexOf("\\n"); i >= 0; i = buf.indexOf("\\n")) {
    const line = buf.slice(0, i); buf = buf.slice(i + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (frame.type !== "user") continue;
    const text = String(frame.message?.content ?? "");
    appendFileSync(root + "/heard-" + n, text + "\\n"); lines.push(text);
  }
});
const next = async () => { while (!lines.length) await nap(20); return lines.shift(); };
const prompt = await next();
out({ type: "system", subtype: "init", session_id: "test-session", model: "claude-sonnet-5" });
${nativeScript}
out({ type: "result", subtype: "success", is_error: false, num_turns: 1, duration_api_ms: 100, total_cost_usd: 0, session_id: "test-session", result: "Done" });
setTimeout(() => process.exit(0), 50);
`, { mode: 0o755 });
  }
  const env = {
    HOME: dataRoot, NODE_OPTIONS: `--import=${preload}`, BLOKS_TEST_TELEGRAM_URL: tg.url,
    OPENAI_API_KEY: "", ANTHROPIC_API_KEY: "", ELEVENLABS_API_KEY: "",
    // a failed turn is asked again after this wait (GitHub 284)
    BLOKS_RETRY_WAIT_MS: "200",
    ...more,
  };
  let h = await startHarness(env);
  const bot = await agentOn(h, engine.port, "Planning");
  if (nativeScript) await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({
    modelSelection: { instanceId: "claude", model: "claude-sonnet-5" },
  }) });
  const paired = await h.json("/api/telegram", { method: "POST", body: JSON.stringify({
    token: "12345:TEST_ONLY_TOKEN", enabled: true, botId: bot.id, pair: true,
  }) });
  assert.ok(paired.pairing, JSON.stringify(paired));
  tg.push(paired.pairing);
  assert.ok(await waitFor(() => tg.state.accepted.some((m) => m.text.startsWith("Paired."))), "stub chat never paired");
  t.after(async () => { await h.crash(); rmSync(dataRoot, { recursive: true, force: true }); });
  return {
    dataRoot, tg, engine, bot, env,
    get h() { return h; },
    async reboot() { await h.crash(); h = await startHarness(env); return h; },
    async queue(text = "DRAIN_REQUEST", replyTo?: unknown) {
      await h.json("/api/maintenance/drain", { method: "POST", body: JSON.stringify({ seconds: 60 }) });
      tg.push(text, CHAT, replyTo);
      const message = await waitFor(async () => (await messagesOf(h, bot)).find((m) => m.role === "user" && m.text === text));
      assert.ok(message, "drain intake did not save the message");
      assert.ok(await waitFor(() => tg.state.accepted.some((m) => saved(m.text))), "no saved notice");
      return message;
    },
  };
}

test("a Telegram file is saved by real wiring, queued through drain and returned to its chat", async (t) => {
  const f = await fixture(t);
  f.tg.pushFile(OTHER_CHAT);
  f.tg.pushFile(OTHER_CHAT);
  const waiting = "The owner has been asked to let you in. Please wait for their answer.";
  assert.ok(await waitFor(() => f.tg.state.accepted.some((m) => m.text === waiting)));
  await sleep(200);
  assert.equal(f.tg.state.accepted.filter((m) => m.text === waiting).length, 1);
  assert.equal(f.tg.state.getFiles, 0, "unpaired files are never downloaded");
  await f.h.json("/api/maintenance/drain", { method: "POST", body: JSON.stringify({ seconds: 60 }) });
  f.tg.pushFile();
  const request = await waitFor(async () => (await messagesOf(f.h, f.bot)).find((m) => m.role === "user" && m.text.includes("FILE_REQUEST")));
  assert.ok(request, "the real Inbox did not queue the file");
  assert.equal(request.queued, true);
  assert.equal(request.telegramReply.chatId, CHAT);
  assert.equal(f.tg.state.getFiles, 1);
  assert.equal(f.engine.state.calls.length, 0);
  const { display, files } = splitAttachments(request.text);
  assert.equal(display, "FILE_REQUEST");
  assert.equal(files.length, 1);
  assert.ok(files[0]!.startsWith(join(f.dataRoot, ".bloks", "attachments") + "/"));
  assert.ok(files[0]!.endsWith(".mp4"));
  assert.deepEqual([...readFileSync(files[0]!)], [1, 2, 3, 4, 5]);
  f.engine.state.immediate = true;
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.state.accepted.some((m) => m.chat_id === CHAT && m.text === "ANSWER")));
  assert.ok(f.engine.state.calls.some((call) => call.includes("FILE_REQUEST") && call.includes(files[0]!)), "the engine did not receive the file path");
  assert.equal((await messagesOf(f.h, f.bot)).find((m) => m.id === request.id).telegramReply.state, "sent");
});

test("drain intake keeps its chat and task through restart, returns once, and never subscribes to later turns", async (t) => {
  const f = await fixture(t);
  const request = await f.queue();
  assert.equal(request.telegramReply.chatId, CHAT);
  assert.equal(request.queued, true);
  assert.equal(f.engine.state.calls.length, 0);
  const { bot } = await f.h.json(`/api/bots/${f.bot.id}/tasks`, { method: "POST", body: JSON.stringify({ title: "Elsewhere" }) });
  assert.notEqual(bot.activeTaskId, f.bot.threadId);
  f.engine.state.immediate = true;
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 1), "no return after restart");
  assert.deepEqual(f.tg.answers().map(({ chat_id, text }) => ({ chat_id, text })), [{ chat_id: CHAT, text: "ANSWER" }]);
  assert.equal((await messagesOf(f.h, f.bot)).find((m) => m.id === request.id).telegramReply.state, "sent");
  await f.reboot();
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "UNRELATED", taskId: f.bot.threadId }) });
  assert.ok(await idle(f.h, f.bot));
  await sleep(250);
  assert.equal(f.tg.answers().length, 1);
});

test("drain-held words and compact recover as separate turns and return each answer once", async (t) => {
  const f = await fixture(t, `say(prompt.startsWith("/compact") ? "COMPACT_ANSWER" : "WORDS_ANSWER");`);
  const words = await f.queue("ORDINARY_DRAIN_WORDS");
  const command = await f.queue("/compact ORIGINAL_ARG");
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 2));
  assert.deepEqual(f.tg.answers().map((m) => [m.chat_id, m.text]), [[CHAT, "WORDS_ANSWER"], [CHAT, "COMPACT_ANSWER"]]);
  assert.equal(readFileSync(join(f.dataRoot, "heard-1"), "utf8").trim(), "ORDINARY_DRAIN_WORDS");
  assert.equal(readFileSync(join(f.dataRoot, "heard-2"), "utf8").trim(), "/compact ORIGINAL_ARG");
  const after = await messagesOf(f.h, f.bot);
  assert.equal(after.find((m) => m.id === words.id).telegramReply.state, "sent");
  assert.equal(after.find((m) => m.id === command.id).telegramReply.state, "sent");
  await f.reboot();await sleep(250);
  assert.equal(f.tg.answers().length, 2);
});

test("a cut-off pickup binds only ordinary drain messages and leaves compact for its own return", async (t) => {
  const f = await fixture(t, `
if(n===1){say("ORIGINAL_WORKING");await nap(15000);}
else say(prompt.startsWith("/compact") ? "COMPACT_ANSWER" : "PICKUP_ANSWER");
`);
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "OLD_WORK" }) });
  assert.ok(await waitFor(() => (awaitCount() >= 1)));
  function awaitCount(){try{return Number(readFileSync(join(f.dataRoot,"spawns"),"utf8"));}catch{return 0;}}
  const words = await f.queue("NEW_DRAIN_WORDS");
  const command = await f.queue("/compact ORIGINAL_ARG");
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 2));
  const pickup = readFileSync(join(f.dataRoot, "heard-2"), "utf8");
  assert.match(pickup, /NEW_DRAIN_WORDS/);assert.doesNotMatch(pickup, /\/compact/);
  assert.equal(readFileSync(join(f.dataRoot, "heard-3"), "utf8").trim(), "/compact ORIGINAL_ARG");
  assert.deepEqual(f.tg.answers().map((m) => [m.chat_id, m.text]), [[CHAT, "PICKUP_ANSWER"], [CHAT, "COMPACT_ANSWER"]]);
  const after = await messagesOf(f.h, f.bot);
  assert.equal(after.find((m) => m.id === words.id).telegramReply.state, "sent");
  assert.equal(after.find((m) => m.id === command.id).telegramReply.state, "sent");
});

test("two restarts before queue recovery leave one request and one return", async (t) => {
  const f = await fixture(t);
  const request = await f.queue();
  await f.h.crash();
  for (let n = 0; n < 2; n++) {
    const child = spawn(process.execPath, ["server/index.ts"], { cwd: process.cwd(), env: {
      ...process.env, ...f.env, PATH: "/nonexistent", BLOKS_PORT: String(40000 + Math.floor(Math.random() * 15000)),
      BLOKS_TEST_STOP_BEFORE_RECOVERY: "1", BLOKS_TEST_PARENT_PID: String(process.pid), XAI_API_KEY: "", GEMINI_API_KEY: "", COMPOSIO_KEY: "", BOX_TOKEN: "",
      BLOKS_PRICES_URL: "http://127.0.0.1:9/api/v1/models",
    }, stdio: ["ignore", "pipe", "pipe"] });
    let output = "";
    child.stdout!.on("data", (c) => output += c);
    child.stderr!.on("data", (c) => output += c);
    t.after(() => child.kill("SIGKILL"));
    try {
      assert.ok(await waitFor(() => output.includes("bloks server on http://")), output);
      const row = JSON.parse(readFileSync(join(f.dataRoot, ".bloks", `messages-${f.bot.threadId}.json`), "utf8")).find((m: any) => m.id === request.id);
      assert.equal(row.queued, true);
      assert.equal(row.telegramReply.state, "queued");
      assert.equal(f.engine.state.calls.length, 0);
    } finally {
      const ended = new Promise<void>((resolve) => child.once("exit", () => resolve()));
      child.kill("SIGKILL"); await ended;
    }
  }
  f.engine.state.immediate = true;
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.engine.state.calls.length, 1);
});

test("a running drain request returns only its continuation's answer after another restart", async (t) => {
  const f = await fixture(t);
  await f.queue();
  await f.reboot();
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
  assert.equal(f.tg.answers().length, 0);
  f.engine.state.immediate = true;
  f.engine.state.text = "CONTINUED";
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "CONTINUED");
  assert.ok(f.engine.state.calls[1].includes(PICKUP));
});

test("a continuation cut off again cannot send an unrelated later answer to the old chat", async (t) => {
  const f = await fixture(t);
  const request = await f.queue();
  await f.reboot();
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1), "T1 never started");
  await f.reboot();
  assert.ok(await waitFor(() => f.engine.state.calls.length === 2), "T2 continuation never started");
  assert.ok(f.engine.state.calls[1].includes(PICKUP));
  await f.reboot();
  assert.ok(await idle(f.h, f.bot));
  assert.equal(f.engine.state.calls.length, 2);
  const afterRestart = await messagesOf(f.h, f.bot);
  f.engine.state.immediate = true;
  f.engine.state.text = "UNRELATED_ANSWER";
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "UNRELATED", taskId: f.bot.threadId }) });
  assert.ok(await idle(f.h, f.bot));
  assert.ok((await messagesOf(f.h, f.bot)).some((m) => m.role === "bot" && m.kind === "text" && m.text === "UNRELATED_ANSWER"));
  await sleep(250);
  assert.equal(f.tg.answers().length, 0, "an unrelated app answer was sent to the old chat");
  assert.equal(afterRestart.find((m) => m.id === request.id).telegramReply.state, "failed");
  assert.equal(afterRestart.filter((m) => m.kind === "notice" && m.text.includes("no turn to continue")).length, 1);
  await f.reboot();
  assert.equal((await messagesOf(f.h, f.bot)).filter((m) => m.kind === "notice" && m.text.includes("no turn to continue")).length, 1);
  assert.equal(f.tg.answers().length, 0);
});

test("calling off drain combines two same-chat requests into one answer and keeps edits server-owned", async (t) => {
  const f = await fixture(t);
  const first = await f.queue("FIRST");
  const patched = await f.h.json(`/api/threads/${f.bot.threadId}/messages/${first.id}`, { method: "PATCH", body: JSON.stringify({
    text: "EDITED", telegramReply: { chatId: OTHER_CHAT, state: "queued" }, chatId: OTHER_CHAT,
  }) });
  assert.equal(patched.message.telegramReply.chatId, CHAT);
  f.tg.push("SECOND");
  assert.ok(await waitFor(async () => (await messagesOf(f.h, f.bot)).find((m) => m.text === "SECOND")));
  f.engine.state.immediate = true;
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.ok(f.engine.state.calls[0].includes("EDITED"));
  assert.ok(f.engine.state.calls[0].includes("SECOND"));
  assert.equal(f.tg.answers()[0].chat_id, CHAT);
  await f.h.json("/api/maintenance/drain", { method: "POST" });
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({
    text: "CLIENT_FAKE", telegramReply: { chatId: CHAT, state: "queued" }, chatId: CHAT,
  }) });
  assert.equal((await messagesOf(f.h, f.bot)).find((m) => m.text === "CLIENT_FAKE").telegramReply, undefined);
});

test("a queued same-chat follow-up after restart receives its own answer, not two overlapping answers", async (t) => {
  const f = await fixture(t);
  await f.queue("FIRST"); await f.reboot();
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
  f.tg.push("FOLLOWUP");
  assert.ok(await waitFor(async () => (await messagesOf(f.h, f.bot)).find((m) => m.text === "FOLLOWUP" && m.queued)));
  f.engine.state.held.shift()!("FIRST_ANSWER");
  assert.ok(await waitFor(() => f.engine.state.calls.length === 2));
  f.engine.state.held.shift()!("FOLLOWUP_ANSWER");
  assert.ok(await waitFor(() => f.tg.answers().length === 2));
  assert.deepEqual(f.tg.answers().map((m) => m.text), ["FIRST_ANSWER", "FOLLOWUP_ANSWER"]);
});

test("a steered same-chat follow-up after restart has one answer for the consuming native turn", async (t) => {
  const f = await fixture(t, `say("Working"); const more = await next(); say("Both: " + more);`);
  await f.queue(); await f.reboot();
  assert.ok(await waitFor(async () => (await messagesOf(f.h, f.bot)).some((m) => m.text === "Working")));
  f.tg.push("FOLLOWUP");
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "Both: FOLLOWUP");
  assert.ok((await messagesOf(f.h, f.bot)).some((m) => m.text === "Working"), "the earlier note stays in the app");
  assert.equal(readFileSync(join(f.dataRoot, "spawns"), "utf8"), "1");
  await sleep(300);
  assert.equal(f.tg.answers().length, 1);
});

test("a queued drain request joins a cut-off turn and returns its immediate continuation answer", async (t) => {
  const f = await fixture(t);
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "OLD_WORK" }) });
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
  await f.queue("NEW_DRAIN_REQUEST");
  f.engine.state.immediate = true; f.engine.state.text = "QUICK_JOIN";
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.ok(f.engine.state.calls[1].includes(PICKUP));
  assert.ok(f.engine.state.calls[1].includes("NEW_DRAIN_REQUEST"));
  assert.equal(f.tg.answers()[0].text, "QUICK_JOIN");
});

test("a sleep handover leaves the return bound until the pickup settles", async (t) => {
  const f = await fixture(t);
  await f.queue();
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.held.length === 1));
  await f.h.json("/api/power", { method: "POST", body: JSON.stringify({ state: "suspend" }) });
  await f.h.json("/api/power", { method: "POST", body: JSON.stringify({ state: "resume" }) });
  f.engine.state.immediate = true; f.engine.state.text = "AFTER_SLEEP";
  f.engine.state.held.shift()!("", 400);
  assert.equal(f.tg.answers().length, 0);
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "AFTER_SLEEP");
  assert.ok(f.engine.state.calls[1].includes("went to sleep"));
});

test("a backup handover leaves the return bound until the backup settles", async (t) => {
  const f = await fixture(t, `say("BACKUP_ANSWER");`);
  await f.h.fetch(`/api/bots/${f.bot.id}`, { method: "PATCH", body: JSON.stringify({
    modelSelection: { instanceId: "grok", model: "grok-4" },
    backupSelection: { instanceId: "claude", model: "claude-sonnet-5" },
  }) });
  await f.queue();
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.held.length === 1));
  f.engine.state.held.shift()!("", 429);
  assert.equal(f.tg.answers().length, 0);
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "BACKUP_ANSWER");
});

test("an engine rebuild keeps the return for the pickup instead of its first settle", async (t) => {
  const f = await fixture(t);
  await f.queue(); await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
  f.engine.state.immediate = true; f.engine.state.text = "AFTER_REBUILD";
  await f.h.json("/api/providers/grok/connect", { method: "POST", body: JSON.stringify({ key: "test-key-2", url: `http://127.0.0.1:${f.engine.port}` }) });
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "AFTER_REBUILD");
});

// The card of what a turn changed photographs the folder, and the lane is
// busy until it has: longer than the pickup's own delay in a large one. The
// refusal that met went out as the answer. Git is where the time goes, so
// here it is slow from the moment the engine is rebuilt.
test("a pickup waits for a folder that is slow to photograph, and is never refused as already running", { skip: process.platform === "win32" }, async (t) => {
  const bin = mkdtempSync(join(tmpdir(), "bloks-slow-git-"));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  writeFileSync(join(bin, "git"), `#!/bin/sh\n[ -e "${bin}/slow" ] && /bin/sleep 3\nexit 1\n`, { mode: 0o755 });
  const f = await fixture(t, undefined, { PATH: bin });
  await f.queue(); await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
  f.engine.state.immediate = true; f.engine.state.text = "AFTER_REBUILD";
  writeFileSync(join(bin, "slow"), "");
  await f.h.json("/api/providers/grok/connect", { method: "POST", body: JSON.stringify({ key: "test-key-2", url: `http://127.0.0.1:${f.engine.port}` }) });
  assert.ok(await waitFor(() => f.tg.answers().length >= 1, 20_000));
  assert.deepEqual(f.tg.answers().map((said) => said.text), ["AFTER_REBUILD"]);
});

test("a consuming turn that cannot start sends the ordinary refusal once", async (t) => {
  const f = await fixture(t);
  await f.queue();
  await f.h.json(`/api/bots/${f.bot.id}/wheel`, { method: "POST", body: JSON.stringify({ why: "fixture hold" }) });
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.match(f.tg.answers()[0].text, /Could not answer:.*Hand the wheel back/);
  assert.equal(f.engine.state.calls.length, 0);
});

test("a consuming turn stopped by a missing project folder sends why, not an empty answer", async (t) => {
  const f = await fixture(t);
  await f.queue();
  await f.h.json("/api/projects", { method: "POST", body: JSON.stringify({
    name: "Atlas", folders: ["/nonexistent/bloks-test-atlas"], memberIds: [f.bot.id],
  }) });
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  // it used to say "(the agent finished without saying anything)"
  assert.match(f.tg.answers()[0].text, /Atlas points at \/nonexistent\/bloks-test-atlas/);
  assert.equal(f.engine.state.calls.length, 0);
  await sleep(250);
  assert.equal(f.tg.answers().length, 1);
});

test("a failed consuming turn keeps its return for the retry, and sends that answer once", async (t) => {
  const f = await fixture(t);
  await f.queue(); await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.held.length === 1));
  f.engine.state.held.shift()!("", 400);
  assert.ok(await waitFor(() => f.engine.state.held.length === 1), "the failed turn was not asked again");
  assert.equal(f.tg.answers().length, 0);
  f.engine.state.held.shift()!("RETRIED_ANSWER");
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "RETRIED_ANSWER");
  assert.equal(f.engine.state.calls.length, 2);
  await sleep(250);
  assert.equal(f.tg.answers().length, 1);
});

test("a failed consuming turn whose retry fails too returns its error notice once", async (t) => {
  const f = await fixture(t);
  await f.queue(); await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.held.length === 1));
  f.engine.state.held.shift()!("", 400);
  assert.ok(await waitFor(() => f.engine.state.held.length === 1));
  f.engine.state.held.shift()!("", 400);
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.match(f.tg.answers()[0].text, /synthetic failure/);
  assert.equal(f.engine.state.calls.length, 2);
});

test("a consuming turn with neither text nor a notice keeps the empty-answer fallback", async (t) => {
  const f = await fixture(t);
  await f.queue(); await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.engine.state.held.length === 1));
  f.engine.state.held.shift()!("");
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.tg.answers()[0].text, "(the agent finished without saying anything)");
  assert.equal(f.engine.state.calls.length, 1);
});

for (const missing of ["none", "unpaired"] as const) test(`a recovered request with ${missing} Telegram configuration stays visibly unresolved`, async (t) => {
  const f = await fixture(t);
  const request = await f.queue(); await f.h.crash();
  const file = join(f.dataRoot, ".bloks", "config.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  if (missing === "none") delete cfg.telegram;
  else Object.assign(cfg.telegram.bots[f.bot.id], { chatIds: [], ownerUserId: undefined, ownerChatId: undefined });
  writeFileSync(file, JSON.stringify(cfg));
  f.engine.state.immediate = true;
  await f.reboot();
  const failed = await waitFor(async () => (await messagesOf(f.h, f.bot)).find((m) => m.id === request.id && m.telegramReply.state === "failed"));
  assert.ok(failed);
  assert.ok((await messagesOf(f.h, f.bot)).some((m) => m.kind === "notice" && m.text.includes(missing === "none" ? "Telegram connection changed" : "not configured for the chat")));
  if (missing === "none") {
    assert.equal(failed.queued, false);
    assert.equal(failed.unsent, true);
    assert.equal(f.engine.state.calls.length, 0, "a retired connection must not dispatch its recovered queue");
  }
  assert.equal(f.tg.answers().length, 0);
  await f.reboot(); await sleep(200);
  assert.equal(f.tg.answers().length, 0);
});

test("startup defines bound-without-turn, sending, sent, failed and uncertain without replay", async (t) => {
  const f = await fixture(t);
  const request = await f.queue(); await f.h.crash();
  const file = join(f.dataRoot, ".bloks", `messages-${f.bot.threadId}.json`);
  const rows = JSON.parse(readFileSync(file, "utf8"));
  for (const state of ["bound", "sending", "sent", "failed", "uncertain"]) rows.push({
    ...request, id: `fixture-${state}`, text: `STATE_${state}`, queued: false,
    telegramReply: { chatId: CHAT, state, after: request.id },
  });
  writeFileSync(file, JSON.stringify(rows));
  f.engine.state.immediate = true;
  await f.reboot();
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  const after = await messagesOf(f.h, f.bot);
  for (const [original, expected] of [["bound", "failed"], ["sending", "uncertain"], ["sent", "sent"], ["failed", "failed"], ["uncertain", "uncertain"]]) {
    assert.equal(after.find((m) => m.id === `fixture-${original}`).telegramReply.state, expected);
  }
  assert.ok(after.some((m) => m.kind === "notice" && m.text.includes("no turn to continue")));
  assert.ok(after.some((m) => m.kind === "notice" && m.text.includes("may have been partly delivered")));
  await f.reboot(); await sleep(250);
  assert.equal(f.tg.answers().length, 1);
});

for (const reason of ["stale", "waiting"] as const) test(`startup fails a bound return whose cut-off record is ${reason}, with one notice and no send`, async (t) => {
  const f = await fixture(t);
  const request = await f.queue();
  await f.reboot();
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
  await f.h.crash();
  const file = join(f.dataRoot, ".bloks", "turns-in-flight.json");
  const turns = JSON.parse(readFileSync(file, "utf8"));
  const turn = turns.find((r: any) => r.laneId === f.bot.threadId);
  assert.ok(turn);
  if (reason === "stale") turn.seenAt = Date.now() - 13 * 60 * 60_000;
  else {
    const messagesFile = join(f.dataRoot, ".bloks", `messages-${f.bot.threadId}.json`);
    const rows = JSON.parse(readFileSync(messagesFile, "utf8"));
    rows.push({ id: "fixture-continue", role: "bot", kind: "notice", at: Date.now(), text: "Waiting to continue", carryOn: { laneId: f.bot.threadId } });
    writeFileSync(messagesFile, JSON.stringify(rows));
    turn.waiting = { noticeId: "fixture-continue", threadId: f.bot.threadId, since: Date.now() };
  }
  writeFileSync(file, JSON.stringify(turns));
  await f.reboot();
  assert.ok(await idle(f.h, f.bot));
  const after = await messagesOf(f.h, f.bot);
  assert.equal(after.find((m) => m.id === request.id).telegramReply.state, "failed");
  assert.equal(after.filter((m) => m.kind === "notice" && m.text.includes("no turn to continue")).length, 1);
  assert.equal(f.engine.state.calls.length, 1);
  assert.equal(f.tg.answers().length, 0);
  await f.reboot();
  assert.equal((await messagesOf(f.h, f.bot)).filter((m) => m.kind === "notice" && m.text.includes("no turn to continue")).length, 1);
  assert.equal(f.tg.answers().length, 0);
});

test("taken-back and expired drain inputs neither start a turn nor send a return", async (t) => {
  const f = await fixture(t);
  const removed = await f.queue("REMOVED");
  await f.h.fetch(`/api/threads/${f.bot.threadId}/messages/${removed.id}`, { method: "DELETE" });
  const expired = await f.queue("EXPIRED"); await f.h.crash();
  const file = join(f.dataRoot, ".bloks", `messages-${f.bot.threadId}.json`);
  const rows = JSON.parse(readFileSync(file, "utf8"));
  rows.find((m: any) => m.id === expired.id).queuedAt = Date.now() - 13 * 60 * 60_000;
  writeFileSync(file, JSON.stringify(rows));
  await f.reboot(); await sleep(300);
  assert.equal((await messagesOf(f.h, f.bot)).find((m) => m.id === expired.id).unsent, true);
  assert.equal(f.engine.state.calls.length, 0);
  assert.equal(f.tg.answers().length, 0);
});

for (const failure of ["refused", "dropped"] as const) test(`a partly delivered long answer with its second chunk ${failure} is never replayed`, async (t) => {
  const f = await fixture(t);
  const request = await f.queue();
  f.engine.state.immediate = true; f.engine.state.text = "Long answer " + "word ".repeat(2000);
  f.tg.state.failPart = 2; f.tg.state.failure = failure;
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(async () => (await messagesOf(f.h, f.bot)).some((m) => m.kind === "notice" && m.text.includes("partly delivered"))));
  const row = (await messagesOf(f.h, f.bot)).find((m) => m.id === request.id);
  assert.equal(row.telegramReply.state, failure === "refused" ? "failed" : "uncertain");
  assert.equal(row.telegramReply.parts, 1);
  assert.equal(f.tg.state.answerParts, 2);
  assert.equal(f.tg.answers().length, 1);
  await f.reboot(); await sleep(250);
  assert.equal(f.tg.state.answerParts, 2, "accepted chunk was replayed");
});

test("a planned drain waits for an in-flight return send", async (t) => {
  const f = await fixture(t);
  await f.queue(); f.tg.state.held = true; f.engine.state.immediate = true;
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.tg.state.release.length === 1));
  const during = await f.h.json("/api/maintenance/drain", { method: "POST", body: JSON.stringify({ seconds: 60 }) });
  assert.equal(during.idle, false); assert.equal(during.done, false);
  f.tg.state.held = false; f.tg.state.release.shift()!();
  assert.ok(await waitFor(async () => (await f.h.json("/api/maintenance/drain")).idle));
});

for (const final of [false, true]) test("carryOn moves its held input after turn text: keep the whole return span (final=" + final + ")", async (t) => {
  const rows = [
    { id: "old", role: "bot", kind: "text", text: "OLD ANSWER" },
    { id: "request", role: "user", kind: "text", text: "ASK", queued: true, telegramReply: { chatId: CHAT, state: "queued" } },
    { id: "notice", role: "bot", kind: "notice", text: "Picking up" },
  ] as Message[];
  const memory = {
    bots: [{ tasks: [{ id: "lane" }] }],
    messagesFor: () => rows,
    patchMessages: (_lane: string, ids: string[], patch: (m: Message) => Partial<Message>) => rows.filter((m) => ids.includes(m.id)).map((m) => Object.assign(m, patch(m))),
  } as unknown as Store;
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    assert.equal(rows.find((m) => m.id === "request")!.telegramReply!.state, "sending", "sending marker must precede I/O");
    const body = options?.body;
    assert.ok(typeof body === "string");
    bodies.push(JSON.parse(body));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  });
  const handed: string[][] = [];
  const returns = new TelegramReturns(memory, () => ({ enabled: true, token: "TEST", chatIds: [CHAT] }), () => {}, () => {},
    async (_lane, _chat, said) => void handed.push(said.map((m) => m.id)));
  returns.bind("lane", ["request"], true);
  // A synchronous adapter publishes text before startTurn resolves.
  rows.push({ id: "early", at: 1, role: "bot", kind: "text", text: "EARLY" });
  // deliverQueued then moves its request behind that already-spoken text.
  const request = rows.splice(rows.findIndex((m) => m.id === "request"), 1)[0];
  request.queued = false; rows.push(request);
  if (final) rows.push({ id: "final", at: 2, role: "bot", kind: "text", text: "FINAL" });
  returns.finish("lane");
  assert.ok(await waitFor(() => request.telegramReply?.state === "sent"));
  assert.equal(bodies[0].text, final ? "FINAL" : "EARLY");
  assert.deepEqual(handed, [final ? ["early", "request", "final"] : ["early", "request"]]);
  returns.finish("lane");
  assert.equal(bodies.length, 1);
});

test("a held request's files follow its answer, and only an answer that arrived", async (t) => {
  const rows = () => [
    { id: "request", role: "user", kind: "text", text: "ASK", queued: true, telegramReply: { chatId: CHAT, state: "queued" } },
  ] as Message[];
  const memoryOf = (list: Message[]) => ({
    bots: [{ tasks: [{ id: "lane" }] }],
    messagesFor: () => list,
    patchMessages: (_lane: string, ids: string[], patch: (m: Message) => Partial<Message>) => list.filter((m) => ids.includes(m.id)).map((m) => Object.assign(m, patch(m))),
  } as unknown as Store);
  let refuse = false;
  t.mock.method(globalThis, "fetch", async () => refuse
    ? new Response(JSON.stringify({ ok: false }), { status: 403 })
    : new Response(JSON.stringify({ ok: true, result: { message_id: 1 } })));
  const handed: { chatId: number; said: string[] }[] = [];
  const state = () => ({ enabled: true, token: "TEST", chatIds: [CHAT] });
  const files = async (_lane: string, chatId: number, said: Message[]) => void handed.push({ chatId, said: said.map((m) => m.id) });

  const answered = rows();
  const returns = new TelegramReturns(memoryOf(answered), state, () => {}, () => {}, files);
  returns.bind("lane", ["request"], true);
  answered.push(
    { id: "answer", at: 1, role: "bot", kind: "text", text: "Here it is." } as Message,
    { id: "file", at: 2, role: "bot", kind: "artifact", artifact: { name: "report.pdf", mime: "application/pdf", size: 9 } } as Message,
  );
  returns.finish("lane");
  assert.ok(await waitFor(() => handed.length === 1));
  assert.deepEqual(handed, [{ chatId: CHAT, said: ["answer", "file"] }]);

  refuse = true;
  const lost = rows();
  const failing = new TelegramReturns(memoryOf(lost), state, () => {}, () => {}, files);
  failing.bind("lane", ["request"], true);
  lost.push({ id: "file", at: 2, role: "bot", kind: "artifact", artifact: { name: "report.pdf", mime: "application/pdf", size: 9 } } as Message);
  failing.finish("lane");
  assert.ok(await waitFor(() => lost[0]!.telegramReply?.state === "failed"));
  await sleep(50);
  assert.equal(handed.length, 1, "no files after an answer that did not arrive");
});


test("a held request's answer carries the interface in its reply, not only the words around it (GitHub 547)", async (t) => {
  const ui = ["```openui", "root = Card([answer])", 'answer = TextContent("Choose option B because it fits the requirement.")', "```"].join("\n");
  const text = `Here is my recommendation.\n\n${ui}`;
  const run = async (withoutComponents?: string[]) => {
    const rows = [
      { id: "request", role: "user", kind: "text", text: "ASK", queued: true, telegramReply: { chatId: CHAT, state: "queued" } },
    ] as Message[];
    const memory = {
      bots: [{ tasks: [{ id: "lane" }], withoutComponents }],
      messagesFor: () => rows,
      patchMessages: (_lane: string, ids: string[], patch: (m: Message) => Partial<Message>) => rows.filter((m) => ids.includes(m.id)).map((m) => Object.assign(m, patch(m))),
    } as unknown as Store;
    const returns = new TelegramReturns(memory, () => ({ enabled: true, token: "TEST", chatIds: [CHAT] }), () => {}, () => {});
    returns.bind("lane", ["request"], true);
    rows.push({ id: "answer", at: 1, role: "bot", kind: "text", text, ui: extractUi(text) } as Message);
    returns.finish("lane");
    assert.ok(await waitFor(() => rows[0]!.telegramReply?.state === "sent"));
  };
  const bodies: any[] = [];
  t.mock.method(globalThis, "fetch", async (_input: Parameters<typeof fetch>[0], options?: RequestInit) => {
    bodies.push(JSON.parse(String(options?.body)));
    return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  });

  await run();
  const sent = bodies.map((b) => b.text).join("\n");
  assert.match(sent, /Here is my recommendation\./);
  assert.match(sent, /Choose option B because it fits the requirement\./, "the recommendation itself reaches the chat");

  // an agent that may not show interface still says something was left out
  bodies.length = 0;
  await run(["openui"]);
  const limited = bodies.map((b) => b.text).join("\n");
  assert.match(limited, /Here is my recommendation\./);
  assert.doesNotMatch(limited, /Choose option B/);
  assert.notEqual(limited.trim(), "Here is my recommendation.", "the words around it never pass for the whole answer");
});

test("removing an agent bot drops its queued Telegram message before drain releases", async (t) => {
  const f = await fixture(t);
  const queued = await f.queue("REMOVED_BOT_REQUEST");
  f.engine.state.immediate = true;
  await f.h.json(`/api/bots/${f.bot.id}/telegram`, { method: "POST", body: JSON.stringify({ forget: true }) });
  const rows = await messagesOf(f.h, f.bot);
  const dropped = rows.find((m) => m.id === queued.id)!;
  assert.equal(dropped.queued, false);
  assert.equal(dropped.unsent, true);
  assert.equal(dropped.telegramReply?.state, "failed");
  assert.ok(rows.some((m) => m.kind === "notice" && m.text?.includes("Telegram connection changed")));
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  await sleep(1_000);
  assert.equal(f.engine.state.calls.length, 0, "retired queue still dispatched to the engine");
  assert.equal(f.tg.answers().length, 0, "retired bot sent an answer");
  // App messages still run in the same lane.
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "APP_STILL_WORKS", taskId: f.bot.threadId }) });
  assert.ok(await waitFor(() => f.engine.state.calls.length === 1));
});


test("a migrated bot rotation across restart never stamps an old queued request with the new generation", async (t) => {
  const f = await fixture(t);
  const request = await f.queue("OLD_TRANSPORT_REQUEST");
  await f.h.crash();
  const file = join(f.dataRoot, ".bloks", "config.json");
  const cfg = JSON.parse(readFileSync(file, "utf8"));
  cfg.telegram.migratedBotId = f.bot.id;
  cfg.telegram.bots[f.bot.id].generation = "replacement-generation";
  writeFileSync(file, JSON.stringify(cfg));
  f.engine.state.immediate = true;
  await f.reboot();
  const old = (await messagesOf(f.h, f.bot)).find((m) => m.id === request.id)!;
  assert.equal(old.telegramBinding.generation, request.telegramBinding.generation, "startup changed the retired transport generation");
  assert.equal(old.queued, false);
  assert.equal(old.unsent, true);
  assert.equal(old.telegramReply.state, "failed");
  await sleep(300);
  assert.equal(f.engine.state.calls.length, 0);
  assert.equal(f.tg.answers().length, 0);
});


test("requesting an owner pairing word preserves the same bot's queued request", async (t) => {
  const f = await fixture(t);
  const request = await f.queue("PAIRING_KEEPS_QUEUE");
  const before = JSON.parse(readFileSync(join(f.dataRoot, ".bloks", "config.json"), "utf8")).telegram.bots[f.bot.id];
  const pairing = await f.h.json(`/api/bots/${f.bot.id}/telegram`, { method: "POST", body: JSON.stringify({ pair: true }) });
  assert.equal(pairing.pairing.length, 8);
  const same = (await messagesOf(f.h, f.bot)).find((m) => m.id === request.id)!;
  assert.equal(same.queued, true, "creating a word retired an unchanged connection's queue");
  assert.notEqual(same.unsent, true);
  assert.equal(same.telegramBinding.generation, before.generation);
  f.engine.state.immediate = true;
  await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  assert.ok(await waitFor(() => f.tg.answers().length === 1));
  assert.equal(f.engine.state.calls.length, 1);
  assert.equal(f.tg.answers()[0].text, "ANSWER");
});

const replyOriginal = (id: number, text: string) => ({ message_id: id, chat: { id: CHAT }, from: { first_name: "Sample author" }, text });
function bothReplyContexts(raw: string) {
  assert.ok(raw.indexOf("First referenced excerpt") < raw.indexOf("Second referenced excerpt"), "references keep input order");
  assert.equal((raw.match(/First referenced excerpt/g) ?? []).length, 1); assert.equal((raw.match(/Second referenced excerpt/g) ?? []).length, 1);
}
test("reply context two queued Telegram inputs survive drain restart in order", async t => {
  const f = await fixture(t); await f.queue("First queued request", replyOriginal(11, "First referenced excerpt")); await f.queue("Second queued request", replyOriginal(12, "Second referenced excerpt"));
  f.engine.state.immediate = true; await f.reboot(); assert.ok(await waitFor(() => f.engine.state.calls.length ? true : null)); const body = JSON.parse(f.engine.state.calls[0]); bothReplyContexts(body.messages.at(-1).content);
  const prior = body.messages.slice(0, -1).filter((m: any) => m.role === "user");
  // assembleTranscript excludes the final saved user input, which is delivered
  // as the current turn. The earlier queued input also remains in history.
  const first = prior.find((m: any) => m.content.includes("First queued request"));
  assert.ok(first); assert.equal((first.content.match(/First referenced excerpt/g) ?? []).length, 1);
  assert.equal(prior.some((m: any) => m.content.includes("Second queued request")), false);
  const rows = await messagesOf(f.h, f.bot); assert.deepEqual(rows.filter(m => m.fromTelegram).map(m => m.replyTo?.id), [`tg:${CHAT}:11`, `tg:${CHAT}:12`]);
});
test("reply context queued inputs join cutoff recovery without losing their excerpts", async t => {
  const f = await fixture(t, `if(n===1){say("Working");await nap(15000);}else say("Recovered");`);
  await f.h.json(`/api/bots/${f.bot.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Initial work" }) }); assert.ok(await waitFor(() => { try { return Number(readFileSync(join(f.dataRoot, "spawns"), "utf8")) === 1 } catch { return false } }));
  await f.queue("First queued request", replyOriginal(11, "First referenced excerpt")); await f.queue("Second queued request", replyOriginal(12, "Second referenced excerpt")); await f.reboot();
  assert.ok(await waitFor(() => { try { return readFileSync(join(f.dataRoot, "heard-2"), "utf8").includes("Second queued request") } catch { return false } })); bothReplyContexts(readFileSync(join(f.dataRoot, "heard-2"), "utf8"));
});
test("reply context is retained in the next fresh API transcript", async t => {
  const f = await fixture(t); f.engine.state.immediate = true; f.tg.push("First input", CHAT, replyOriginal(11, "Earlier transcript excerpt")); assert.ok(await waitFor(() => f.tg.answers().length === 1 ? true : null));
  f.tg.push("Second input"); assert.ok(await waitFor(() => f.engine.state.calls.length === 2 ? true : null));
  const body = JSON.parse(f.engine.state.calls[1]); const old = body.messages.find((m: any) => m.role === "user" && String(m.content).includes("First input")); assert.match(old.content, /Replying to Sample author's earlier message: "Earlier transcript excerpt"/); assert.equal((old.content.match(/Replying to/g) ?? []).length, 1);
});
