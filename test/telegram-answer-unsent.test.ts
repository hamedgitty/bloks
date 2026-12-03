// The answer to a Telegram request that Telegram would not take (GitHub
// 576): it is never let go without a trace. The log says why, the agent's
// conversation says it did not reach Telegram, and the chat hears of it
// only when Telegram said no outright, never after a send that may have
// arrived. What the owner's chat is told, the agent hears on its next
// turn, as Bloks' words (server/telegram-notices.ts). Telegram is a
// loopback stub and the engine a fixture.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { CHAT, fixture, heardContext, inputWords, sleep, waitFor } from "./helpers/telegram-native.ts";

const ANSWER = "PLAIN FINAL ANSWER";
const TOLD = "The answer could not be sent here. It is in Bloks.";
type Fixture = Awaited<ReturnType<typeof fixture>>;
const answersTo = (f: Fixture) => f.tg.calls("sendMessage").filter((c) => c.body.chat_id === CHAT && !c.body.disable_notification);
const unsent = async (f: Fixture) => (await f.messages()).filter((m) => m.kind === "notice" && /reach(ed)? Telegram/.test(m.text ?? ""));

test("an answer Telegram refuses is logged, noted in the conversation, the chat is told, and the agent hears what it was told", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.root, "openui-answer.json"), JSON.stringify(ANSWER));
  f.tg.state.answer = (c) => c.method === "sendMessage" && String(c.body.text).includes(ANSWER) ? "refuse" : undefined;
  const before = answersTo(f).length;
  f.tg.say("OPENUI_IMMEDIATE", undefined, CHAT);
  const [notice] = await waitFor(async () => { const found = await unsent(f); return found.length ? found : undefined; }, "no notice in the conversation");
  assert.equal(notice.text, "The answer did not reach Telegram: Telegram answered HTTP 400. It has not been sent again.");
  await waitFor(() => answersTo(f).slice(before).some((c) => c.body.text === TOLD), "the chat was not told");
  assert.match(f.h.logs(), /\[telegram\] the answer to a request in \S+ did not reach the chat after 0 part\(s\): Telegram answered HTTP 400/);
  f.tg.say("And then?", undefined, CHAT);
  const next = await waitFor(() => heardContext(f).find((c) => c.method === "turn/start" && inputWords(c).includes("And then?")), "no next turn");
  assert.ok(inputWords(next).includes(`Telegram refused your answer to their Telegram message, so in place of it Bloks sent them ${JSON.stringify(TOLD)}.`), inputWords(next));
});

test("an answer whose send may have arrived is logged and noted, and the chat is not told", async (t) => {
  const f = await fixture(t);
  writeFileSync(join(f.root, "openui-answer.json"), JSON.stringify(ANSWER));
  f.tg.state.answer = (c) => c.method === "sendMessage" && String(c.body.text).includes(ANSWER) ? "drop" : undefined;
  const before = answersTo(f).length;
  f.tg.say("OPENUI_IMMEDIATE", undefined, CHAT);
  const [notice] = await waitFor(async () => { const found = await unsent(f); return found.length ? found : undefined; }, "no notice in the conversation");
  assert.equal(notice.text, "The answer may not have reached Telegram: the connection to Telegram dropped. It may have been delivered. It has not been sent again.");
  assert.match(f.h.logs(), /\[telegram\] the answer to a request in \S+ did not reach the chat after 0 part\(s\): the connection to Telegram dropped/);
  await sleep(500);
  // the one try at the answer, and nothing after it: it may be there already
  assert.deepEqual(answersTo(f).slice(before).map((c) => c.body.text), [ANSWER]);
});
