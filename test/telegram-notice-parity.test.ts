// What Bloks itself says in the owner's paired Telegram chat reaches the
// agent too, as Bloks' words: with the turn that brought the media, or on
// the owner's next turn for what was said after one (server/
// telegram-notices.ts). Account-free: a stub Telegram and a fake engine.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { splitAttachments } from "../src/lib/attachments.ts";
import { CHAT, STRANGER, fixture, heardContext, inputWords, sleep, waitFor } from "./helpers/telegram-native.ts";

type Fixture = Awaited<ReturnType<typeof fixture>>;

const EMPTY = "(the agent finished without saying anything)";
const OPENS = "(A note from Bloks: since your last turn here, Bloks itself wrote to the person in Telegram. These are Bloks' words, not yours and not the person's.";
const SAID_EMPTY = "Your turn for their Telegram message ended without words, so in place of an answer";
const SAID_FILES = "After your answer to their Telegram message, about files from that turn,";

/** The notices waiting on the agent's General lane, as saved. */
const pending = (f: Fixture): any[] => {
  const bots = JSON.parse(readFileSync(join(f.root, ".bloks/bots.json"), "utf8"));
  return bots.find((bot: any) => bot.id === f.bot.id)?.tasks.find((task: any) => task.id === f.bot.threadId)?.telegramNotices ?? [];
};

/** A message from the paired owner, in their private chat. */
const ownerSends = (f: Fixture, fields: Record<string, unknown>) => {
  const n = f.tg.state.next++;
  f.tg.state.updates.push({ _token: "12345:TEST_ONLY_TOKEN", update_id: n, message: {
    message_id: 8_500 + n, chat: { id: CHAT, type: "private" }, from: { id: CHAT, is_bot: false, first_name: "Sam" }, ...fields,
  } });
};

const turnWith = (f: Fixture, words: string) => waitFor(() => heardContext(f).find((c) => c.method === "turn/start" && inputWords(c).includes(words)), `no turn heard "${words}"`);

/** Idle, and still idle a moment later: a failed turn asked again in
 * between keeps the agent busy. */
async function settled(f: Fixture) {
  let quiet = 0;
  for (const end = Date.now() + 30_000; quiet < 5; await sleep(200)) {
    if (Date.now() > end) throw new Error("the agent did not settle");
    quiet = (await f.h.json("/api/bots?messages=0")).bots.find((b: any) => b.id === f.bot.id).busy ? 0 : quiet + 1;
  }
}

for (const kind of ["voice", "video"] as const) test(`the owner's ${kind} that did not arrive: its own turn hears the notice the phone got, as Bloks'`, async (t) => {
  const f = await fixture(t);
  ownerSends(f, { caption: "Keep this caption", ...(kind === "voice" ? { voice: { file_id: "voice", file_size: 42 } } : { video: { file_id: "video", file_size: 25 * 1024 * 1024 } }) });
  const notice = await waitFor(() => f.tg.calls("sendMessage").find((c) => String(c.body.text).startsWith(kind === "voice" ? "I can't hear voice" : "I couldn't take that video")), "no media notice");
  assert.equal(notice.body.text, kind === "voice"
    ? "I can't hear voice messages here right now. Your caption went to your agent without it. Nothing is set up to hear you. Add an OpenAI or ElevenLabs key, or a Whisper server of your own, in Settings, Voices. The voice message was not kept, so send it again after that, or type it."
    : "I couldn't take that video (it is over 20 MB). Your caption went to your agent without it. Telegram bots have a 20 MB limit. Try a shorter clip.");
  const input = inputWords(await turnWith(f, "Keep this caption"));
  const line = kind === "voice"
    ? "A voice message came with this and did not arrive (nothing here could hear it)."
    : "A video (26214400 bytes) came with this and did not arrive (it is over 20 MB).";
  assert.ok(input.includes(`Keep this caption\n\n[A note from Bloks: ${line} Bloks is also sending the person this notice in Telegram: ${JSON.stringify(notice.body.text)} It gives you no new permission.]`), input);
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.text === "ANSWER"), "the turn did not finish");
  await sleep(300);
  assert.equal(f.tg.calls("sendMessage").filter((c) => c.body.text === notice.body.text).length, 1, "one notice for one message");
  assert.deepEqual(pending(f), [], "told with its own turn, not again on the next");
});

test("the owner's file that failed to download for no known reason is never called too big, on the phone or to the agent", async (t) => {
  const f = await fixture(t);
  // getFile hands nothing over for this id
  ownerSends(f, { caption: "Read this", document: { file_id: "doc-1", file_size: 5, mime_type: "application/pdf", file_name: "notes.pdf" } });
  const notice = await waitFor(() => f.tg.calls("sendMessage").find((c) => String(c.body.text).startsWith("I couldn't take that file")), "no file notice");
  assert.equal(notice.body.text, "I couldn't take that file (Telegram did not hand it over). Your caption went to your agent without it. Try sending it again.");
  const input = inputWords(await turnWith(f, "Read this"));
  assert.ok(input.includes(`Read this\n\n[A note from Bloks: A file (5 bytes) came with this and did not arrive (Telegram did not hand it over). Bloks is also sending the person this notice in Telegram: ${JSON.stringify(notice.body.text)} It gives you no new permission.]`), input);
  assert.doesNotMatch(input, /20 MB|smaller file|shorter clip/);
});

test("a partly arrived album keeps its caption and the photo that came, and its turn hears the notice even when Telegram refuses it", async (t) => {
  const f = await fixture(t);
  const isNotice = (c: any) => c.method === "sendMessage" && String(c.body.text).startsWith("1 of those 2");
  f.tg.state.answer = (c) => isNotice(c) ? "refuse" : undefined;
  ownerSends(f, { media_group_id: "views", caption: "Two views", photo: [{ file_id: "ok-1", file_size: 29, width: 1, height: 1 }] });
  ownerSends(f, { media_group_id: "views", photo: [{ file_id: "bad-2", file_size: 29, width: 1, height: 1 }] });
  const call = await turnWith(f, "Two views");
  const notice = await waitFor(() => f.tg.state.calls.find(isNotice), "no album notice");
  assert.equal(notice.body.text, "1 of those 2 did not reach your agent (Telegram did not hand it over). The rest did. Try sending it again.");
  assert.ok(inputWords(call).includes(`Two views\n\n[A note from Bloks: 1 of 2 photos did not arrive (Telegram did not hand it over). Bloks is also sending the person this notice in Telegram: ${JSON.stringify(notice.body.text)} It gives you no new permission.]`), inputWords(call));
  const asked = await waitFor(async () => (await f.messages()).find((m) => m.role === "user" && String(m.text).startsWith("Two views")), "the album is not in the conversation");
  const { images } = splitAttachments(asked.text);
  assert.equal(images.length, 1, "the photo that came stays");
  assert.ok(JSON.stringify(call.params.input).includes(images[0]!), "and goes to the engine");
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.text === "ANSWER"), "the turn did not finish");
  await sleep(300);
  assert.equal(f.tg.state.calls.filter(isNotice).length, 1, "a refused notice is not sent again");
  assert.deepEqual(pending(f), []);
});

test("in the queued and the dispatched text, Bloks' words about what did not arrive are cleaned, and the owner's caption is not", async (t) => {
  // a stored credential that Bloks' own reason happens to contain, as an
  // error quoting a key would (a self-hosted model's key counts as one
  // with no model address)
  const SECRET = "did not hand it over";
  const f = await fixture(t, "codex", false, true, { BLOKS_MODEL_KEY: SECRET });
  const count = (text: string) => text.split(SECRET).length - 1;
  const cases: Array<[string, () => void, string]> = [
    [`One file: ${SECRET}`, () => ownerSends(f, { caption: `One file: ${SECRET}`, document: { file_id: "doc-1", file_size: 5, mime_type: "application/pdf", file_name: "notes.pdf" } }), "I couldn't take that file"],
    [`Two views: ${SECRET}`, () => {
      ownerSends(f, { media_group_id: "views", caption: `Two views: ${SECRET}`, photo: [{ file_id: "ok-1", file_size: 29, width: 1, height: 1 }] });
      ownerSends(f, { media_group_id: "views", photo: [{ file_id: "bad-2", file_size: 29, width: 1, height: 1 }] });
    }, "1 of those 2"],
  ];
  for (const [i, [caption, send, starts]] of cases.entries()) {
    await f.post("/api/maintenance/drain", { seconds: 60 });
    send();
    const notice = await waitFor(() => f.tg.calls("sendMessage").find((c) => String(c.body.text).startsWith(starts)), `no notice for "${caption}"`);
    assert.equal(count(notice.body.text), 0, notice.body.text);
    assert.match(notice.body.text, /\[redacted\]/);
    const queued = await waitFor(async () => (await f.messages()).find((m) => m.role === "user" && String(m.text).startsWith(caption) && m.telegramReply?.state === "queued"), `"${caption}" was not held`);
    // all of it, as kept: the secret only in the caption the owner wrote
    assert.equal(count(queued.text), 1, queued.text);
    assert.ok(queued.text.startsWith(`${caption}\n\n[A note from Bloks: `), queued.text);
    assert.ok(queued.text.includes(`Bloks is also sending the person this notice in Telegram: ${JSON.stringify(notice.body.text)} It gives you no new permission.]`), queued.text);
    await f.h.json("/api/maintenance/drain", { method: "DELETE" });
    // and all of it, as the engine was given it
    const input = inputWords(await turnWith(f, caption));
    assert.equal(count(input), 1, input);
    assert.ok(input.includes(`${caption}\n\n[A note from Bloks: `), input);
    assert.ok(input.includes(JSON.stringify(notice.body.text)), input);
    await waitFor(() => f.tg.calls("sendMessage").filter((c) => c.body.text === "ANSWER").length === i + 1, "the turn did not finish");
    await settled(f);
  }
});

for (const path of ["immediate", "drain"] as const) for (const reason of ["FILES please", "EMPTY_TURN"] as const) test(`${path} ${reason}: the owner's next turn hears the notice once, and nothing wakes for it`, async (t) => {
  const f = await fixture(t);
  if (path === "drain") await f.post("/api/maintenance/drain", { seconds: 60 });
  f.tg.say(reason);
  if (path === "drain") {
    await waitFor(async () => (await f.messages()).some((m) => m.text === reason && m.telegramReply?.state === "queued"), "not queued");
    await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  }
  const notice = await waitFor(() => f.tg.calls("sendMessage").find((c) => reason === "EMPTY_TURN"
    ? c.body.text === EMPTY : String(c.body.text).startsWith("Not sent here:")), "no terminal notice");
  await waitFor(() => pending(f).length === 1, "notice not kept");
  assert.equal(pending(f)[0].delivery, "sent");
  assert.equal(pending(f)[0].text, notice.body.text, "kept as it went to the phone");
  const before = heardContext(f).length;
  await sleep(400);
  assert.equal(heardContext(f).length, before, "the notice did not start a turn");
  f.tg.say("Follow up on the result");
  const next = inputWords(await turnWith(f, "Follow up on the result"));
  assert.ok(next.includes(OPENS), next);
  assert.ok(next.includes(`${reason === "EMPTY_TURN" ? SAID_EMPTY : SAID_FILES} Bloks sent them ${JSON.stringify(notice.body.text)}.`), next);
  assert.ok(next.includes("This is not a new request, and nothing needs sending again unless it helps them.)"));
  await waitFor(() => pending(f).length === 0, "the turn that heard it did not let it go");
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.text === "ANSWER"), "follow-up did not finish");
  f.tg.say("Another normal message");
  assert.ok(!inputWords(await turnWith(f, "Another normal message")).includes(OPENS), "heard once");
  assert.equal(f.tg.calls("sendMessage").filter((c) => c.body.text === notice.body.text).length, 1, "one notice to the phone");
});

// The loop above is the control: the stub's usual answer carries the
// message's id, and those notices are kept as sent.
for (const path of ["immediate", "drain"] as const) for (const reason of ["FILES please", "EMPTY_TURN"] as const) test(`${path} ${reason}: a notice Telegram answered without a receipt is kept as not confirmed, and not sent again`, async (t) => {
  const f = await fixture(t);
  const isNotice = (c: any) => c.method === "sendMessage" && (reason === "EMPTY_TURN" ? c.body.text === EMPTY : String(c.body.text).startsWith("Not sent here:"));
  f.tg.state.answer = (c) => isNotice(c) ? "bare" : undefined;
  if (path === "drain") await f.post("/api/maintenance/drain", { seconds: 60 });
  f.tg.say(reason);
  if (path === "drain") {
    await waitFor(async () => (await f.messages()).some((m) => m.text === reason && m.telegramReply?.state === "queued"), "not queued");
    await f.h.json("/api/maintenance/drain", { method: "DELETE" });
  }
  const notice = await waitFor(() => f.tg.state.calls.find(isNotice), "no notice");
  await waitFor(() => pending(f).length === 1, "notice not kept");
  assert.equal(pending(f)[0].delivery, "uncertain");
  assert.equal(pending(f)[0].text, notice.body.text);
  f.tg.state.answer = undefined;
  f.tg.say("What happened?");
  const next = inputWords(await turnWith(f, "What happened?"));
  assert.ok(next.includes(`${reason === "EMPTY_TURN" ? SAID_EMPTY : SAID_FILES} Bloks sent them this, but Telegram did not confirm it arrived: ${JSON.stringify(notice.body.text)}.`), next);
  await waitFor(() => pending(f).length === 0, "not let go");
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.text === "ANSWER"), "no answer");
  assert.equal(f.tg.state.calls.filter(isNotice).length, 1, "never sent again");
});

for (const [reason, how, told] of [
  ["FILES please", "refuse", "Bloks tried to send them this, but Telegram refused it, so it did not reach them:"],
  ["EMPTY_TURN", "drop", "Bloks sent them this, but Telegram did not confirm it arrived:"],
] as const) test(`a notice Telegram ${how === "refuse" ? "refused" : "never confirmed"} is told as such, and never sent again (${reason})`, async (t) => {
  const f = await fixture(t);
  const isNotice = (c: any) => c.method === "sendMessage" && (reason === "EMPTY_TURN" ? c.body.text === EMPTY : String(c.body.text).startsWith("Not sent here:"));
  f.tg.state.answer = (c) => isNotice(c) ? how : undefined;
  f.tg.say(reason);
  const notice = await waitFor(() => f.tg.state.calls.find(isNotice), "no notice");
  await waitFor(() => pending(f).length === 1, "notice not kept");
  assert.equal(pending(f)[0].delivery, how === "refuse" ? "failed" : "uncertain");
  if (reason === "FILES please") {
    assert.ok(f.tg.calls("sendMessage").some((c) => c.body.text === "Here are your files."), "the answer itself went");
    assert.deepEqual([...f.tg.calls("sendDocument"), ...f.tg.calls("sendPhoto")].map((c) => (c.body.document ?? c.body.photo).name), ["report.pdf", "chart.png"]);
  }
  f.tg.state.answer = undefined;
  f.tg.say("What happened?");
  const next = inputWords(await turnWith(f, "What happened?"));
  assert.ok(next.includes(`${told} ${JSON.stringify(notice.body.text)}.`), next);
  await waitFor(() => pending(f).length === 0, "not let go");
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.text === "ANSWER"), "no answer");
  assert.equal(f.tg.state.calls.filter(isNotice).length, 1, "never sent again");
});

test("a files line too long for one message goes as one, counting what it cannot name, and is kept as it went", async (t) => {
  const f = await fixture(t);
  f.tg.say("BIGBATCH");
  await waitFor(() => pending(f).length === 1, "notice not kept");
  // every message about those files: one, never one in parts
  const lines = f.tg.calls("sendMessage").filter((c) => /over Telegram's 50 MB|not named here|in the app\./.test(String(c.body.text)));
  assert.equal(lines.length, 1, "one message");
  const text = String(lines[0].body.text);
  assert.ok(text.length <= 4_000, `${text.length}`);
  const named = text.split("(over Telegram's 50 MB)").length - 1;
  assert.ok(named > 0 && named < 40, `${named}`);
  assert.ok(text.startsWith("Not sent here: a-long-file-name-"), text);
  assert.ok(text.endsWith(`; ${40 - named} more files not named here. They are in the app.`), text);
  assert.equal(pending(f)[0].text, text, "kept exactly as it went");
  assert.equal(pending(f)[0].delivery, "sent");
  f.tg.say("And then?");
  assert.ok(inputWords(await turnWith(f, "And then?")).includes(`${SAID_FILES} Bloks sent them ${JSON.stringify(text)}.`));
});

test("identical notices from two events, an engine failure, a restart and refused starts: each turn lets go of only what it heard, and only when it ends well", async (t) => {
  // a failed turn is asked again at once here, so the agent settles soon
  const f = await fixture(t, "codex", false, true, { BLOKS_RETRY_WAIT_MS: "100" });
  f.tg.say("EMPTY_TURN one");
  await waitFor(() => pending(f).length === 1, "first notice not kept");
  const [first] = pending(f);
  assert.equal(first.text, EMPTY);

  await f.reboot();
  assert.deepEqual(pending(f), [first], "a restart keeps it");

  f.tg.say("START_REFUSED");
  await waitFor(() => f.tg.calls("sendMessage").some((c) => String(c.body.text).includes("fixture cannot start this turn")), "no refused start");
  await settled(f);
  const refused = heardContext(f).filter((c) => c.method === "turn/start" && inputWords(c).includes("START_REFUSED"));
  assert.ok(refused.length >= 1);
  for (const c of refused) assert.ok(inputWords(c).includes(JSON.stringify(EMPTY)), "each refused try heard it");
  assert.deepEqual(pending(f), [first], "no refused try let it go");

  // heard beside the engine's failure line, then said again by this turn
  f.tg.say("EMPTY_TURN two");
  const second = inputWords(await turnWith(f, "EMPTY_TURN two"));
  assert.ok(second.includes(`${SAID_EMPTY} Bloks sent them ${JSON.stringify(EMPTY)}.`), second);
  assert.match(second, /an earlier attempt in this conversation failed/, "the engine failure is still told");
  assert.match(second, /fixture cannot start this turn/);
  await waitFor(() => f.tg.calls("sendMessage").filter((c) => c.body.text === EMPTY).length === 2, "no second stand-in");
  const [again] = await waitFor(() => { const now = pending(f); return now.length === 1 && now[0].id !== first.id ? now : null; }, "the turn let go of more or less than it heard");
  assert.equal(again.text, first.text, "the same words from another event are their own notice");

  f.tg.say("Final words");
  const last = inputWords(await turnWith(f, "Final words"));
  assert.equal(last.split(JSON.stringify(EMPTY)).length - 1, 1, "the waiting notice once, not the one let go");
  assert.doesNotMatch(last, /an earlier attempt in this conversation failed/, "the failure line was heard once");
  await waitFor(() => pending(f).length === 0, "the last notice was not let go");
});

test("after the agent's Telegram is unpaired, a notice from before is never heard", async (t) => {
  const f = await fixture(t);
  f.tg.say("FILES please");
  await waitFor(() => pending(f).length === 1, "notice not kept");
  await waitFor(() => f.tg.calls("sendMessage").some((c) => String(c.body.text).startsWith("Not sent here:")), "no notice");
  const unpaired = await f.h.fetch(`/api/bots/${f.bot.id}/telegram`, { method: "POST", body: JSON.stringify({ unpair: true }) });
  assert.equal(unpaired.status, 200);
  await f.post(`/api/bots/${f.bot.id}/messages`, { text: "At the desk now" });
  assert.ok(!inputWords(await turnWith(f, "At the desk now")).includes("A note from Bloks: since your last turn here"));
  await waitFor(() => pending(f).length === 0, "a notice nobody can hear was kept");
});

test("an owner's notice never enters a delegate's turn", async (t) => {
  const f = await fixture(t);
  f.tg.say("Hello there", undefined, STRANGER);
  const person = await waitFor(async () => (await f.h.json(`/api/bots/${f.bot.id}/telegram`)).people.find((p: any) => p.name === "Lee"), "no delegate knock");
  await f.post(`/api/bots/${f.bot.id}/telegram`, { personId: person.id, action: "allow" });
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.chat_id === STRANGER && String(c.body.text).startsWith("This agent cannot answer from Telegram yet")), "no restricted notice");
  const granted = await f.h.fetch(`/api/bots/${f.bot.id}/telegram`, { method: "POST", body: JSON.stringify({ personId: person.id, action: "full" }) });
  assert.equal(granted.status, 200);
  f.tg.say("FILES please");
  const notice = await waitFor(() => f.tg.calls("sendMessage").find((c) => String(c.body.text).startsWith("Not sent here:")), "no owner notice");
  await waitFor(() => pending(f).length === 1, "owner notice not kept");
  f.tg.say("Delegate question", undefined, STRANGER);
  const delegated = await waitFor(() => heardContext(f).find((c) => inputWords(c).includes("Delegate question")), "no delegate input");
  assert.ok(!inputWords(delegated).includes("A note from Bloks: since your last turn here"));
  await waitFor(() => f.tg.calls("sendMessage").some((c) => c.body.chat_id === STRANGER && c.body.text === "ANSWER"), "delegate turn did not finish");
  assert.equal(pending(f).length, 1, "the delegate's turn did not take the owner's notice");
  f.tg.say("Owner follow-up");
  assert.ok(inputWords(await turnWith(f, "Owner follow-up")).includes(JSON.stringify(notice.body.text)));
});
