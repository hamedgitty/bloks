// The return address of a Telegram message held while Bloks drains.
// It belongs to that queued request, never to later turns in the lane.
import type { Message, Store } from "./store.ts";
import { mayHaveArrived, send, TelegramError, type TelegramState } from "./telegram.ts";
import { botWords, telegramReply, type TelegramText } from "./telegram-reply.ts";
import type { NoticeDelivery } from "./telegram-notices.ts";
import { telegramOpenUi } from "./telegram-openui.ts";

export interface TelegramReply {
  chatId: number;
  botId?: string;
  generation?: string;
  state: "queued" | "bound" | "sending" | "sent" | "failed" | "uncertain";
  /** Last message at the consuming turn's start. A carryOn notice is
   * stable even when its queued inputs are moved after dispatch. */
  after?: string;
  parts?: number;
  /** A full-access delegate's private chat and grant, rechecked at send. */
  delegate?: import("./telegram-people.ts").TelegramSender;
}

export const queuedTelegramReply = (chatId: number, binding?: { botId: string; generation: string }, delegate?: TelegramReply["delegate"]): TelegramReply =>
  ({ chatId, state: "queued", ...binding, ...(delegate ? { delegate } : {}) });

export class TelegramReturns {
  private store: Store;
  private state: (laneId: string, reply: TelegramReply) => TelegramState;
  private changed: (laneId: string, message: Message) => void;
  private notice: (laneId: string, text: string) => void;
  private files?: (laneId: string, chatId: number, said: Message[], reply: TelegramReply) => Promise<void>;
  private sends = new Set<Promise<void>>();
  private redact: (text: string) => string;
  private told?: (laneId: string, reply: TelegramReply, text: string, delivery: NoticeDelivery) => void;
  private confirmed?: (laneId: string, reply: TelegramReply) => ((result: unknown) => void) | undefined;

  /** `files` sends what the turn left after its answer has gone. Only
   * then: an answer that did not arrive should not be followed by files
   * with nothing to say what they are. `told` hears of a stand-in sent
   * for an answer that had no words, and how it went, so the agent's
   * next turn can be told (server/telegram-notices.ts). `confirmed`,
   * asked as the answer leaves, gives what hears Telegram's receipt for
   * each message of it, so an owner's native reply to that message can
   * show it came after (server/hearing-instruction.ts). */
  constructor(
    store: Store,
    state: (laneId: string, reply: TelegramReply) => TelegramState,
    changed: (laneId: string, message: Message) => void,
    notice: (laneId: string, text: string) => void,
    files?: (laneId: string, chatId: number, said: Message[], reply: TelegramReply) => Promise<void>,
    redact: (text: string) => string = (text) => text,
    told?: (laneId: string, reply: TelegramReply, text: string, delivery: NoticeDelivery) => void,
    confirmed?: (laneId: string, reply: TelegramReply) => ((result: unknown) => void) | undefined,
  ) {
    this.store = store;
    this.state = state;
    this.changed = changed;
    this.notice = notice;
    this.files = files;
    this.redact = redact;
    this.told = told;
    this.confirmed = confirmed;
  }

  get busy() { return this.sends.size > 0; }

  private requests(laneId: string) {
    return this.store.messagesFor(laneId).filter((m) =>
      m.role === "user" && m.kind === "text" && !m.deleted && !m.unsent && m.telegramReply,
    );
  }

  private patch(laneId: string, requests: Message[], patch: Partial<TelegramReply>) {
    const changed = this.store.patchMessages(laneId, requests.map((m) => m.id), (message) => ({
      telegramReply: { ...message.telegramReply!, ...patch },
    }));
    for (const message of changed) this.changed(laneId, message);
  }

  /** Before recovering queues or cut-off turns. No startup replay of a
   * send that may have reached Telegram, or an answer with no owning turn. */
  recover(willContinue: (laneId: string) => boolean) {
    for (const bot of this.store.bots) for (const lane of bot.tasks) {
      for (const message of this.requests(lane.id)) {
        const reply = message.telegramReply!;
        if (reply.state === "sending") {
          this.patch(lane.id, [message], { state: "uncertain" });
          this.notice(lane.id, "Bloks stopped while sending this answer to Telegram. It may have been partly delivered; it has not been sent again.");
        } else if (reply.state === "bound" && !willContinue(lane.id)) {
          this.patch(lane.id, [message], { state: "failed" });
          this.notice(lane.id, "This saved Telegram request has no turn to continue automatically, so its answer was not sent to Telegram.");
        }
      }
    }
  }

  /** Called at turn start, before the engine can speak. Only these
   * queued inputs, or the same request's continuation, gain a return. */
  bind(laneId: string, messageIds: string[] = [], continuing = false) {
    const ids = new Set(messageIds);
    const after = this.store.messagesFor(laneId).at(-1)?.id;
    const requests = this.requests(laneId).filter((message) => {
      const state = message.telegramReply!.state;
      return (state === "queued" && ids.has(message.id)) || (state === "bound" && continuing);
    });
    this.patch(laneId, requests, { state: "bound", after, parts: 0 });
  }

  /** A same-chat follow-up can join this turn without starting a second
   * wait that would send an overlapping copy of the answer. */
  answering(laneId: string, chatId: number, binding?: { botId: string; generation: string }) {
    return this.requests(laneId).some((m) => m.telegramReply!.state === "bound" && m.telegramReply!.chatId === chatId &&
      (!binding || (m.telegramReply!.botId === binding.botId && m.telegramReply!.generation === binding.generation)));
  }

  finish(laneId: string, failure?: string, messageIds: string[] = []) {
    const ids = new Set(messageIds);
    const requests = this.requests(laneId).filter((m) =>
      m.telegramReply!.state === "bound" || (m.telegramReply!.state === "queued" && ids.has(m.id)),
    );
    const address = (reply: TelegramReply) => JSON.stringify([reply.botId, reply.generation, reply.chatId, reply.delegate?.requester]);
    const chats = new Set(requests.map((m) => address(m.telegramReply!)));
    const transcript = this.store.messagesFor(laneId);
    for (const destination of chats) {
      const group = requests.filter((m) => address(m.telegramReply!) === destination);
      const chatId = group[0].telegramReply!.chatId;
      const after = group[0].telegramReply!.after;
      const boundary = after ? transcript.findIndex((m) => m.id === after) : -1;
      const said = failure ? [] : transcript.slice(boundary + 1);
      const answer: TelegramText = failure !== undefined ? { text: failure, markdown: false } :
        this.answerOf(laneId, said);
      // The text is captured before another turn can move the transcript.
      const run = this.say(laneId, group, chatId, answer, said);
      this.sends.add(run);
      void run.finally(() => this.sends.delete(run)).catch((error) => {
        console.error("[bloks] Telegram return could not be recorded:", error);
      });
    }
  }

  /** A held request's answer reads as a live turn's does: interface in the
   * reply is carried as text, within what the agent may show, so words
   * around it never stand in for the whole answer (GitHub 547). A reply
   * with no interface, or one the projection cannot read, is the plain
   * reply as before. */
  private answerOf(laneId: string, said: Message[]): TelegramText {
    const reply = said.findLast(botWords);
    if (reply) {
      const owner = this.store.bots.find((bot) => bot.tasks.some((lane) => lane.id === laneId));
      try {
        const shown = telegramOpenUi(reply, owner?.withoutComponents, this.redact);
        if (shown) return shown;
      } catch {
        // the plain reply below still goes
      }
    }
    return telegramReply(said, this.redact);
  }

  private async say(laneId: string, requests: Message[], chatId: number, answer: TelegramText, said: Message[]) {
    const change = (patch: Partial<TelegramReply>) => {
      this.patch(laneId, requests, patch);
    };
    const reply = requests[0].telegramReply!;
    const state = this.state(laneId, reply);
    if (!state.enabled || !state.token || !Number.isSafeInteger(chatId) || !state.chatIds?.includes(chatId)) {
      change({ state: "failed" });
      this.notice(laneId, "The answer was not sent to Telegram: Telegram is not configured for the chat that asked. The answer is in the app.");
      return;
    }
    // Synchronous atomic message writes, before any network I/O.
    change({ state: "sending", parts: 0 });
    let parts = 0;
    let stopped = false;
    // a stand-in the agent may hear of counts as taken only with Telegram's
    // receipt; an answer with words is sent as it always was
    const receipt = Boolean(answer.empty) && !reply.delegate;
    const heard = this.confirmed?.(laneId, reply);
    try {
      await send(state.token, chatId, answer.text, answer.markdown, () => {
        change({ parts: ++parts });
        const current = this.state(laneId, reply);
        if (!current.enabled || current.token !== state.token || current.generation !== state.generation) throw new Error("the Telegram connection changed during the answer");
      }, () => {
        const current = this.state(laneId, reply);
        stopped = !(current.enabled && current.token === state.token && current.generation === state.generation);
        return !stopped;
      }, false, receipt, heard);
      change({ state: "sent", parts });
      if (answer.empty) this.tell(laneId, reply, answer.text, "sent");
    } catch (error) {
      const uncertain = !(error instanceof TelegramError);
      change({ state: uncertain ? "uncertain" : "failed", parts });
      // The agent is told a refusal only when nothing of it can have
      // arrived, and nothing when Bloks stopped it before any of it left.
      if (answer.empty && !(stopped && !parts)) this.tell(laneId, reply, answer.text, uncertain || mayHaveArrived(error) ? "uncertain" : "failed");
      const partly = parts > 0 ? " It was partly delivered." : uncertain ? " It may have been delivered." : "";
      this.notice(laneId, `The answer ${uncertain ? "may not have reached" : "was not fully sent to"} Telegram.${partly} It has not been sent again. The answer is in the app.`);
      return;
    }
    if (said.length) await this.files?.(laneId, chatId, said, reply).catch(() => {});
  }

  private tell(laneId: string, reply: TelegramReply, text: string, delivery: NoticeDelivery) {
    try { this.told?.(laneId, reply, text, delivery); }
    catch (error) { console.error("[bloks] A Telegram notice could not be kept for the agent:", error); }
  }
}
