// The room's workstation dock (GitHub 522, 523): what a room's side dock
// reads to show one of its agents' own tools, as that agent's chat would,
// and the dot each face in its row carries.
//
// An agent works in a room from one of its own conversations. In a room
// that is not shared it is whichever is speaking there now, or the one
// open on the agent otherwise; a shared room gives each agent a
// conversation of its own (sharedLaneFor in server/index.ts), and only
// that one is ever read here: the others hold what the owner said to the
// agent in private, which is not this room's work. What the agent says and
// does is written in the room, under its name.
//
// No React and no page: the tests read it.
import type { DockStatus } from "./dockActivity.ts";
import type { Blok, Bot, Message } from "../state/reducer.ts";

/** The conversation an agent works in for this room, by id, whose changes
 * and timeline are the ones to show. Null in a shared room the agent has
 * not spoken in yet: it has none there. */
export function laneInRoom(
  bot: Pick<Bot, "id" | "threadId" | "activeTaskId"> & { tasks?: ReadonlyArray<{ id: string; room?: string }> },
  room: Pick<Blok, "id" | "sharing" | "lanes">,
): string | null {
  if (room.sharing) return room.lanes?.[bot.id] ?? null;
  return bot.tasks?.find((task) => task.room === room.id)?.id ?? bot.activeTaskId ?? bot.threadId;
}

/** A room's transcript as one of its agents' own: what people said, and
 * what this agent said and did. */
export function rowsOfAgent(messages: readonly Message[], botId: string): Message[] {
  return messages.filter((m) => m.role === "user" || m.from === botId);
}

/** A card this agent put in the room that nobody has answered, and that
 * can still be: an approval, or a question. */
function waitsOnYou(m: Message, botId: string): boolean {
  const card = m.kind === "options" && m.from === botId && !m.deleted ? m.card : undefined;
  return Boolean(card && !card.answered && !card.dismissed && !card.closed && !card.cutOff && !card.withdrawn);
}

/** The browser as far as a face's dot goes (src/lib/appBrowser.ts). */
interface BrowserHeld {
  control: { by: "idle" } | { by: "agent"; botId: string } | { by: "person"; waiting?: { botId: string } };
  tabs: ReadonlyArray<{ dialog?: unknown }>;
}

/**
 * The dot on an agent's face in the row: orange when something of its in
 * this room waits on the person (a card it asked, the browser it wants
 * back, a page dialog it cannot answer), blue while it takes a turn here,
 * none otherwise. What it does in its other conversations is not this
 * room's, and lights nothing here.
 */
export function agentStatus(
  messages: readonly Message[],
  bot: { id: string; busy?: boolean; tasks?: ReadonlyArray<{ room?: string }> },
  roomId: string,
  browser: BrowserHeld | null | undefined,
): DockStatus | null {
  if (messages.some((m) => waitsOnYou(m, bot.id))) return "waiting";
  const here = bot.tasks ? bot.tasks.some((task) => task.room === roomId) : Boolean(bot.busy);
  if (!here) return null;
  const control = browser?.control;
  if (control?.by === "person" && control.waiting?.botId === bot.id) return "waiting";
  if (control?.by === "agent" && control.botId === bot.id && browser?.tabs.some((tab) => tab.dialog)) return "waiting";
  return "working";
}

/** Where a key pressed in the row of faces goes: the next or previous one,
 * around the ends, or the first or last. Null for any other key. */
export function stepInRow(key: string, at: number, count: number): number | null {
  if (!count) return null;
  if (key === "ArrowRight") return (at + 1) % count;
  if (key === "ArrowLeft") return (at - 1 + count) % count;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  return null;
}
