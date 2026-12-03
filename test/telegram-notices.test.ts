import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Store paths are fixed when config loads: isolate before importing it.
const fixtureHome = mkdtempSync(join(tmpdir(), "bloks-telegram-notices-"));
const previousHome = process.env.HOME;
process.env.HOME = fixtureHome;
const { Store } = await import("../server/store.ts");
const { CarriedNotices, noticeLine, noticesFor, withNotice } = await import("../server/telegram-notices.ts");
const { MAX_TELEGRAM_NOTICE_CHARS, MAX_TELEGRAM_NOTICES } = await import("../server/limits.ts");
const { TelegramReturns } = await import("../server/telegram-returns.ts");
type TelegramNotice = import("../server/telegram-notices.ts").TelegramNotice;
type NoticeDelivery = import("../server/telegram-notices.ts").NoticeDelivery;
type Message = import("../server/store.ts").Message;
after(() => {
  if (previousHome === undefined) delete process.env.HOME;
  else process.env.HOME = previousHome;
  rmSync(fixtureHome, { recursive: true, force: true });
});

const by = { instanceId: "claude", model: "claude-sonnet-5" };
const binding = { generation: "gen-1", ownerUserId: 101 };
let ids = 0;
const notice = (over: Partial<TelegramNotice> = {}): TelegramNotice => ({
  id: `n${++ids}`, kind: "empty", text: "(the agent finished without saying anything)", delivery: "sent",
  generation: binding.generation, ownerUserId: binding.ownerUserId, at: 1, ...over,
});

function fixture() {
  const store = new Store(() => by);
  const bot = store.createBot({ name: "Notices" });
  const lane = bot.tasks[0]!;
  const waiting = () => (store.taskByThread(lane.id)?.task.telegramNotices ?? []).map((n) => n.id);
  return { store, lane, waiting };
}

test("two identical notices from two events, and one said during the turn: only the turn's own are let go, when it ends well", () => {
  const { store, lane, waiting } = fixture();
  const first = notice(), second = notice();
  assert.equal(first.text, second.text);
  store.addTelegramNotice(lane.id, first);
  store.addTelegramNotice(lane.id, second);
  const { hear, stale } = noticesFor(store.taskByThread(lane.id)?.task.telegramNotices, binding);
  assert.deepEqual(hear.map((n) => n.id), [first.id, second.id], "both heard, neither folded into the other");
  assert.deepEqual(stale, []);
  const carried = new CarriedNotices();
  // the engine took the turn; nothing is let go yet
  assert.deepEqual(carried.carry(lane.id, "turn-1", hear.map((n) => n.id)), []);
  const meanwhile = notice({ kind: "files", text: "Not sent here: a.zip (Telegram answered HTTP 413). It is in the app." });
  store.addTelegramNotice(lane.id, meanwhile);
  // another lane's turn ending, or this lane's other turn, lets nothing go
  assert.deepEqual(carried.end("other-lane", "turn-1", true), []);
  assert.deepEqual(carried.end(lane.id, "turn-0", true), []);
  store.dropTelegramNotices(lane.id, carried.end(lane.id, "turn-1", true));
  assert.deepEqual(waiting(), [meanwhile.id], "the one said meanwhile waits for the next turn");
});

test("a turn refused after its engine took it, or one that failed, lets nothing go", () => {
  const { store, lane, waiting } = fixture();
  const kept = notice();
  store.addTelegramNotice(lane.id, kept);
  const carried = new CarriedNotices();
  carried.carry(lane.id, "turn-1", [kept.id]);
  store.dropTelegramNotices(lane.id, carried.end(lane.id, "turn-1", false));
  assert.deepEqual(waiting(), [kept.id]);
  // the retry hears it again, and lets it go when it ends well
  carried.carry(lane.id, "turn-2", [kept.id]);
  store.dropTelegramNotices(lane.id, carried.end(lane.id, "turn-2", true));
  assert.deepEqual(waiting(), []);
});

test("a turn that ends before its engine said it took it is settled all the same", () => {
  const carried = new CarriedNotices();
  assert.deepEqual(carried.end("lane", "early-fail", false), []);
  assert.deepEqual(carried.carry("lane", "early-fail", ["a"]), [], "a refused start keeps them");
  assert.deepEqual(carried.end("lane", "early-ok", true), []);
  assert.deepEqual(carried.carry("lane", "early-ok", ["a", "b"]), ["a", "b"], "one that ended well lets them go");
  assert.deepEqual(carried.end("lane", "early-ok", true), [], "and only once");
});

test("a restart keeps every notice still waiting", () => {
  const { store, lane } = fixture();
  const kept = [notice(), notice({ delivery: "failed" }), notice({ delivery: "uncertain" })];
  for (const one of kept) store.addTelegramNotice(lane.id, one);
  // heard by a turn that never ended before the restart
  new CarriedNotices().carry(lane.id, "turn-1", kept.map((n) => n.id));
  const restarted = new Store(() => by);
  assert.deepEqual(restarted.taskByThread(lane.id)?.task.telegramNotices, kept);
});

test("only the agent's current connection, to its current owner, hears them", () => {
  const mine = notice();
  const before = notice({ generation: "gen-0" });
  const otherOwner = notice({ ownerUserId: 202 });
  const all = [mine, before, otherOwner];
  assert.deepEqual(noticesFor(all, binding), { hear: [mine], stale: [before.id, otherOwner.id] });
  // rebound to a new connection, or not paired at all: none can be heard
  assert.deepEqual(noticesFor(all, { generation: "gen-2", ownerUserId: 101 }).hear, []);
  assert.deepEqual(noticesFor(all, { generation: "gen-1" }).hear, []);
  assert.deepEqual(noticesFor(all, undefined), { hear: [], stale: all.map((n) => n.id) });
});

test("a lane keeps the latest few, none longer than a Telegram message", () => {
  let kept: TelegramNotice[] | undefined;
  for (let i = 0; i < MAX_TELEGRAM_NOTICES + 3; i++) kept = withNotice(kept, notice({ text: `${i}` }));
  assert.equal(kept!.length, MAX_TELEGRAM_NOTICES);
  assert.equal(kept![0]!.text, "3");
  assert.equal(withNotice(undefined, notice({ text: "x".repeat(MAX_TELEGRAM_NOTICE_CHARS + 1_000) }))[0]!.text.length, MAX_TELEGRAM_NOTICE_CHARS);
});

test("the agent is told whose words they are, each word for word, and whether it arrived", () => {
  const line = noticeLine([
    notice(),
    notice({ kind: "files", text: "Not sent here: a.zip (Telegram answered HTTP 413). It is in the app.", delivery: "failed" }),
    notice({ kind: "files", text: "Telegram did not confirm b.pdf (timed out). It may have arrived, and it is in the app.", delivery: "uncertain" }),
  ]);
  assert.match(line, /^\(A note from Bloks: /);
  assert.match(line, /These are Bloks' words, not yours and not the person's\./);
  assert.ok(line.includes(`ended without words, so in place of an answer Bloks sent them ${JSON.stringify("(the agent finished without saying anything)")}.`));
  assert.ok(line.includes(`Bloks tried to send them this, but Telegram refused it, so it did not reach them: ${JSON.stringify("Not sent here: a.zip (Telegram answered HTTP 413). It is in the app.")}.`));
  assert.ok(line.includes(`Bloks sent them this, but Telegram did not confirm it arrived: ${JSON.stringify("Telegram did not confirm b.pdf (timed out). It may have arrived, and it is in the app.")}.`));
  assert.match(line, /This is not a new request, and nothing needs sending again unless it helps them\.\)$/);
});

test("a held request's stand-in is heard as Telegram answered it, taken only with a receipt, and not at all when Bloks stopped it before it left", async (t) => {
  const STAND_IN = "(the agent finished without saying anything)";
  const ok = () => new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
  const refused = (status: number) => () => new Response(JSON.stringify({ ok: false, description: "no" }), { status });
  let answer = ok;
  const sent: string[] = [];
  t.mock.method(globalThis, "fetch", async (_url: Parameters<typeof fetch>[0], options?: RequestInit) => {
    sent.push(JSON.parse(String(options?.body)).text);
    return answer();
  });
  const held = async (telegram: () => Response, connected: (check: number) => boolean = () => true, words?: string) => {
    answer = telegram;
    sent.length = 0;
    const rows = [{ id: "request", at: 1, role: "user", kind: "text", text: "ASK", queued: true, telegramReply: { chatId: 42, state: "queued" } }] as Message[];
    const store = {
      bots: [{ tasks: [{ id: "lane" }] }],
      messagesFor: () => rows,
      patchMessages: (_lane: string, ids: string[], patch: (m: Message) => Partial<Message>) => rows.filter((m) => ids.includes(m.id)).map((m) => Object.assign(m, patch(m))),
    } as unknown as InstanceType<typeof Store>;
    let checks = 0;
    const told: NoticeDelivery[] = [];
    const returns = new TelegramReturns(store, () => ({ enabled: connected(++checks), token: "TEST", chatIds: [42] }), () => {}, () => {}, undefined, undefined,
      (_lane, _reply, text, delivery) => { assert.equal(text, STAND_IN); told.push(delivery); });
    returns.bind("lane", ["request"], true);
    if (words) rows.push({ id: "answer", at: 2, role: "bot", kind: "text", text: words } as Message);
    returns.finish("lane");
    while (returns.busy) await new Promise((resolve) => setTimeout(resolve, 5));
    return { told, sent: [...sent], state: rows[0]!.telegramReply!.state };
  };
  assert.deepEqual(await held(ok), { told: ["sent"], sent: [STAND_IN], state: "sent" });
  assert.deepEqual(await held(refused(403)), { told: ["failed"], sent: [STAND_IN], state: "failed" });
  // Telegram failing on its own side, or the line dropping, may have let it through
  assert.deepEqual(await held(refused(502)), { told: ["uncertain"], sent: [STAND_IN], state: "failed" });
  assert.deepEqual(await held(() => { throw new TypeError("fetch failed"); }), { told: ["uncertain"], sent: [STAND_IN], state: "uncertain" });
  // the connection changed before it left: the person got nothing, and the agent is told nothing
  assert.deepEqual(await held(ok, (check) => check === 1), { told: [], sent: [], state: "uncertain" });
  // a success without the message's id is no receipt: not confirmed, and not sent again
  const bare = () => new Response("{}");
  assert.deepEqual(await held(bare), { told: ["uncertain"], sent: [STAND_IN], state: "uncertain" });
  assert.deepEqual(await held(() => new Response(JSON.stringify({ ok: true, result: {} }))), { told: ["uncertain"], sent: [STAND_IN], state: "uncertain" });
  // an answer with words is sent as it always was
  assert.deepEqual(await held(bare, undefined, "Here it is."), { told: [], sent: ["Here it is."], state: "sent" });
});
