// `/turnchanges`: the changes one turn may make, chosen from a chat.
//
// Settings, Behaviour has the same choice (agents.turnChanges, twelve or
// twenty-four). A person who learns in a conversation that a turn ran out
// is already talking to somebody, often on a phone, so they can say it
// there. It is still theirs alone to say, and that is what is here: which
// words count, and which of two choices is the newer one.
//
// Only the command and one of the two numbers, as a message of its own,
// changes anything. An agent may suggest the command, and that is as far
// as it gets: a "yes", a reply, a quote or a forward of what it wrote is
// not the person writing it, and the words are never read for a meaning
// they might have had.
//
// Who may send it and from where is server/index.ts's (turnChangesHere).
import { MORE_TURN_BUDGET, TURN_BUDGET } from "./agent-cli.ts";

export type TurnChangesAsk =
  /** The command alone: what is it now? */
  | { kind: "show" }
  | { kind: "set"; changes: number }
  /** It starts with the command and is not one of the messages that count. */
  | { kind: "unclear" };

/** Reads `/turnchanges`, or null when the message is not the command. The
 * word first, like `/goal`, so anything that starts with it is answered
 * by Bloks and never reaches an engine as a command of its own. */
export function readTurnChanges(text: string): TurnChangesAsk | null {
  const said = text.trim();
  if (!/^\/turnchanges(?:\s|$)/.test(said)) return null;
  if (said === "/turnchanges") return { kind: "show" };
  const changes = /^\/turnchanges[ \t]+(12|24)$/.exec(said)?.[1];
  return changes ? { kind: "set", changes: Number(changes) } : { kind: "unclear" };
}

/** What the workspace has saved, and what is known of the message. */
export interface TurnChangesState {
  /** The limit as it is read now (turnChangesOf). */
  now: number;
  /** When the saved choice was made, in ms. Nothing saved is 0. */
  changedAt: number;
  /** When these words were sent, in ms, for a way in that can hold them
   * up. Absent when they were said to this server just now. */
  sentAt?: number;
  /** The agent's name, when it asks the person before it acts: the choice
   * is then made in Settings, where the person sees what they change. */
  asks?: string;
}

const WHERE = "Settings, Behaviour, Changes in one turn";
const HOW = `send /turnchanges ${TURN_BUDGET} or /turnchanges ${MORE_TURN_BUDGET} as a message of its own`;
const limit = (changes: number) => `One turn of your agents can make ${changes} changes`;

/**
 * What the command does and what the person is told. `save` is there only
 * when the choice is to be kept, and no words means none are owed: the
 * same command again, delivered twice.
 *
 * A choice counts only when it was made after the one that is saved. A
 * message can sit at Telegram while this computer sleeps, or be handed
 * over twice, and by then the person may have chosen again somewhere
 * else. Telegram dates a message to the second, so a tie is not newer
 * either: the person is told, and can say it again.
 */
export function decideTurnChanges(ask: TurnChangesAsk, state: TurnChangesState): { save?: number; text: string } {
  const { now, changedAt, sentAt, asks } = state;
  if (ask.kind === "show") return { text: `${limit(now)}. To change it, ${asks ? `open ${WHERE}` : HOW}.` };
  if (asks) return { text: `Nothing changed. ${asks} asks you before acting, so choose this in ${WHERE}. ${limit(now)} now.` };
  if (ask.kind === "unclear") return { text: `Nothing changed. To change the limit, ${HOW}. ${limit(now)} now.` };
  if (sentAt !== undefined && sentAt === changedAt && ask.changes === now) return { text: "" };
  if (sentAt !== undefined && sentAt <= changedAt) return { text: `Nothing changed. You chose ${now} after sending this. If you want ${ask.changes}, send it again.` };
  return { save: ask.changes, text: `Saved. ${limit(ask.changes)}, from the next turn on. A turn already running keeps the limit it started with.` };
}

/** When the saved choice was made, or 0 for one from before this was kept
 * and for anything that is not a time. */
export function turnChangesAt(saved: unknown): number {
  return typeof saved === "number" && Number.isFinite(saved) && saved > 0 ? saved : 0;
}

/** When a choice made here and now counts from: now, and never before the
 * one it replaces. A command's time is Telegram's clock, which can run a
 * little ahead of this computer's, and that command handed over again
 * would otherwise be newer than what the person has chosen since. */
export function choiceTime(saved: unknown, now = Date.now()): number {
  return Math.max(now, turnChangesAt(saved));
}
