// Every bound the harness enforces, in one place.
//
// The API listens on loopback and checks Origin, so this is not a public
// endpoint. It is still the front door for anything running on the same
// machine, and an unbounded field is an unbounded file on disk, an
// unbounded system prompt, and an unbounded row in the UI. Nothing here
// should ever be hit by a person typing.

/** A single message. Long enough to paste a stack trace or a document. */
export const MAX_MESSAGE_CHARS = 100_000;

/** Names, titles and other one-liners that render in a list. */
export const MAX_NAME_CHARS = 80;
export const MAX_TITLE_CHARS = 160;

/** Two names and a redacted excerpt in a chain-limit refusal/phone preview. */
export const MAX_CHAIN_NAME_CHARS = 50;
export const MAX_CHAIN_EXCERPT_CHARS = 160;

/** Telegram admission stays small; a reply is one plain-text message. */
export const MAX_TELEGRAM_PEOPLE = 100;
export const MAX_PENDING_TELEGRAM_PEOPLE = 20;
export const MAX_CLOSED_TELEGRAM_PEOPLE = 100;
export const MAX_TELEGRAM_REPLY_CHARS = 4096;

/** Requests from let-in people across all of one agent's Telegram groups
 * in an hour. Each can be a turn on the owner's engine; past this a busy
 * group is told once and the rest is dropped before any download. */
export const MAX_TELEGRAM_GROUP_REQUESTS_PER_HOUR = 30;

/** Files and texts one agent sends to its own Telegram chat in an hour
 * with `bloks telegram send`, whatever started its turns, counted
 * together. A turn's changes (twelve, or the person's twenty-four)
 * already bound one turn; this bounds a routine or a watcher that runs
 * every few minutes, so the person's chat does not fill with them. */
export const MAX_TELEGRAM_SENDS_PER_HOUR = 20;

/** One text an agent sends there itself. It goes the way an answer does,
 * a few Telegram messages at most, and something longer is a file. */
export const MAX_TELEGRAM_SEND_TEXT_CHARS = 12_000;

/** What Bloks said in the owner's own Telegram chat that the agent did not
 * write, kept on the lane for the owner's next turn there
 * (server/telegram-notices.ts): the latest few, none longer than one
 * Telegram message. */
export const MAX_TELEGRAM_NOTICES = 20;
export const MAX_TELEGRAM_NOTICE_CHARS = 4_000;

/** Project instruction text in an isolated person's Claude session. */
export const MAX_PERSON_PROJECT_BYTES = 100_000;

/** Descriptions and greetings, which become part of the system prompt. */
export const MAX_DESCRIPTION_CHARS = 4_000;

/** Freeform skill lines on an agent. */
export const MAX_SKILL_CHARS = 400;
export const MAX_SKILLS = 12;

/** Engine-reported invocation metadata, never skill or command bodies. */
export const MAX_ENGINE_COMMANDS = 2048;
export const MAX_ENGINE_COMMAND_BYTES = 1024 * 1024;
export const MAX_ENGINE_COMMAND_ID_CHARS = 128;
export const MAX_ENGINE_COMMAND_DESCRIPTION_CHARS = 300;

/** Request bodies. Screen frames are the only large ones. */
export const MAX_BODY_BYTES = 2_000_000;

/** Webhook events waiting on one busy lane, and their total size with
 * framing and separators. Past either, the sender is told to retry. */
export const MAX_WEBHOOK_QUEUE_ITEMS = 20;
export const MAX_WEBHOOK_QUEUE_BYTES = 100_000;

/** How long a message may wait through a restart and still be sent when
 * Bloks starts again. A restart is usually minutes; a message older than
 * this was written for a moment that has passed, so it is marked not
 * sent and left for the person to send again, never run on its own. */
export const MAX_QUEUED_RECOVERY_MS = 12 * 60 * 60_000;

/** Turns remembered as running, on disk until each one ends (server/cut-off.ts).
 * One per lane in practice; the cap is for a file nobody should trust to
 * stay small on its own. A session reference is an engine's id for its
 * session, which is short; anything longer is not one. */
export const MAX_TURNS_IN_FLIGHT = 200;
export const MAX_SESSION_REF_CHARS = 200;
/** A failure's own words, kept with a turn that is its retry. */
export const MAX_FAILURE_WORDS_CHARS = 300;

/** Room lines waiting for a busy agent, on disk so a restart does not
 * lose them (server/room-tags.ts): agents, rooms and people waited for at
 * once, and lines joined into one waiting turn. */
export const MAX_WAITING_ROOM_LINES = 200;
export const MAX_LINES_PER_WAIT = 50;

/** Simultaneous event-stream listeners. One app needs one. */
export const MAX_SSE_CLIENTS = 32;

/** User-added OpenAI-compatible hosts, and keys on one host. */
export const MAX_CUSTOM_ENDPOINTS = 16;
export const MAX_CUSTOM_KEYS = 8;
export const MAX_KEY_CHARS = 400;
export const MAX_URL_CHARS = 400;

/** MCP servers a person registers, from Settings or brought over from
 * another tool. Each one is a process or a connection an agent's turn
 * opens, so the list stays short enough to read. */
export const MAX_MCP_SERVERS = 16;

/** A model id kept in the defaults for new agents. Real ids are short. */
export const MAX_MODEL_ID_CHARS = 200;

/** A lane's goal (server/goals.ts): what done looks like, the one-line
 * command that has to pass for it to count, and how many turns it may
 * take. The goal is said to the agent every turn and the judge reads it,
 * so it stays a paragraph; the turns are a hard cap on what one goal can
 * spend without the person. */
export const MAX_GOAL_CHARS = 2_000;
export const MAX_GOAL_CHECK_CHARS = 500;
export const MAX_GOAL_TURNS = 100;

/** A member's own keys (server/personal.ts): how many, and how long one
 * may be, the same length the owner's secret card takes. They ride in
 * every turn that member asks for, so the list stays short. */
export const MAX_PERSONAL_SECRETS = 30;
export const MAX_PERSONAL_SECRET_CHARS = 4_000;

/** Trims a value to a cap, returning undefined when there is nothing
 * left. Callers decide whether absent means "skip" or "reject". */
export function clamp(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/** Same, for a list of short strings. */
export function clampList(value: unknown, max: number, count: number): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out = value
    .map((item) => clamp(item, max))
    .filter((item): item is string => Boolean(item))
    .slice(0, count);
  return out.length ? out : undefined;
}

/** Maximum text copied from an ACP form into a request card. */
export const MAX_ACP_FORM_MESSAGE_CHARS = 4_000;
