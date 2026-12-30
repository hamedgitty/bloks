// GitHub 523: the room's lead routing work into topics, in the request
// path. Nothing moves until the owner lets the lead route in that room;
// then the lead is told each person's message's id and the open topics,
// and may move one into a topic or a new one. Only the lead, only a
// person's main-stream words, each once, the move said in the main stream,
// and only the topic's agents woken there. An agent in a topic with a
// folder is told whether Bloks holds its writes to it, and Claude Code is
// handed the hook that does.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { startHarness } from "./helpers/server.ts";

const waitFor = async <T,>(check: () => Promise<T | null | undefined> | T | null | undefined, ms = 30_000): Promise<T | null> => {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 100));
  }
  return null;
};

test("the lead moves people's messages into topics only once the owner lets it, and says so", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-topic-routing-"));
  const answers = join(home, "answers.json");
  const heard = join(home, "heard.log");
  const cli = join(home, "fake-claude.mjs");
  const project = join(home, "project");
  mkdirSync(join(project, "src", "auth"), { recursive: true });
  writeFileSync(
    cli,
    `#!${process.execPath}
import { appendFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
const [first] = process.argv.slice(2);
if (first === "--version") { console.log("2.1.299 (Claude Code)"); process.exit(0); }
if (first === "auth") { console.log(JSON.stringify({ loggedIn: true })); process.exit(0); }
let input = "";
process.stdin.on("data", (c) => (input += c));
((go) => { let line = ""; const take = (c) => { line += c; while (line.includes(String.fromCharCode(10))) { const at = line.indexOf(String.fromCharCode(10)); const next = line.slice(0, at); line = line.slice(at + 1); if (!next.trim() || JSON.parse(next).type !== "user") continue; if (typeof input !== "undefined") input = next; process.stdin.off("data", take); go(); return; } }; process.stdin.on("data", take); })(async () => {
  const persona = process.argv.indexOf("--append-system-prompt-file");
  const told = persona > 0 ? readFileSync(process.argv[persona + 1], "utf8") : "";
  appendFileSync(${JSON.stringify(heard)}, "ARGV " + JSON.stringify(process.argv.slice(2)) + "\\n" + told + input + "\\n----\\n");
  console.log(JSON.stringify({ type: "system", subtype: "init", session_id: "s-" + Math.random().toString(36).slice(2), model: "claude-sonnet-5" }));
  // the newest CALLS: a carried-over conversation can hold earlier ones
  const asked = [...input.matchAll(/CALLS ([A-Za-z0-9+\\/=]+)/g)].at(-1);
  if (asked) {
    const out = [];
    for (const [method, path, body] of JSON.parse(Buffer.from(asked[1], "base64").toString("utf8"))) {
      const res = await fetch(process.env.BLOKS_URL + path, {
        method,
        headers: { authorization: "Bearer " + process.env.BLOKS_TOKEN, "content-type": "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      });
      out.push({ status: res.status, body: await res.json().catch(() => null) });
    }
    writeFileSync(${JSON.stringify(answers)} + ".tmp", JSON.stringify(out)); renameSync(${JSON.stringify(answers)} + ".tmp", ${JSON.stringify(answers)});
  }
  console.log(JSON.stringify({ type: "assistant", message: { content: [{ type: "text", text: "Done." }] } }));
  console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, num_turns: 1, duration_api_ms: 100, result: "Done." }));
});
`,
    { mode: 0o755 },
  );
  mkdirSync(join(home, ".bloks"), { recursive: true });
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ instances: { claude: { driver: "claudeAgent", config: { cli } } } }));
  const h = await startHarness({ HOME: home });
  t.after(async () => {
    await h.stop();
    rmSync(home, { recursive: true, force: true });
  });

  const claude = { modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } };
  const make = async (name: string) => {
    const made = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name }) });
    assert.ok(made.bot?.id, JSON.stringify(made));
    const bot = made.bot;
    await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify(claude) });
    return bot;
  };
  const busy = async (id: string) => (await h.json("/api/bots?messages=0")).bots.find((b: any) => b.id === id)?.busy;
  const idle = (id: string) => waitFor(async () => ((await busy(id)) ? null : true));
  const as = async (botId: string, calls: unknown[]) => {
    rmSync(answers, { force: true });
    await idle(botId);
    await h.fetch(`/api/bots/${botId}/messages`, { method: "POST", body: JSON.stringify({ text: `CALLS ${Buffer.from(JSON.stringify(calls)).toString("base64")}` }) });
    assert.ok(await waitFor(() => existsSync(answers)), "the turn never ran");
    const out = JSON.parse(readFileSync(answers, "utf8")) as Array<{ status: number; body: any }>;
    await idle(botId);
    return out;
  };
  const prompts = () => (existsSync(heard) ? readFileSync(heard, "utf8").split("\n----\n") : []);
  const roomMessages = async (id: string) => (await h.json(`/api/bloks/${id}/messages`)).messages as any[];

  const marlow = await make("Marlow");
  const ada = await make("Ada");
  const sam = await make("Sam");
  const made = await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Core", memberIds: [marlow.id, ada.id, sam.id], leadId: marlow.id }) });
  const room = made.blok.id as string;
  assert.equal((await h.fetch(`/api/bloks/${room}`, { method: "PATCH", body: JSON.stringify({ answers: "lead", cwd: project }) })).status, 200);
  const opened = await h.json(`/api/bloks/${room}/topics`, { method: "POST", body: JSON.stringify({ title: "Auth", folder: "src/auth", agents: [ada.id] }) });
  const auth = opened.topic.id as string;

  // the person writes in the main stream; with routing off the lead is
  // told nothing about moving it
  await h.fetch(`/api/bloks/${room}/messages`, { method: "POST", body: JSON.stringify({ text: "Please fix the login bug." }) });
  await waitFor(() => prompts().some((p) => p.includes("Please fix the login bug.")));
  await idle(marlow.id);
  const first = (await roomMessages(room)).find((m) => m.text === "Please fix the login bug.");
  assert.ok(first?.id);
  assert.equal(prompts().some((p) => p.includes("may route work into topics")), false);
  const move = (body: Record<string, unknown>) => ["POST", `/api/bloks/${room}/topics/move`, body];

  // not yet: the owner has not let the lead route, and no agent can
  const [notLet, selfLet] = await as(marlow.id, [move({ messageId: first.id, topicId: auth }), ["PATCH", `/api/bloks/${room}`, { leadRoutes: true }]]);
  assert.equal(notLet.status, 403, JSON.stringify(notLet.body));
  assert.match(notLet.body.error, /has not let this room's lead/);
  assert.equal(selfLet.status, 403, JSON.stringify(selfLet.body));

  // the owner lets it; another agent still cannot
  assert.equal((await h.fetch(`/api/bloks/${room}`, { method: "PATCH", body: JSON.stringify({ leadRoutes: true }) })).status, 200);
  const [notLead] = await as(ada.id, [move({ messageId: first.id, topicId: auth })]);
  assert.equal(notLead.status, 403, JSON.stringify(notLead.body));

  // a new message: the lead is told its id, the open topics and the command
  await h.fetch(`/api/bloks/${room}/messages`, { method: "POST", body: JSON.stringify({ text: "We also need a sign up page." }) });
  const second = await waitFor(async () => (await roomMessages(room)).find((m) => m.text === "We also need a sign up page."));
  assert.ok(second?.id);
  // (the prompt is logged as the JSON line it arrived in, quotes escaped)
  assert.ok(await waitFor(() => prompts().some((p) => p.includes(`This message is ${second.id}`) && p.includes(`Auth\\" (${auth})`))), "the lead was never told how to route");
  await idle(marlow.id);

  // the lead moves the first into Auth: it wakes Ada there, and the main
  // stream says so
  const [moved, again, stranger, agentWords] = await as(marlow.id, [
    move({ messageId: first.id, topicId: auth }),
    move({ messageId: first.id, topicId: auth }),
    move({ messageId: second.id, topicId: auth, to: [sam.id] }),
    move({ messageId: (await roomMessages(room)).find((m) => m.from)?.id, topicId: auth }),
  ]);
  assert.equal(moved.status, 200, JSON.stringify(moved.body));
  assert.deepEqual(moved.body.woke, ["Ada"]);
  assert.equal(again.status, 409, "a message moves once: " + JSON.stringify(again.body));
  assert.equal(stranger.status, 409, "only the topic's agents are woken there");
  assert.equal(agentWords.status, 400, "an agent's words are not the lead's to move");
  const after = await roomMessages(room);
  const filed = after.find((m) => m.id === first.id);
  assert.equal(filed.topicId, auth);
  assert.equal(filed.moved?.by, `agent:${marlow.id}`);
  assert.ok(after.some((m) => m.kind === "notice" && !m.topicId && /Marlow moved .*message into the topic "Auth": "Please fix the login bug\."/.test(m.text)), "the move was not said in the main stream");

  // Ada answers it in the topic, told the folder is held, and Claude Code
  // is handed the hook with the topic's folder
  const adaTurn = await waitFor(() => prompts().find((p) => p.includes("Please fix the login bug.") && p.includes('room\'s topic \\"Auth\\"')));
  assert.ok(adaTurn, "Ada was never woken in the topic");
  assert.match(adaTurn!, /Bloks holds your file tools to it/);
  const argv = JSON.parse(adaTurn!.match(/^ARGV (.*)$/m)![1]) as string[];
  const settings = JSON.parse(argv[argv.indexOf("--settings") + 1]);
  const hook = settings.hooks.PreToolUse[0].hooks[0].command as string;
  assert.ok(hook.includes("topic-folder-hook"), hook);
  assert.ok(hook.includes(join(project, "src", "auth")), hook);
  await idle(ada.id);

  // and a new topic for new work, waking only whom the lead names
  const [fresh] = await as(marlow.id, [move({ messageId: second.id, title: "Sign up page", category: "Frontend", to: [sam.id] })]);
  assert.equal(fresh.status, 200, JSON.stringify(fresh.body));
  assert.equal(fresh.body.topic.title, "Sign up page");
  assert.deepEqual(fresh.body.woke, ["Sam"]);
  const topics = (await h.json("/api/bloks?messages=0")).bloks.find((b: any) => b.id === room).topics;
  assert.equal(topics.find((tp: any) => tp.title === "Sign up page")?.createdBy, `agent:${marlow.id}`);
  assert.ok(await waitFor(() => prompts().some((p) => p.includes("We also need a sign up page.") && p.includes('topic \\"Sign up page\\"'))), "Sam was never woken in the new topic");
  // Sam is not in a topic with a folder, so it is handed no hook
  await idle(sam.id);

  // a workflow's post step opens a topic of its own and posts into it
  const made2 = await h.json("/api/workflows", {
    method: "POST",
    body: JSON.stringify({
      name: "Release",
      trigger: { kind: "manual" },
      steps: [{ id: "open", action: "post", targetId: room, text: "Run the release checks.", newTopic: { title: "Release check", category: "Ops" } }],
    }),
  });
  const workflow = made2.workflow ?? made2;
  assert.ok(workflow.id, JSON.stringify(made2));
  await h.fetch(`/api/workflows/${workflow.id}/run`, { method: "POST", body: "{}" });
  const release = await waitFor(async () => (await h.json("/api/bloks?messages=0")).bloks.find((b: any) => b.id === room).topics.find((tp: any) => tp.title === "Release check"));
  assert.ok(release, "the workflow opened no topic");
  assert.equal(release.category, "Ops");
  const posted = await waitFor(async () => (await roomMessages(room)).find((m) => m.text === "Run the release checks."));
  assert.equal(posted?.topicId, release.id);
  assert.ok((await roomMessages(room)).some((m) => m.kind === "notice" && m.text === 'The workflow "Release" opened the topic "Release check".'));
  await idle(marlow.id);
});

test("a lead on an API engine moves work with a tool, held to the same rules", async (t) => {
  // The stand-in provider: what each turn was offered and told, and the
  // tool calls to answer the person's words with, one batch a request.
  const heard: Array<{ who: string; last: string; tools: string[] }> = [];
  const results: string[] = [];
  let script: { on: string; batches: Array<Array<Record<string, unknown>>> } | null = null;
  const provider = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      res.setHeader("content-type", "application/json");
      if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [{ id: "grok-4" }] }));
      const parsed = JSON.parse(body);
      const said = (m: any) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content ?? ""));
      const last = parsed.messages.at(-1);
      const asked = said(parsed.messages.filter((m: any) => m.role === "user").at(-1));
      const who = /You are (\w+)/.exec(said(parsed.messages[0]))?.[1] ?? "?";
      if (last.role === "tool") {
        const from = parsed.messages.map((m: any) => m.role).lastIndexOf("assistant");
        results.push(...parsed.messages.slice(from + 1).map(said));
      } else heard.push({ who, last: asked, tools: (parsed.tools ?? []).map((x: any) => x.function.name) });
      const batch = script && asked.includes(script.on) ? script.batches.shift() : undefined;
      const message = batch
        ? { role: "assistant", content: null, tool_calls: batch.map((args, i) => ({ id: `c${results.length}-${i}`, type: "function", function: { name: "move_to_topic", arguments: JSON.stringify(args) } })) }
        : { role: "assistant", content: "Done." };
      res.end(JSON.stringify({ choices: [{ message }] }));
    });
  });
  // and a stand-in relay, which only says the plan that lets a room be shared
  const relay = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      const said = req.url === "/spaces"
        ? { spaceId: "sp_1", agentToken: "agent-tok", clientToken: "client-tok", plan: "team" }
        : req.url === "/space/agent/plan"
          ? { plan: "team", workspaceId: "personal", spaces: { online: 1, limit: 3 } }
          : null;
      res.writeHead(!said ? 404 : req.url === "/spaces" ? 201 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(said ?? {}));
    });
  });
  const portOf = async (server: typeof relay) => {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    return (server.address() as { port: number }).port;
  };
  const port = await portOf(provider);
  const h = await startHarness({ BLOKS_RELAY_URL: `http://127.0.0.1:${await portOf(relay)}` });
  t.after(async () => {
    await h.stop();
    for (const server of [provider, relay]) {
      server.closeAllConnections();
      server.close();
    }
  });
  await h.json("/api/providers/grok/connect", { method: "POST", body: JSON.stringify({ key: "test-key", url: `http://127.0.0.1:${port}` }) });
  const make = async (name: string) => {
    const { bot } = await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name }) });
    await h.fetch(`/api/bots/${bot.id}`, { method: "PATCH", body: JSON.stringify({ modelSelection: { instanceId: "grok", model: "grok-4" } }) });
    return bot;
  };
  const [marlow, ada, sam] = [await make("Marlow"), await make("Ada"), await make("Sam")];
  const quiet = () => waitFor(async () => ((await h.json("/api/bots?messages=0")).bots.some((b: any) => b.busy) ? null : true));
  const room = (await h.json("/api/bloks", { method: "POST", body: JSON.stringify({ name: "Core", memberIds: [marlow.id, ada.id, sam.id], leadId: marlow.id }) })).blok.id as string;
  await h.fetch(`/api/bloks/${room}`, { method: "PATCH", body: JSON.stringify({ answers: "lead" }) });
  const auth = (await h.json(`/api/bloks/${room}/topics`, { method: "POST", body: JSON.stringify({ title: "Auth", agents: [ada.id] }) })).topic.id as string;
  const messages = async () => (await h.json(`/api/bloks/${room}/messages`)).messages as any[];
  /** The person says it; the lead answers with these calls. */
  const say = async (text: string, ...batches: Array<Array<Record<string, unknown>>>) => {
    results.length = 0;
    script = { on: text, batches };
    const wanted = batches.flat().length;
    await h.fetch(`/api/bloks/${room}/messages`, { method: "POST", body: JSON.stringify({ text }) });
    assert.ok(await waitFor(() => heard.some((x) => x.last.includes(text)) && results.length >= wanted), `${text}: ${JSON.stringify(results)}`);
    await quiet();
    return { said: (await messages()).find((m) => m.role === "user" && m.text === text), first: heard.find((x) => x.last.includes(text))!, results: [...results] };
  };

  // the owner has not let it: no tool, no note, and a call made anyway is
  // answered by nobody
  const off = await say("The login page is broken.", [{ topic_id: auth }]);
  assert.equal(off.first.who, "Marlow");
  assert.equal(off.first.tools.includes("move_to_topic"), false);
  assert.doesNotMatch(off.first.last, /may route work into topics/);
  assert.match(off.results[0], /not available in this session/);
  assert.equal(off.said.topicId, undefined);

  await h.fetch(`/api/bloks/${room}`, { method: "PATCH", body: JSON.stringify({ leadRoutes: true }) });
  const on = await say(
    "People cannot sign in.",
    [{ topic_id: "nope" }, { topic_id: auth, agents: ["Sam"] }, { topic_id: auth, new_title: "Both" }, {}],
    [{ topic_id: auth, agents: ["ada"] }],
    [{ topic_id: auth }],
  );
  assert.ok(on.first.tools.includes("move_to_topic"));
  assert.ok(on.first.last.includes(`This message is ${on.said.id}`) && on.first.last.includes(`"Auth" (${auth})`), on.first.last);
  assert.doesNotMatch(on.first.last, /topic move/, "it has no shell, so it is told of no command");
  assert.match(on.results[0], /^Not moved: no such topic/);
  assert.match(on.results[1], /^Not moved: only agents who work in that topic/);
  assert.match(on.results[2], /^Not moved: move it into an open topic or into a new one, not both/);
  assert.match(on.results[3], /^Not moved: say where it goes/);
  assert.match(on.results[4], /^Moved into the topic "Auth" .*Ada will answer it there/);
  assert.match(on.results[5], /^Not moved: that message is already in a topic/);
  assert.equal(on.said.topicId, auth);
  assert.equal(on.said.moved?.by, `agent:${marlow.id}`);
  assert.ok((await messages()).some((m) => m.kind === "notice" && !m.topicId && /Marlow moved .*message into the topic "Auth": "People cannot sign in\."/.test(m.text)), "the move was not said in the main stream");
  const inTopic = await waitFor(() => heard.find((x) => x.who === "Ada" && x.last.includes("People cannot sign in.") && x.last.includes('room\'s topic "Auth"')));
  assert.ok(inTopic, "Ada was never woken in the topic");
  assert.equal(inTopic!.tools.includes("move_to_topic"), false, "it is the lead's tool");
  await quiet();

  // new work into a topic of its own, waking whom it names
  const fresh = await say("We need a pricing page.", [{ new_title: "Pricing page", category: "Web", agents: ["Sam"] }]);
  assert.match(fresh.results[0], /^Moved into the topic "Pricing page" .*Sam will answer it there/);
  const opened = (await h.json("/api/bloks?messages=0")).bloks.find((b: any) => b.id === room).topics.find((tp: any) => tp.title === "Pricing page");
  assert.equal(opened.createdBy, `agent:${marlow.id}`);
  assert.equal(fresh.said.topicId, opened.id);
  await quiet();

  // an agent's own words are not its to move, by their id either
  const words = (await messages()).find((m) => m.from === marlow.id && m.kind === "text");
  const theirs = await say("Anything else?", [{ message_id: words.id, topic_id: auth }]);
  assert.match(theirs.results[0], /^Not moved: only a person's own message/);

  // tries are the turn's changes, as runs of the command are
  const many = await say("Try and try again.", Array.from({ length: 13 }, () => ({ topic_id: "nope" })));
  assert.match(many.results[11], /no such topic/);
  assert.match(many.results[12], /this turn has made its (twelve|12) changes/);

  // another agent in the room, and the lead in a chat of its own, have no
  // such tool
  const named = await say("@Ada what do you think?");
  assert.equal(named.first.who, "Ada");
  assert.equal(named.first.tools.includes("move_to_topic"), false);
  await h.fetch(`/api/bots/${marlow.id}/messages`, { method: "POST", body: JSON.stringify({ text: "Just between us." }) });
  const alone = await waitFor(() => heard.find((x) => x.last.includes("Just between us.")));
  assert.equal(alone?.tools.includes("move_to_topic"), false);
  await quiet();

  // and once the room is shared with other people, its lead still answers
  // but has no tool and is told of none
  assert.equal((await h.fetch("/api/relay/activate", { method: "POST", body: JSON.stringify({ key: `blok_live_${"c".repeat(32)}` }) })).status, 200);
  const share = await h.fetch(`/api/bloks/${room}/share`, { method: "POST", body: JSON.stringify({ hostName: "Robin" }) });
  assert.equal(share.status, 200, await share.clone().text());
  const shared = await say("Is anyone here?", [{ topic_id: auth }]);
  assert.equal(shared.first.who, "Marlow");
  assert.equal(shared.first.tools.includes("move_to_topic"), false);
  assert.doesNotMatch(shared.first.last, /may route work into topics/);
  assert.match(shared.results[0], /not available in this session/);
  assert.equal(shared.said.topicId, undefined);
});
