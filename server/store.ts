// Agent + thread persistence. bots.json holds agent records (including the
// thread to instance binding and per-instance resume cursors: persist
// that binding from day one, because retrofitting it is painful).
// messages-<threadId>.json holds the folded transcript.
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

import type { HeldSay } from "./agent-chain.ts";
import type { ChangesSummary } from "./checkpoints.ts";
import type { TelegramReply } from "./telegram-returns.ts";
import { readSaved, writeFileAtomic } from "./atomic-write.ts";
import { DATA_DIR } from "./config.ts";
import { compactedNotice, readingFor, type Reading } from "./context.ts";
import { newId, type ModelSelection, type ThreadId } from "./contracts.ts";
import { readGoal, type Goal } from "./goals.ts";
import { LOST_OFFER } from "./hearing-setup.ts";
import { withNotice } from "./telegram-notices.ts";

export type BlokColor =
  | "green"
  | "blue"
  | "red"
  | "orange"
  | "purple"
  | "cyan"
  | "pink"
  | "yellow"
  | "teal"
  | "coral";

export type BlokShape =
  | "star"
  | "burst"
  | "diamond"
  | "bit"
  | "triangle"
  | "cloud"
  | "drop"
  | "invader";

export type BlokExpression =
  | "deadpan"
  | "friendly"
  | "focused"
  | "thinking"
  | "excited"
  | "sleepy"
  | "surprised"
  | "skeptical"
  | "worried"
  | "mischievous";

export interface OptionCardData {
  title: string;
  subtitle: string;
  options: string[];
  answered?: string;
  dismissed?: boolean;
  /** An engine's question, every question of its ask in order, each with
   * its own options (server/harness/ask-questions.ts). The subtitle and
   * options above stay the first question's, with "(+N more)" when there
   * are others, for a client that reads only those. */
  questions?: import("./harness/ask-questions.ts").AskQuestion[];
  /** What the agent said in this turn just before asking, so the card can
   * be answered without scrolling up to find out what it is about. Only
   * ever its own words, and only when it said some. */
  agentSaid?: string;
  /** The message `agentSaid` came from, which the card leaves the words
   * out for while it is on screen. */
  agentSaidId?: string;
  /** The answers the person sent, one per question, once the engine has
   * them. A secret's is never kept, only that it was given. */
  answers?: import("./harness/ask-questions.ts").AskAnswers;
  /** Set when the agent is genuinely blocked on this card. Its absence
   * means the card is a setup question, which can be ignored. */
  requestId?: string;
  /** The tool an approval card is about, so the answer can be
   * remembered as a rule about that tool. */
  tool?: string;
  /** Set when a workflow run is parked on this card. Answering it
   * resumes that run rather than saying anything to an agent, so it goes
   * to its own route (server/workflows.ts explains why a run waits on
   * disk rather than in memory). */
  runId?: string;
  /** Set on an approval shown to a member of a shared room: it is the
   * owner's to answer, so the member sees it waiting, without buttons. */
  ownerOnly?: boolean;
  /** In a shared room, the person whose message led to this approval.
   * They can never be the one to answer it. */
  askedFor?: string;
  /** Who answered, when it was not the owner. */
  answeredBy?: string;
  /** The turn that asked was cut off when Bloks stopped. Nothing is
   * waiting on an answer any more, and none is ever taken as one. */
  cutOff?: boolean;
  /** Why it closed with nobody having answered it (a timeout, the turn
   * ending, the engine closing it), in the words the card shows. Such a
   * card stays in the conversation, where one only hidden read as a
   * question that was never asked. */
  closed?: string;
  /** The agent that asked withdrew the question, the person having
   * settled it some other way. `closed` says so in English; the app says
   * it in the reader's language. */
  withdrawn?: boolean;
  /** Present when an agent proposed an app watcher (server/app-watch.ts):
   * what it would watch and who would act where, for the person to start
   * or not. Answered through the watcher's own routes, never as a reply. */
  appWatch?: {
    watcherId: string;
    toolkit: string;
    appName: string;
    trigger: string;
    eventName: string;
    config: Record<string, string | number | boolean>;
    filter: string[];
    botId: string;
    agentName: string;
    conversation: string;
    instruction: string;
  };
  /** Present when an agent pointed the person at a place in the app
   * (`bloks open`, server/where.ts): one button that opens it, and the
   * way there in words for a window or a phone that cannot. */
  open?: import("./where.ts").OpenPlan;
  /** Present when an agent proposed changing a setting
   * (server/settings-proposals.ts): answered through its own route, never
   * as a reply, and applied only on the person's Change. */
  settingsProposal?: import("./settings-proposals.ts").ProposalCard;
  /** Present when an agent proposed changing other agents' models
   * (server/model-proposals.ts): every change on one card, answered
   * through its own route by the owner alone, all applied or none. */
  modelProposal?: import("./model-proposals.ts").ModelProposalCard;
  /** Present when an agent asked to add a new skill to the library and
   * use it (server/skill-requests.ts): answered through its own route,
   * and added only on the person's Add. */
  skillRequest?: import("./skill-requests.ts").SkillRequestCard;
  /** Present when an agent asked, on the owner's word, to set up hearing
   * with a key file (server/hearing-setup.ts): the server's own prompt,
   * answered by the owner alone, here or in the Telegram chat it was
   * shown in. */
  hearingOffer?: import("./hearing-setup.ts").HearingOfferCard;
  /** Present when a lead has proposed hiring a team (server/teams.ts). */
  team?: {
    room: string;
    brief: string;
    members: Array<{ name: string; title: string; description: string; skills: string[] }>;
  };
}

/** A message between two agents, as it shows in either agent's chat.
 * "in" is one that arrived from another agent and "out" is the sender's
 * own record of sending it; the person's chat shows these as compact
 * rows, and the whole exchange opens from either. "reply" is only found
 * on messages written by 2.5.14 to 2.5.16, which marked what an agent
 * said in a turn another agent started; that is `afterAgent` now. */
export interface AgentNote {
  dir: "in" | "out" | "reply";
  peerId: string;
  peerName: string;
  /** "out" only: whether it was taken, queued behind a running turn, or
   * refused. A queued one moves on to "sent" when its turn takes it, or
   * to "failed" when it is taken back or never sent (AgentNote.record). */
  status?: "sent" | "queued" | "failed" | "uncertain";
  /** "in" only, on words that waited behind a turn: where the sender's
   * own record of sending them is, so that record can follow them when
   * they go, are taken back, or are never sent (GitHub 337). Absent on
   * words that never waited, and on any that waited before it was kept. */
  record?: { laneId: string; id: string };
  /** "in" only: the sender's conversation when it wrote these words, so
   * a reply can go back to the tab that asked rather than the sender's
   * first conversation. Absent from messages written before it was kept. */
  laneId?: string;
  /** "out" only, on a record that went from "queued" to "failed": why the
   * words were dropped before they were read, and whether this
   * conversation's next turn has been told. The sender may have moved on
   * by then, so it hears once, in one line, on its next turn here, and
   * nothing starts a turn just to say it. */
  dropped?: { why: DroppedWhy; told?: true };
}

/** Why words that waited for another agent were never read: taken back
 * by the agent that sent them, deleted by the person, not sent (the
 * recipient was archived or held, refused them, or Bloks restarted
 * before they went), or the conversation they waited in was closed. */
export type DroppedWhy = "taken-back" | "removed" | "not-sent" | "closed";

/** One note recall added to a turn (Message.recalled). */
export interface RecalledNote {
  kind: "conversation" | "room" | "memory";
  /** The conversation or room it came from, and the message. A memory
   * note names its file instead. */
  threadId?: string;
  messageId?: string;
  memory?: string;
  /** Where, as the person calls it: a conversation's title, a room's
   * name, a memory file's name. */
  where: string;
  at: number;
  /** Who said it, for a note from a conversation. */
  who?: string;
  /** The excerpt, as the agent was given it. */
  text: string;
}

export interface Message {
  codexText?: import("./codex-text.ts").CodexText;
  /** A person actually accepted into this running Codex turn, not queued. */
  joinedTurnId?: string;
  /** Between two agents rather than with the person; see AgentNote. */
  agent?: AgentNote;
  /** A record of taking back waiting words, not a send to the peer. */
  takeBack?: { peerId: string; peerName: string; messages: Array<{ id: string; laneId: string; text: string }> };
  /** Said in this agent's own chat during a turn another agent's message
   * started. Context only: it was not sent to that agent (an agent does
   * that with \`bloks say\`), so it is shown in full like any reply, with
   * a link to the exchange, and never as a message between them. */
  afterAgent?: { peerId: string; peerName: string };
  /** Set on a room message that was said in the room's linked chat
   * channel, so the bridge does not say it there a second time. */
  via?: "slack" | "discord" | "whatsapp" | "signal" | "watcher" | "email" | "webhook" | "routine" | "goal" | "intent" | "incident" | "service" | "extension";
  /** Created only by strict trusted-host wake ingress. Never from client input. */
  serviceWake?: import("./service-wakes.ts").ServiceWake;
  /** Posted by a standing intent (server/intents.ts): a note in its own
   * words, or the line saying it brought an agent in. Never matched by
   * an intent, its own or another's. */
  intent?: { id: string; name: string };
  /** The incident desk (server/incidents.ts). On a lead's quiet turn
   * (`via: "incident"`), the note that handed it the incident; on a
   * notice, the person's card for one ("needs-you"), or the one card
   * that stands for many while the desk is quiet ("summary"). A card's
   * `state` turns to resolved, with a few words on how, when it is
   * over. A client that does not know the field shows the notice's
   * text, which says the same thing. */
  incident?: { id: string; kind: "note" | "needs-you" | "summary"; state?: "open" | "resolved"; resolution?: string };
  /** A notice that a routine or a watcher stopped running on its own
   * after failing again and again, so the chat can offer what to do
   * about it (fix it, pause it, remove it) where the person reads it. */
  failing?: { kind: "routine" | "watcher"; id: string; name: string };
  /** The routine's name and start mode when this message was written,
   * `quiet` when its agent was told it may answer QUIET, and `brief`
   * when its answer goes to the morning brief rather than a notification. */
  routine?: { name?: string; manual: boolean; quiet?: boolean; brief?: boolean };
  /** Part of a quiet check-in: a routine's prompt that the agent answered
   * with QUIET, that answer, and what the turn did in between. Nothing in
   * it needed the person, so it marked nothing unread, notified nobody,
   * and the chat folds a run of them into one muted line. */
  quiet?: boolean;
  /** The user's selection on a decision component; distinct from the agent's recommendation. */
  decisionChoice?: number;
  id: string;
  role: "bot" | "user";
  /** Which agent spoke, in a room with more than one. Absent in solo
   * chats, where the agent is unambiguous. */
  from?: string;
  /** A notice that is something happening in the room (someone joined,
   * someone left) rather than something going wrong. */
  event?: boolean;
  /** A notice about the lane's goal (server/goals.ts): set, or where it
   * ended up. Done follows the reply switch; blocked alone is a record,
   * not a question for the person. */
  goal?: "set" | "done" | "blocked" | "out" | "paused";
  /** A notice that agents stopped at the workspace turn limit (server/agent-chain.ts):
   * an agent message was refused, or scheduled work did not start.
   * Nothing is held for delivery. It marks the conversation unread but
   * does not ask the person a question or wake the phone. A room mention
   * held at MAX_AGENT_HOPS (server/room-hops.ts) is said the same way. */
  chainHeld?: boolean;
  /** Direct hold dedupe, excluding the redacted excerpt. */
  chainHoldKey?: string;
  /** The messages a direct hold kept from this conversation's agent,
   * whole or cut at MAX_HELD_SAY_CHARS (server/agent-chain.ts). Each
   * goes in with the agent's next turn that starts for any other reason,
   * once, and is marked `delivered` then; none starts a turn or wakes
   * anyone (GitHub 376). On disk with the conversation, so a restart
   * keeps what has not gone yet. */
  heldSays?: HeldSay[];
  /** What a chat on the phone is told of this notice instead of its
   * text: the error alone, when the app's notice also says where to set
   * a backup, which means nothing there (GitHub 284). */
  phoneText?: string;
  /** A notice marking where the engine compacted its own session, and by
   * how much. A line in the conversation, not a warning, and never news:
   * it marks nothing unread and is not carried into a linked channel. */
  compaction?: { before: number | null; after: number | null; idle?: boolean };
  /** A completed fresh-session reset: persistent transcript information,
   * not a warning, reply, or new attention. */
  sessionReset?: boolean;
  /** Server-created. Words an agent started with no other agent named as
   * their sender: its own to itself, or a job one posted on the board. They
   * carry no `from` and no `agent` note, and are never the person's words,
   * however they read (server/model-instructions.ts). Never read from a
   * client body. */
  selfSent?: true;
  /** Server-written, on the owner's own message: what an agent did with it
   * as an instruction to change agents' models (server/model-instructions.ts),
   * which agent and when, and the answer it got. One use per message: a
   * second call answers this again and changes nothing. Never read from a
   * client body. */
  modelInstruction?: { botId: string; at: number; status: number; result: Record<string, unknown> };
  /** The same for the owner's instruction to set up hearing
   * (server/hearing-setup.ts), with the prompt it led to, if any. */
  hearingInstruction?: { botId: string; at: number; status: number; result: Record<string, unknown>; offer?: string };
  /** Which person wrote a user message in a shared room: a person id from
   * server/people.ts. Absent means the owner, which is every message
   * written before rooms could be shared. */
  author?: string;
  /** Server-written, on a member's message: the attachment tags in its
   * words were put there by this server for files that member uploaded
   * (server/member-attachments.ts), not typed. Never read from a client
   * body, and not sent to one. */
  attached?: true;
  /** An agent's message in somebody's private conversation that the
   * owner or an admin asked it to send from a team conversation or a
   * room: who asked ("owner" or a person id), and their name then. */
  onBehalf?: { by: string; name: string };
  kind:
    | "text"
    | "options"
    | "activity"
    | "screen"
    | "notice"
    | "artifact"
    | "connector"
    | "secret"
    | "component"
    | "changes";
  text?: string;
  card?: OptionCardData;
  /** component messages: an answer that is not a paragraph. Validated in
   * server/components.ts before it ever reaches a screen, because what
   * arrives is JSON an agent wrote. */
  component?: Record<string, unknown>;
  /** text messages: the interface the reply drew, one entry per openui
   * fence that parsed, as a plain tree for a client that draws it
   * without a parser (server/genui.ts, docs/GENERATIVE_UI.md). Written
   * by the server from the reply's own text, never from a client body. */
  ui?: import("./genui.ts").UiEntry[];
  /** changes messages: what a turn did to the files in its folder, and
   * whether it has been undone. See server/checkpoints.ts. */
  changes?: ChangesSummary;
  /** activity messages: tool name + outcome */
  /** `stopped`: the turn ended before this call reported back, so it
   * will never say whether it worked. */
  tool?: { name: string; command?: string; ok?: boolean; stopped?: boolean };
  /** activity messages: this call was the 5th, 10th or 20th time its turn
   * made the very same call (server/repeats.ts). On one row a turn, the
   * latest to reach a higher mark; the row before it loses it. Beside
   * `tool` rather than in it, because a call's result replaces `tool`. */
  repeated?: number;
  /** screen messages: what the agent's desktop looked like, base64 */
  png?: string;
  mime?: string;
  /** set when this message answers an earlier one */
  replyTo?: { id?: string; author: string; excerpt: string; quote?: string; canvas?: { id: string; picked?: string[] } };
  /** Said in one of the room's topics (server/room-topics.ts), not its
   * main stream. */
  topicId?: string;
  /** Moved from the main stream into its topic, by the room's lead or the
   * owner (server/room-topics.ts): who moved it ("owner", a person's id or
   * "agent:<id>") and when. Said in the main stream too. */
  moved?: { by: string; at: number };
  /** artifact messages: a file the agent saved to its deliverables dir */
  artifact?: { name: string; mime: string; size: number };
  /** Sent while the lane was busy; drains into the next turn. Not part
   * of the conversation until then: it is moved to the end of the
   * transcript when it goes (Store.moveToEnd). */
  queued?: boolean;
  /** When it was queued. Written since 2.5.19; a queued message without
   * it predates recovery after a restart and is never run by it. */
  queuedAt?: number;
  /** The server queued these words while finishing up to restart, or
   * while the agent's engine is paused (server/engine-pauses.ts).
   * Cleared when delivered; never accepted from a client body. */
  waitsFor?: "restart" | "pause";
  /** When the pause it waits for ends. */
  waitsUntil?: number;
  /** Taken by the turn already running in its lane (steerLane) rather
   * than starting one. Every other message from the person, another
   * agent, a routine or a watcher is where a turn begins, so this is
   * what lets a finished turn be read back as one turn (GitHub 257),
   * and where a Redo of it goes back to: the nearest earlier message
   * without this (server/redo.ts). Absent on anything written before it
   * was recorded, which then reads as having started a turn of its own. */
  midTurn?: boolean;
  /** What happened to the person's message because a turn was running
   * when they sent it, and the line that says so under it: it went into
   * that turn, the turn was stopped for it, or it waited (server/delivery.ts).
   * Absent on a message that started a turn of its own. */
  delivery?: import("./delivery.ts").Delivery;
  /** One preparation-bound input. The message remains the authority for
   * its words and sender; this records only its delivery state and source. */
  preparation?: {
    attempt: string;
    state: "pending" | "dispatching" | "joined" | "next" | "uncertain" | "not-sent";
    /** Dismissed from waiting, while its unknown input remains excluded from replay. */
    dismissed?: boolean;
    source?: { chatId: number; senderId: number; messageId: number; topicId?: number; generation: string };
  };
  /** Who a room's Auto sent a message that named nobody to, and why, or
   * that the lead took it instead (server/room-route.ts). On the
   * person's own message, and drawn as the quiet line above the reply. */
  route?: import("./room-route.ts").RoomRoute;
  /** Server-only return address for a Telegram request queued during
   * drain. Preserved on edits, never accepted from a client body. */
  telegramReply?: TelegramReply;
  /** The person said this from Telegram rather than typing it here. It
   * is their own words everywhere else; the one thing it changes is that
   * the app does not offer to redo it (server/redo.ts), since what was
   * answered went to the chat that asked. A Telegram message written
   * before this was recorded reads as one typed here. */
  fromTelegram?: boolean;
  /** Server-created transport identity. A removed or replaced bot cannot
   * start a queued request that belonged to its previous connection.
   * `secondhand`: forwarded, or with somebody's words quoted in it, so it
   * is read like any message and never taken as an instruction of the
   * owner's (server/model-instructions.ts notOwners). */
  telegramBinding?: { botId: string; generation: string; secondhand?: true };
  telegramPerson?: import("./telegram-people.ts").TelegramSender;
  /** Server-created. Said on Telegram by a person the owner gave full
   * access (GitHub 320): their turn runs as the agent's own, and its
   * answer goes to their chat. Never read from a client body. */
  telegramDelegate?: import("./telegram-people.ts").TelegramSender;
  /** A verified owner's group destination, independent of owner trust. */
  telegramGroup?: import("./telegram-people.ts").TelegramOwnerGroup;
  /** Explicit reply, kept in the owner's transcript with its send result. */
  telegramSent?: { personId: string; name: string; audience?: string; state: "sending" | "sent" | "uncertain" | "failed" };
  /** Server-created. Said on Signal: by the owner, or by a person the
   * owner let in (`personId`), on the agent's connection as it was then.
   * Never read from a client body. */
  fromSignal?: { botId: string; generation: string; personId?: string };
  /** Server-only: the Claude instance that accepted this queued text.
   * Null means it was accepted on another engine; absent is a legacy queue.
   * Derive command dispatch from the current text, including after edits. */
  commandInstance?: string | null;
  /** Server-created provenance for queued personal words. Never read
   * from a message create/patch body; background text cannot name skills. */
  namedSkills?: boolean;
  /** When a queued message stopped waiting and went to the turn that
   * answers it, which is also its `at` from then on, since that is when
   * it entered the conversation. With `queuedAt` it says how long it waited. Absent on a
   * message that never waited, one still waiting, one never sent, and
   * one that went before this was recorded. */
  deliveredAt?: number;
  /** Queued, then never sent: it was still waiting when Bloks restarted
   * and was too old, or too old a format, to run unattended. Kept in the
   * transcript for the person to send again if it still matters. */
  unsent?: boolean;
  /** A notice about a turn cut off too long ago to pick up on its own:
   * the lane it belongs to, for the Continue button, and `done` once it
   * has been pressed or the conversation has moved on. */
  carryOn?: { laneId: string; done?: boolean };
  /** When this message was last edited. Absent means never. */
  editedAt?: number;
  /** Brought over from a session in that engine before Bloks
   * (server/session-import.ts): said there, at the time it keeps. */
  imported?: "claude" | "codex";
  /** The line that opens a branch (server/branch.ts): the conversation
   * it was branched from, the answer it was branched at, that
   * conversation's title then, and `gone` once it has been closed. A
   * client that does not know the field shows the notice's text, which
   * says the same thing. */
  branch?: { from: string; messageId: string; title: string; gone?: boolean };
  /** What recall found in the agent's other conversations and memory
   * files and added to the turn this message started, in the turn's own
   * words and never its standing prompt. Only on the person's own message
   * in an agent's conversation, and never shown to another agent. */
  recalled?: RecalledNote[];
  /** Server-written. The conversations and browser tabs the person's
   * words linked with @ (server/mentions.ts), and which of them were left
   * out and why. What each held is never kept here. */
  mentions?: import("./mentions.ts").MentionNote[];
  /** Server-written. What those mentions held when the words were sent,
   * framed, for the engine to hear ahead of them however long the words
   * wait for a turn. Never read from a client body, and never shown to a
   * member or another agent. */
  mentionContext?: string;
  /** Taken back. The row stays so replies pointing at it still make
   * sense and the transcript keeps its shape, but the words are gone
   * and no engine sees it again. */
  deleted?: boolean;
  /** Rewound: the conversation was taken back to before this message
   * (with `deleted`, so no engine sees it). The words stay on disk so
   * the chat can show what was rewound; the time says which rewind. */
  rewound?: number;
  /** Who reacted with what. The key is the emoji; the values are who
   * pressed it, "user" for the person and an agent id for an agent, so
   * a room can show that Kat and you both agreed without a second
   * message saying so. */
  reactions?: Record<string, string[]>;
  /** secret messages: a value the agent asked for, saved server-side
   * and handed to turns as an environment variable, never in text */
  secret?: {
    envName: string;
    label: string;
    hint?: string;
    status: "needs-value" | "saved" | "dismissed";
    resumeKey?: string;
    resumed?: boolean;
    /** The token of a Telegram bot the agent made for itself (GitHub 329):
     * saved to that agent's Telegram settings, never as an environment
     * variable, so envName is empty. `bot` is the username the agent
     * named, `username` the one the token turned out to be for. */
    telegram?: { bot: string; username?: string };
  };
  /** connector messages: an app the agent asked the user to connect */
  connector?: {
    slug: string;
    label: string;
    status: "needs-auth" | "authorizing" | "connected" | "failed" | "dismissed";
    authUrl?: string;
    /** Cards planted by one request share this; the task resumes when
     * every card wearing it is connected. */
    resumeKey?: string;
    resumed?: boolean;
    error?: string;
  };
  at: number;
}

/** One lane of work: its own transcript, its own provider session, its
 * own busy flag. The id doubles as the threadId everywhere. */
export interface TaskRecord {
  /** Which provider instance last dispatched here. A different one next
   * time means that engine missed everything since and needs the story
   * replayed. Empty when the session that served it was dropped
   * (dropSession), which every engine counts as different. Never shipped
   * to clients. */
  lastInstanceId?: string;
  /** The CLI command this lane's engine was last told to run. A resumed
   * session told something else gets a note saying so. Never shipped. */
  briefedCli?: string;
  id: ThreadId;
  title: string;
  busy?: boolean;
  /** Something landed here that nobody has read. Per lane, so opening an
   * agent can go to the conversation that pinged you rather than the one
   * you last had open; the agent's own flag is "any of these". */
  unread?: boolean;
  /** The folder this lane's session is pinned to. Engines key their
   * sessions to a directory, so a lane keeps the folder a turn runs in
   * for as long as its session lasts. When the agent's own folder changes,
   * the lane moves on its next turn, to a new session there (GitHub 328;
   * see moveTaskCwd). null means "the default", a cloud run, or the
   * workspace. */
  cwd?: string | null;
  /** A member's private conversation that works, by default, at that
   * member's own desk with the agent (server/workspace.ts personDeskDir).
   * One made before desks existed had its session in the agent's own
   * workspace, and starts a new one at the desk once, the first turn
   * after; this marks that done. */
  desk?: true;
  /** Where this lane's session lives when its agent works elsewhere:
   * the place and its folder (laneWhere in server/workplace.ts). Absent
   * is this computer. A session there is not one here, so a lane whose
   * agent has moved starts a new one, told the conversation so far. */
  where?: string;
  /** Lifetime spend in this lane, folded in as each turn settles. */
  usage?: { input: number; output: number; turns: number };
  /** What this lane looked like before the part we still send whole.
   * Written when a conversation fills up: see server/context.ts. */
  context?: {
    summary: string;
    /** How many of this lane's text messages the summary covers, counted
     * from the start, so the next transcript knows where to resume. */
    through: number;
    at: number;
    /** Where micro-compaction took over, when it has. Before this index
     * the summary covers everything; from here to `through` it covers
     * what the agent said and the person's own messages are still sent
     * whole. Absent means the whole covered part is in the summary. */
    microFrom?: number;
  };
  /** Input tokens on the last turn, kept with the lane's usage. Not how
   * full the lane is: a turn of many requests sums them all, so nothing
   * reads it for that any more. */
  lastInput?: number;
  /** How full this lane's session is, in the engine's own numbers, with
   * the engine and model that measured it (server/context.ts). The only
   * measure there is: a lane without one from the engine and model it is
   * on now has no fill. */
  reading?: Reading;
  /** One compaction waiting for its first subsequent request. Kept on
   * the lane so an idle compaction can be completed after a restart. */
  pendingCompaction?: {
    threadId: string;
    messageId: string;
    instanceId: string;
    model: string | null;
    sessionId: string | null;
  };
  /** Per-engine conversation cursors, one set per lane so parallel
   * lanes never share a session. */
  resumeCursors: Record<string, unknown>;
  /** The account each engine's session in this lane was made on, by
   * instance id, for an engine with more than one account
   * (server/engine-accounts.ts). Absent is the engine's own sign-in, which
   * is every session from before there were accounts. A session lives in
   * its account's folder, so a lane whose account changes starts a new
   * one (moveTaskAccount). Never shipped to clients. */
  sessionAccounts?: Record<string, string>;
  /** A person used a separate session. The next owner turn receives the
   * bounded conversation so it learns that exchange without resuming it. */
  telegramExchangePending?: boolean;
  /** What Bloks said in the owner's paired Telegram chat after this
   * lane's turns, waiting for the owner's next turn here
   * (server/telegram-notices.ts). Never a turn of its own, and never the
   * owner's words. */
  telegramNotices?: import("./telegram-notices.ts").TelegramNotice[];
  createdAt: number;
  /** Mail from senders the owner has not listed is answered here, and
   * nothing of the owner's runs here unasked (drainMail in
   * server/index.ts). Marked rather than known by its title, which the
   * person may change. */
  guestMail?: boolean;
  /** A person on Signal talks to the agent here, and only here: the lane
   * is theirs, by person id, and the owner's own words never land in it
   * unasked (signalPersonLane in server/index.ts). */
  signalPerson?: string;
  /** What this lane keeps working toward, turn after turn, until it is
   * done, blocked or out of turns (server/goals.ts). Goes with the lane:
   * closed or cleared, the goal is gone too. */
  goal?: Goal;
  /** Brought over from a session the person had in Claude Code or Codex
   * before Bloks (server/session-import.ts). Goes with the lane: a lane
   * cleared is not that conversation any more. */
  imported?: ImportedLane;
  /** A team agent's one shared conversation, which everyone on the
   * agent's access list reads and writes (server/access.ts). */
  team?: boolean;
  /** A workspace member's private conversation with a team agent. Theirs;
   * see server/access.ts for who else may ever read it. Absent, and not
   * the team lane, is one of the owner's own. */
  personId?: string;
  /** Branched from another of the agent's conversations (server/branch.ts):
   * which one, at which answer, when, and the request that asked, so the
   * same request again opens this branch rather than making another. */
  branch?: { from: string; messageId: string; at: number; requestId?: string };
  /** Which of each peer agent's conversations this one is in exchange
   * with, so a reply sent in a later turn, or after a restart, finds the
   * tab that asked. Set when their words arrive here and cleared when
   * that tab is gone. */
  peerLanes?: Record<string, string>;
  /** The agent that opened this conversation with `bloks tab`, so it may
   * go on writing here by naming it (GitHub 494). Absent on one the
   * person opened, and on any opened before it was kept. */
  createdBy?: string;
}

/** The owner's own lanes, which are what the lane cap and the owner's
 * lane list count. The team lane and members' private lanes are not. */
export function ownerLanes(bot: Pick<BotRecord, "tasks">): TaskRecord[] {
  return bot.tasks.filter((t) => !t.personId && !t.team);
}

/** Where an imported lane came from, and whether it carries on there. */
export interface ImportedLane {
  engine: "claude" | "codex";
  /** The engine's own id for the session. */
  sessionId: string;
  /** Its file, with the home folder written as ~. */
  from: string;
  at: number;
  /** Whether the lane's engine carries on that very session. Its first
   * turn forks it, so the person's own file is never written; from then
   * on the lane's cursor is the fork, and only a cursor that is still
   * this id is ever forked again. */
  resumes: boolean;
  /** Set once a turn has gone in this lane since the import, so only the
   * first is told where the conversation came from. */
  carried?: boolean;
}

/** How many lanes an agent keeps open. Once three, which ran out as soon
 * as each conversation was about one thing, and sooner still because
 * routines and other background work open lanes of their own. This bound
 * is only about keeping the list sane; each lane still runs one turn at a
 * time. */
export const MAX_TASKS = 20;

/** Who is in a team agent's own conversation: everyone in the workspace,
 * only the people listed, or everyone except them. The owner always is;
 * admins are too unless `admins` is false. */
export interface AgentAccess {
  mode: "everyone" | "only" | "except";
  people: string[];
  admins?: boolean;
}

export interface BotRecord {
  id: string;
  /** The ACTIVE task's id. Kept as an alias of activeTaskId so the many
   * places that mean "the conversation on screen" keep working. */
  threadId: ThreadId;
  name: string;
  title: string;
  description: string;
  notifications: boolean;
  color: BlokColor;
  shape?: BlokShape;
  /** Named capabilities; folded into the provider persona. */
  skills?: string[];
  /** Conversations of this agent's with a hold notice whose held words
   * (Message.heldSays) no turn has taken yet, so a turn looks only there. */
  heldSaysIn?: string[];
  /** Library skills this agent has attached, by id (see server/skills.ts). */
  skillIds?: string[];
  /** How senior this agent is in a room, 1 to 5. The most senior member
   * of a room carries the final call when members disagree. */
  seniority?: number;
  /** The agent that hired this one, when an agent did. One of the two
   * relationships that let one agent stop another's turn (GitHub 141). */
  hiredBy?: string;
  /** A solo agent: private to whoever made it ("owner", or a workspace
   * member's person id). Only they see it, its conversation and its
   * cards, and only they can put it in a room. Absent is a team agent. */
  solo?: { by: string };
  /** Who shares a team agent's own conversation (see AgentAccess). Absent
   * is everyone in the workspace. Rooms are decided per room: somebody
   * not in this list still meets the agent in a room they are in. */
  access?: AgentAccess;
  /** How hard the engine should think, where the engine has the dial.
   * Unset means the engine's own default. Kept as chosen on an engine
   * without that level; its turns are sent the nearest it has. */
  effort?: import("./effort.ts").Effort;
  codexSpeed?: import("./codex-speed.ts").CodexSpeed | null;
  mascotExpression?: BlokExpression | null;
  /** Set when the user uploaded their own picture for this agent. The
   * value is the upload time, so clients can cache-bust with it. Absent
   * means the pixel avatar, which is the identity everything else keys
   * off; a photo is a skin over it, never a replacement for it. */
  avatarAt?: number | null;
  unread: boolean;
  modelSelection: ModelSelection;
  /** The engine that answers when this one runs out: a usage limit, a
   * rate limit, no credit, an outage (server/failover.ts). Unset means
   * a turn that hits one of those just fails, as it always did. */
  backupSelection?: ModelSelection | null;
  /** Read once at start and never written: "credits" is how an earlier
   * version saved Claude Code running on Bloks AI, and such an agent is
   * moved onto the Bloks engine, losing this (claudeOffBloksAi in
   * server/bloks-ai.ts). Claude Code runs on the person's own plan or
   * key; nothing reads this for a turn. */
  engineAccess?: "credits" | null;
  /** Where each engine thinks this conversation got to. Opaque to us;
   * handed straight back on the next turn. */
  resumeCursors: Record<string, unknown>;
  /** Where this agent is allowed to act. Left unset it decides for
   * itself: its own box if it has one, otherwise this Mac. "sandbox" is
   * a Linux container on this machine: isolated shell and files, no
   * display. */
  computer?: "cloud" | "sandbox" | "local" | "off" | null;
  /** The folder new turns run in. Unset means the agent's own
   * workspace; a path means the user chose a project folder. */
  cwd?: string | null;
  /** Where its engine runs: unset is this computer, as it always was;
   * otherwise a Docker container or another machine over SSH
   * (server/workplace.ts). The owner's to set, never an agent's. */
  workplace?: import("./workplace.ts").Workplace | null;
  /** What Bloks last learned of that place (its home, whether it has
   * Node, sign-ins the owner chose to copy there), under its key. */
  workplaceSeen?: import("./workplace.ts").WorkplaceSeen | null;
  /** Whether this agent may reach the shared Composio connectors. The
   * key is workspace-wide; the grant is per agent. Unset means yes. */
  composio?: boolean;
  /** Whether this agent has a browser of its own, driven through the
   * debugging protocol. Unset means no: a browser is a real process,
   * so it is granted rather than assumed. */
  browser?: boolean;
  /** Ids of user-registered MCP servers this agent may use. */
  mcpServers?: string[];
  /** How this agent sounds. Unset means it has no voice yet. */
  voice?: { provider: import("./speech.ts").VoiceProvider; id: string; name?: string } | null;
  /** Read replies aloud as they settle, even outside a call. Off by
   * default: speech is billed per character. */
  speakReplies?: boolean;
  /** False keeps Claude Code's plugin and settings hooks out of this
   * agent's turns: a plugin's session-start text otherwise arrives in the
   * agent's context, where it reads like an injected instruction. */
  engineHooks?: boolean;
  /** False stops recall before this agent's turns (the workspace switch
   * is `recall.beforeTurn` in config.json). Unset is on. */
  recallBeforeTurn?: boolean;
  /** What happens to the person's words sent while this agent is mid-turn:
   * read them (auto), always go in now (interrupt), or always wait
   * (queue). Unset follows the workspace's `delivery.mode`. */
  delivery?: import("./delivery.ts").DeliveryMode;
  /** Whether this agent's turns wait for the background work they start
   * (finish) or stop it with the reply (stop). Unset follows the
   * workspace's `turns.backgroundWork` (server/background-work.ts). */
  backgroundWork?: import("./background-work.ts").BackgroundWork;
  /** Components this agent may not answer with. By exclusion rather than
   * by grant: withholding one from one agent should not touch anybody
   * else, and a list of everything permitted goes stale as the gallery
   * grows. See server/components.ts. */
  withoutComponents?: string[];
  /** Held in place in the sidebar rather than sorted by activity. */
  pinned?: boolean;
  /** Where a pinned agent stands among the pins of its section, 1 first,
   * rooms and agents counted together. Null on a pin given no place yet,
   * which stands after the placed ones, and on an agent that is not
   * pinned. Null rather than absent once it has been set, so a client
   * merging a patch cannot keep a place the agent no longer has. The
   * order itself is compareRows in src/lib/sections.ts. */
  pinOrder?: number | null;
  /** When this agent last had something to do with the person, in ms:
   * the person's own message to it, a reply in a turn the person
   * started, or anything asking something of them (server/activity.ts,
   * towardYou). Another agent's message, a routine, a watcher or a job
   * waking it, does not move it. 0 means never; absent only on a record
   * from before this was kept, until the first start seeds it from the
   * transcripts. Unpinned agents sort by it, most recent first. */
  activeWithYouAt?: number;
  hidden?: boolean;
  /** The sidebar heading this agent files under. One namespace shared
   * with rooms; absent or null means the plain Agents list. */
  section?: string | null;
  /**
   * How much this agent may do without asking. "ask" (and absent) is
   * every consequential action carding; "edits" waves file changes
   * through and asks about the rest; "auto" waves everything through.
   * Deny rules outrank every mode: a mode is a wider allow, never a
   * way past something the user forbade.
   */
  approvals?: "ask" | "edits" | "auto" | "full";
  /**
   * Retired rather than destroyed. Set instead of the record being
   * deleted, so an agent stops appearing and stops working without
   * taking its conversations, its rules, its rooms or its key with it.
   * The same shape a finished project uses.
   *
   * Kept in lockstep with `hidden`, which is the only one an older
   * client understands: an archived agent that was not also hidden would
   * still be in an older phone's list, live and unanswerable.
   */
  archivedAt?: number;
  /** The agent that archived it, when one did rather than the person,
   * and the note it left: which work it judged finished (GitHub 148). */
  archivedBy?: string;
  archiveNote?: string;
  /** Derived: true while ANY task runs. Task-level busy is the gate;
   * this stays for sidebar and composer affordances. */
  busy?: boolean;
  tasks: TaskRecord[];
  activeTaskId: ThreadId;
  createdAt: number;
}

const BOTS_FILE = join(DATA_DIR, "bots.json");

/** Writes a file so that it is either the old one or the new one, never
 * half of each: written aside, then renamed over. A crash mid-save used to
 * leave bots.json cut short, and a bots.json that does not parse loads as
 * no agents at all. Not flushed: these are rewritten on every message. */
function writeWhole(file: string, text: string) {
  writeFileAtomic(file, text, undefined, { flush: false });
}

/** A lane's saved summary as bots.json has it now, written out; null when
 * the file has none for it or cannot be read as it stands. */
function savedContextOf(threadId: string): string | null {
  try {
    const bots = JSON.parse(readFileSync(BOTS_FILE, "utf8")) as BotRecord[];
    const task = bots.flatMap((bot) => bot.tasks ?? []).find((t) => t.id === threadId);
    return task?.context ? JSON.stringify(task.context) : null;
  } catch {
    return null;
  }
}
const messagesFile = (threadId: string) => join(DATA_DIR, `messages-${threadId}.json`);

/** How long a streamed call row may wait to be written (Store.save). */
export const ROW_WAIT_MS = 250;

/** Stores with transcripts still waiting to be written (Store.save), which
 * a process on its way out writes first, however it was asked to stop. */
const unwritten = new Set<Store>();
process.on("exit", () => {
  for (const store of unwritten) store.writeWaiting();
});

export const COLORS: BlokColor[] = [
  "green",
  "blue",
  "red",
  "orange",
  "purple",
  "cyan",
  "pink",
  "yellow",
  "teal",
  "coral",
];

const SHAPES: BlokShape[] = [
  "star",
  "burst",
  "diamond",
  "bit",
  "triangle",
  "cloud",
  "drop",
  "invader",
];

/** The shape an agent is drawn with. One made before shapes existed has
 * none saved, and every client hashes its id to the same one
 * (shapeForBot in src/lib/mascot.ts); a phone's Live Activity started
 * from here has to name that one too, or it draws a shape the agent
 * never had (GitHub 362). */
export function shapeOf(bot: { id: string; name: string; shape?: string }): BlokShape {
  if (bot.shape && (SHAPES as string[]).includes(bot.shape)) return bot.shape as BlokShape;
  const key = bot.id ?? bot.name;
  let hash = 0;
  for (let i = 0; i < key.length; i++) hash = (hash * 31 + key.charCodeAt(i)) | 0;
  return SHAPES[Math.abs(hash) % SHAPES.length];
}

/** Seed content for a new agent. The client sends role-specific copy from
 * its template library; these are the fallbacks for a blank agent. */
export interface NewBotProfile {
  name?: string;
  title?: string;
  description?: string;
  color?: BlokColor;
  shape?: BlokShape;
  skills?: string[];
  skillIds?: string[];
  seniority?: number;
  greeting?: string;
  setup?: { title: string; subtitle: string; options: string[] };
}

const DEFAULT_GREETING = "I'm ready. Tell me what you need and I'll get to work.";

export class Store {
  bots: BotRecord[] = [];
  private messages = new Map<string, Message[]>();
  /** A lane's Telegram preparation sources, built once when first needed. */
  private preparationSources = new Map<string, Set<string>>();
  private defaultSelection: () => ModelSelection;
  /** Told about every message as it is written. Messages arrive through
   * forty-odd doors, and something that cares about all of them (who the
   * person has been with, in server/index.ts) watches this one instead. */
  onAppend?: (threadId: string, message: Message) => void;
  /** Told when messages already written change or move (`changed`, as
   * they are now), or a whole transcript goes (null), so anything built
   * from the transcripts (the recall index in server/index.ts) can check
   * what it holds rather than be rebuilt on every write, and a sender's
   * record of words that waited can follow what became of them. */
  onRewrite?: (threadId: string, changed: readonly Message[] | null) => void;
  /** Told whenever a lane is marked busy or free. A turn ends through a
   * dozen doors (an answer, Stop, an error, a turn never sent), and the
   * one thing they all do is this. */
  onBusy?: (threadId: string, busy: boolean) => void;

  constructor(defaultSelection: () => ModelSelection) {
    this.defaultSelection = defaultSelection;
    mkdirSync(DATA_DIR, { recursive: true });
    this.bots = readSaved<BotRecord[]>(BOTS_FILE, [], Array.isArray);
    // busy never survives a restart, no turn does either
    for (const b of this.bots) {
      b.busy = false;
      // bots saved before lanes existed adopt their single thread as the
      // first task, cursors and all
      if (!Array.isArray(b.tasks) || b.tasks.length === 0) {
        b.tasks = [
          {
            id: b.threadId,
            title: "General",
            resumeCursors: b.resumeCursors ?? {},
            createdAt: b.createdAt,
          },
        ];
        b.activeTaskId = b.threadId;
      }
      for (const t of b.tasks) {
        t.busy = false;
        // a goal is read back as one or not at all: what drives turns
        // unattended is not something to guess the shape of
        if (t.goal !== undefined) {
          const goal = readGoal(t.goal);
          if (goal) t.goal = goal;
          else delete t.goal;
        }
      }
      if (!b.activeTaskId || !b.tasks.some((t) => t.id === b.activeTaskId)) {
        b.activeTaskId = b.tasks[0].id;
        b.threadId = b.tasks[0].id;
      }
    }
  }

  private saveBots() {
    writeWhole(BOTS_FILE, JSON.stringify(this.bots, null, 2));
  }

  messagesFor(threadId: string): Message[] {
    let list = this.messages.get(threadId);
    if (!list) {
      list = readSaved<Message[]>(messagesFile(threadId), [], Array.isArray);
      this.messages.set(threadId, list!);
    }
    return list!;
  }

  private preparationSourceKey(message: Message): string | undefined {
    const source = message.preparation?.source;
    if (!source) return undefined;
    const requester = message.telegramPerson?.requester ?? message.telegramGroup?.requester ??
      (message.telegramDelegate ? `delegate:${message.telegramDelegate.requester}` : "owner");
    return JSON.stringify([requester, source.generation, source.chatId, source.senderId, source.messageId, source.topicId ?? null]);
  }

  hasPreparationSource(threadId: string, source: NonNullable<NonNullable<Message["preparation"]>["source"]>, requester: string): boolean {
    let keys = this.preparationSources.get(threadId);
    if (!keys) {
      keys = new Set(this.messagesFor(threadId).flatMap((message) => {
        const key = this.preparationSourceKey(message);
        return key ? [key] : [];
      }));
      this.preparationSources.set(threadId, keys);
    }
    return keys.has(JSON.stringify([requester, source.generation, source.chatId, source.senderId, source.messageId, source.topicId ?? null]));
  }

  /** Transcripts changed by a row that could wait (save, `soon`). */
  private waiting = new Set<string>();
  private waitingWrite: ReturnType<typeof setTimeout> | null = null;

  /**
   * Writes a transcript whole, which costs the whole conversation in
   * JSON.stringify every time. Two of those for every tool call (the row,
   * then its result) were most of the server's time with a few agents at
   * work, and grew with the length of the conversation.
   *
   * `soon` is for those rows: they wait up to ROW_WAIT_MS and go with
   * whatever else changed meanwhile, in that transcript and every other,
   * as one write each. The most a crash can lose is that quarter second
   * of call rows, and the turn's end writes what waits (setTaskBusy).
   *
   * Everything else is written before this returns, as it always was:
   * some callers count on the write having happened or having failed (a
   * take-back reports a failed one, a Telegram reply is marked sending
   * before it goes).
   */
  private save(threadId: string, list: Message[], soon = false, durable = false) {
    if (soon && !durable) {
      this.waiting.add(threadId);
      unwritten.add(this);
      if (!this.waitingWrite) {
        this.waitingWrite = setTimeout(() => this.writeWaiting(), ROW_WAIT_MS);
        this.waitingWrite.unref?.();
      }
      return;
    }
    const text = JSON.stringify(list, null, 2);
    if (durable) writeFileAtomic(messagesFile(threadId), text);
    else writeWhole(messagesFile(threadId), text);
    // written whole, so whatever was waiting in it is written too
    this.waiting.delete(threadId);
  }

  /** Writes every transcript with a row still waiting. One that cannot
   * be written stays waiting, for its next change to try again. */
  writeWaiting() {
    if (this.waitingWrite) clearTimeout(this.waitingWrite);
    this.waitingWrite = null;
    for (const threadId of [...this.waiting]) {
      const list = this.messages.get(threadId);
      try {
        if (list) writeWhole(messagesFile(threadId), JSON.stringify(list, null, 2));
        this.waiting.delete(threadId);
      } catch (error) {
        console.error("[bloks] a conversation could not be saved:", error instanceof Error ? error.message : String(error));
      }
    }
    if (!this.waiting.size) unwritten.delete(this);
  }

  appendMessage(
    threadId: string,
    message: Omit<Message, "id" | "at"> & { at?: number },
    { soon = false, durable = false }: { soon?: boolean; durable?: boolean } = {},
  ): Message {
    const full: Message = { id: newId(), at: Date.now(), ...message };
    const list = this.messagesFor(threadId);
    list.push(full);
    try { this.save(threadId, list, soon, durable); }
    catch (error) { list.pop(); throw error; }
    const key = this.preparationSourceKey(full);
    if (key) this.preparationSources.get(threadId)?.add(key);
    this.onAppend?.(threadId, full);
    return full;
  }

  /**
   * Add or remove one reaction, and say which happened.
   *
   * Toggling is the whole interaction: pressing the same emoji twice
   * takes yours back off, and the last person to leave takes the chip
   * with them rather than leaving an empty zero behind.
   */
  toggleReaction(
    threadId: string,
    messageId: string,
    emoji: string,
    who: string,
  ): { message: Message; added: boolean } | null {
    const message = this.messagesFor(threadId).find((m) => m.id === messageId);
    if (!message) return null;

    const reactions = { ...(message.reactions ?? {}) };
    const current = reactions[emoji] ?? [];
    const had = current.includes(who);
    const next = had ? current.filter((id) => id !== who) : [...current, who];

    if (next.length === 0) delete reactions[emoji];
    else reactions[emoji] = next;

    // an empty map is absence, not an empty object on every message
    const patched = this.patchMessage(threadId, messageId, {
      reactions: Object.keys(reactions).length ? reactions : undefined,
    });
    return patched ? { message: patched, added: !had } : null;
  }

  patchMessage(threadId: string, messageId: string, patch: Partial<Message>, { soon = false, durable = false }: { soon?: boolean; durable?: boolean } = {}): Message | null {
    const list = this.messagesFor(threadId);
    const idx = list.findIndex((m) => m.id === messageId);
    if (idx === -1) return null;
    // A patch that never mentions the card keeps it: most patches are a
    // reaction or a tool result and have no business erasing the ask.
    // But a patch that says `card: undefined` means it, which is how a
    // message taken back stops being answerable. `??` could not tell the
    // two apart, so it kept the card on every deletion.
    const before = list[idx];
    const card = "card" in patch ? patch.card : before.card;
    list[idx] = { ...before, ...patch, card };
    try { this.save(threadId, list, soon, durable); }
    catch (error) { if (durable) list[idx] = before; throw error; }
    this.onRewrite?.(threadId, [list[idx]]);
    return list[idx];
  }

  /**
   * Takes messages out of where they are and puts them at the end of the
   * transcript, in the order given, each changed by `patch` on the way.
   * A queued message waits outside the conversation and enters it when
   * it goes, after everything said while it waited, so the order on disk
   * is the order the agent heard things in (GitHub 170). Ids stay as
   * they are, so a reply, an edit or a deletion still finds the message.
   */
  moveToEnd(threadId: string, messageIds: readonly string[], patch: (m: Message) => Partial<Message>, { durable = false }: { durable?: boolean } = {}): Message[] {
    const list = this.messagesFor(threadId);
    const before = durable ? [...list] : [];
    const moved: Message[] = [];
    for (const id of messageIds) {
      const idx = list.findIndex((m) => m.id === id);
      if (idx === -1) continue;
      const [message] = list.splice(idx, 1);
      moved.push({ ...message, ...patch(message) });
    }
    if (!moved.length) return [];
    list.push(...moved);
    try { this.save(threadId, list, false, durable); }
    catch (error) { if (durable) list.splice(0, list.length, ...before); throw error; }
    this.onRewrite?.(threadId, moved);
    return moved;
  }

  /** Several request markers change together, without moving their
   * transcript positions. A crash cannot leave half a burst claimed. */
  patchMessages(threadId: string, messageIds: readonly string[], patch: (m: Message) => Partial<Message>, { durable = false }: { durable?: boolean } = {}): Message[] {
    const ids = new Set(messageIds);
    const changed: Message[] = [];
    const list = this.messagesFor(threadId);
    const before = durable ? [...list] : [];
    for (let i = 0; i < list.length; i++) if (ids.has(list[i].id)) {
      list[i] = { ...list[i], ...patch(list[i]) };
      changed.push(list[i]);
    }
    if (changed.length) {
      try { this.save(threadId, list, false, durable); }
      catch (error) { if (durable) list.splice(0, list.length, ...before); throw error; }
      this.onRewrite?.(threadId, changed);
    }
    return changed;
  }

  bot(id: string) {
    return this.bots.find((b) => b.id === id) ?? null;
  }

  /** Any lane's thread resolves to its bot, not just the active one. */
  botByThread(threadId: string) {
    return this.bots.find((b) => b.tasks.some((t) => t.id === threadId)) ?? null;
  }

  /** Creates an agent, seeded with its role's own greeting and, when the
   * caller brings one, its setup question. No question is invented for a
   * caller that sent none: answering one only posts its text, so a stock
   * "how should we work together" asks about approvals without setting
   * them, on every agent another agent hires. */
  createBot(profile: NewBotProfile = {}): BotRecord {
    const bot: BotRecord = {
      id: newId(),
      threadId: newId(),
      name: profile.name?.trim() || "Assistant",
      title: profile.title ?? "",
      description: profile.description ?? "",
      notifications: true,
      color: profile.color ?? COLORS[this.bots.length % COLORS.length],
      // colors cycle by 10 and shapes by 8, so pairings vary for 40 agents
      shape: profile.shape ?? SHAPES[this.bots.length % SHAPES.length],
      ...(profile.skills?.length ? { skills: profile.skills } : {}),
      ...(profile.skillIds?.length ? { skillIds: profile.skillIds } : {}),
      ...(profile.seniority ? { seniority: profile.seniority } : {}),
      unread: false,
      modelSelection: this.defaultSelection(),
      resumeCursors: {},
      createdAt: Date.now(),
      // nothing with the person yet; a route the person made it through
      // says otherwise
      activeWithYouAt: 0,
      tasks: [],
      activeTaskId: "",
    };
    bot.tasks = [{ id: bot.threadId, title: "General", resumeCursors: {}, createdAt: bot.createdAt }];
    bot.activeTaskId = bot.threadId;
    this.bots.unshift(bot);
    this.saveBots();
    this.appendMessage(bot.threadId, {
      role: "bot",
      kind: "text",
      text: profile.greeting?.trim() || DEFAULT_GREETING,
    });
    if (profile.setup) {
      this.appendMessage(bot.threadId, { role: "bot", kind: "options", card: profile.setup });
    }
    return bot;
  }

  /**
   * Retire an agent. The record stays, so everything about it stays.
   *
   * `hidden` moves with it rather than being a second switch somebody
   * has to remember: one of them set without the other is either an
   * agent in the list that cannot answer, or one out of the list that
   * can. Written here so no call site can get the pair wrong.
   */
  archiveBot(id: string, now: number, by?: { botId: string; note?: string }): BotRecord | null {
    const bot = this.bot(id);
    if (!bot || bot.archivedAt) return null;
    const before = { hidden: bot.hidden, archivedBy: bot.archivedBy, archiveNote: bot.archiveNote };
    bot.archivedAt = now;
    bot.hidden = true;
    if (by) {
      bot.archivedBy = by.botId;
      if (by.note) bot.archiveNote = by.note;
      else delete bot.archiveNote;
    }
    try {
      this.saveBots();
    } catch (e) {
      // not saved is not archived: the agent stays as it was, in service
      delete bot.archivedAt;
      bot.hidden = before.hidden;
      bot.archivedBy = before.archivedBy;
      bot.archiveNote = before.archiveNote;
      if (bot.hidden === undefined) delete bot.hidden;
      if (bot.archivedBy === undefined) delete bot.archivedBy;
      if (bot.archiveNote === undefined) delete bot.archiveNote;
      throw e;
    }
    return bot;
  }

  /**
   * And back again, into the list and into service.
   *
   * Keyed on either flag, not on archivedAt alone. A workspace written by
   * an older build has agents with `hidden` and no `archivedAt`, and the
   * drawer lists them by `hidden`: keying on the new field only would
   * have left every one of those with a Restore button that answered 404
   * and a delete button that worked.
   */
  restoreBot(id: string): BotRecord | null {
    const bot = this.bot(id);
    if (!bot || (!bot.archivedAt && !bot.hidden)) return null;
    delete bot.archivedAt;
    delete bot.hidden;
    delete bot.archivedBy;
    delete bot.archiveNote;
    this.saveBots();
    return bot;
  }

  deleteBot(id: string): boolean {
    const bot = this.bot(id);
    if (!bot) return false;
    this.bots = this.bots.filter((b) => b.id !== id);
    for (const task of bot.tasks) this.dropTranscript(task.id);
    this.saveBots();
    return true;
  }

  patchBot(id: string, patch: Partial<BotRecord>): BotRecord | null {
    const bot = this.bot(id);
    if (!bot) return null;
    if (patch.modelSelection) this.cancelPendingForSelection(bot, patch.modelSelection);
    Object.assign(bot, patch);
    this.saveBots();
    return bot;
  }

  /** Several agents at once, written once: moving one pin renumbers its
   * neighbours, and a file written per neighbour is a file half written
   * if anything stops partway. Returns the agents that exist. */
  patchBots(changes: ReadonlyArray<{ id: string; patch: Partial<BotRecord> }>): BotRecord[] {
    const changed: BotRecord[] = [];
    for (const { id, patch } of changes) {
      const bot = this.bot(id);
      if (!bot) continue;
      if (patch.modelSelection) this.cancelPendingForSelection(bot, patch.modelSelection);
      Object.assign(bot, patch);
      changed.push(bot);
    }
    if (changed.length) this.saveBots();
    return changed;
  }

  private cancelPendingForSelection(bot: BotRecord, selection: ModelSelection) {
    if (bot.modelSelection.instanceId === selection.instanceId && (bot.modelSelection.model ?? null) === (selection.model ?? null)) return;
    for (const task of bot.tasks) delete task.pendingCompaction;
  }

  /** Cursors are per-lane: the thread that produced the session owns it. */
  setResumeCursor(threadId: string, instanceId: string, cursor: unknown, options: { invalidateReading?: boolean } = {}): boolean {
    const found = this.taskByThread(threadId);
    if (!found) return false;
    // Only an engine that binds its session before publishing readings
    // can invalidate at this boundary. Other engines may report on open.
    const invalidated = options.invalidateReading === true && typeof cursor === "string"
      && cursor !== found.task.resumeCursors[instanceId] && found.task.reading?.instanceId === instanceId;
    if (invalidated) delete found.task.reading;
    found.task.resumeCursors[instanceId] = cursor;
    this.saveBots();
    return invalidated;
  }

  setTelegramExchangePending(threadId: string, pending: boolean) {
    const found = this.taskByThread(threadId);
    if (!found || Boolean(found.task.telegramExchangePending) === pending) return;
    if (pending) found.task.telegramExchangePending = true;
    else delete found.task.telegramExchangePending;
    this.saveBots();
  }

  addTelegramNotice(threadId: string, notice: import("./telegram-notices.ts").TelegramNotice) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    found.task.telegramNotices = withNotice(found.task.telegramNotices, notice);
    this.saveBots();
  }

  /** Lets go of these notices, and only these: one said meanwhile stays. */
  dropTelegramNotices(threadId: string, ids: readonly string[]) {
    const found = this.taskByThread(threadId);
    if (!found?.task.telegramNotices?.length || !ids.length) return;
    const gone = new Set(ids);
    const left = found.task.telegramNotices.filter((notice) => !gone.has(notice.id));
    if (left.length === found.task.telegramNotices.length) return;
    if (left.length) found.task.telegramNotices = left;
    else delete found.task.telegramNotices;
    this.saveBots();
  }

  taskByThread(threadId: string): { bot: BotRecord; task: TaskRecord } | null {
    for (const bot of this.bots) {
      const task = bot.tasks.find((t) => t.id === threadId);
      if (task) return { bot, task };
    }
    return null;
  }

  /** Remember, on this lane, which of a peer agent's conversations it is
   * in exchange with, so a reply finds that tab after the turn that asked
   * has ended. Null forgets a peer whose tab has gone. */
  setPeerLane(laneId: string, peerId: string, peerLaneId: string | null): void {
    const found = this.taskByThread(laneId);
    if (!found) return;
    const map = found.task.peerLanes ?? {};
    if (peerLaneId ? map[peerId] === peerLaneId : !(peerId in map)) return;
    if (peerLaneId) map[peerId] = peerLaneId;
    else delete map[peerId];
    found.task.peerLanes = map;
    this.saveBots();
  }

  /** `extra` lets a lane past the cap: rehearsals run in lanes of their
   * own and should not have to wait for one of yours to close. */
  createTask(botId: string, title: string, extra = 0): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot || ownerLanes(bot).length >= MAX_TASKS + extra) return null;
    const task: TaskRecord = { id: newId(), title, resumeCursors: {}, createdAt: Date.now() };
    bot.tasks.push(task);
    this.setActiveTask(botId, task.id);
    return task;
  }

  /**
   * A lane holding a conversation brought over from another tool, with
   * its messages written in one go: a long session is thousands of them,
   * and appending one at a time would write the transcript once for
   * each. Null when the agent has no room for another lane. The agent's
   * active lane stays where it was unless `activate` says otherwise.
   */
  importLane(
    botId: string,
    input: {
      title: string;
      cwd?: string | null;
      imported: ImportedLane;
      cursor?: { instanceId: string; sessionId: string };
      messages: Array<Omit<Message, "id">>;
      activate?: boolean;
    },
  ): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot || ownerLanes(bot).length >= MAX_TASKS) return null;
    const task: TaskRecord = {
      id: newId(),
      title: input.title,
      resumeCursors: input.cursor ? { [input.cursor.instanceId]: input.cursor.sessionId } : {},
      // Carrying on the engine's session: this engine has heard all of
      // it. Otherwise no engine has, and the next turn is a new session
      // told the conversation, as a dropped session's is.
      lastInstanceId: input.cursor?.instanceId ?? "",
      ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
      createdAt: Date.now(),
      imported: input.imported,
    };
    const list: Message[] = input.messages.map(({ serviceWake, ...message }) => ({
      ...message,
      // An import is historical text, never a local-service admission or
      // authority to recover one. A copied waiting row must not become
      // an ordinary personal queue item after its provenance is removed.
      ...(serviceWake || message.via === "service" ? { queued: undefined, queuedAt: undefined, waitsFor: undefined, waitsUntil: undefined } : {}),
      ...(message.via === "service" ? { via: undefined } : {}),
      id: newId(),
    }));
    this.messages.set(task.id, list);
    this.preparationSources.delete(task.id);
    this.save(task.id, list);
    bot.tasks.push(task);
    if (input.activate) {
      bot.activeTaskId = task.id;
      bot.threadId = task.id;
    }
    // Not told to onAppend, message by message: these were said before
    // Bloks, so none of them moves the agent up the sidebar, and a lane
    // nobody has searched yet has no index to grow.
    this.saveBots();
    return task;
  }

  /**
   * A lane holding a branch of another (server/branch.ts), with its
   * messages written in one go and opened, as a new conversation is.
   * Its sessions start empty: the next turn is a new session told the
   * copied conversation. Null when the agent has no room for another lane.
   */
  branchLane(
    botId: string,
    input: { title: string; branch: NonNullable<TaskRecord["branch"]>; messages: Message[]; context?: TaskRecord["context"] },
  ): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot || ownerLanes(bot).length >= MAX_TASKS) return null;
    const task: TaskRecord = {
      id: newId(),
      title: input.title,
      resumeCursors: {},
      createdAt: Date.now(),
      branch: input.branch,
      ...(input.context ? { context: input.context } : {}),
    };
    this.messages.set(task.id, input.messages);
    this.preparationSources.delete(task.id);
    this.save(task.id, input.messages);
    bot.tasks.push(task);
    bot.activeTaskId = task.id;
    bot.threadId = task.id;
    // Not told to onAppend, message by message, as an import is not:
    // these were said already, in the conversation they came from.
    this.saveBots();
    return task;
  }

  /** The first turn since an import has gone (ImportedLane.carried). */
  markImportCarried(threadId: string) {
    const found = this.taskByThread(threadId);
    if (!found?.task.imported || found.task.imported.carried) return;
    found.task.imported = { ...found.task.imported, carried: true };
    this.saveBots();
  }

  /** Mark the lane a person on Signal is answered in (TaskRecord.signalPerson). */
  markSignalPerson(threadId: string, personId: string) {
    const found = this.taskByThread(threadId);
    if (!found || found.task.signalPerson === personId) return;
    found.task.signalPerson = personId;
    this.saveBots();
  }

  /** Mark the agent that opened a lane with `bloks tab` (TaskRecord.createdBy). */
  markCreatedBy(threadId: string, botId: string) {
    const found = this.taskByThread(threadId);
    if (!found || found.task.createdBy === botId) return;
    found.task.createdBy = botId;
    this.saveBots();
  }

  /** Mark the lane strangers' mail is answered in (TaskRecord.guestMail). */
  markGuestMail(threadId: string) {
    const found = this.taskByThread(threadId);
    if (!found || found.task.guestMail) return;
    found.task.guestMail = true;
    this.saveBots();
  }

  setActiveTask(botId: string, taskId: string): boolean {
    const bot = this.bot(botId);
    const task = bot?.tasks.find((t) => t.id === taskId);
    if (!bot || !task) return false;
    bot.activeTaskId = task.id;
    bot.threadId = task.id;
    this.saveBots();
    return true;
  }

  /** A team agent's shared conversation, made the first time anyone
   * opens it. Never the agent's active lane: the owner's screen does not
   * move because the team started talking. */
  teamLane(botId: string): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot) return null;
    const found = bot.tasks.find((t) => t.team);
    if (found) return found;
    const task: TaskRecord = { id: newId(), title: "Team", resumeCursors: {}, createdAt: Date.now(), team: true };
    bot.tasks.push(task);
    this.saveBots();
    return task;
  }

  /** A member's private conversation with a team agent, made the first
   * time it is opened or written to. One per member per agent. */
  memberLane(botId: string, personId: string): TaskRecord | null {
    const bot = this.bot(botId);
    if (!bot) return null;
    const found = bot.tasks.find((t) => t.personId === personId);
    if (found) return found;
    const task: TaskRecord = { id: newId(), title: "Private", resumeCursors: {}, createdAt: Date.now(), personId, desk: true };
    bot.tasks.push(task);
    this.saveBots();
    return task;
  }

  /** Who may decide anything about a turn in this lane: a member's id for
   * their private lane, "team" for a team lane, null for the owner's. */
  laneKind(threadId: string): { personId: string } | { team: true } | null {
    const task = this.taskByThread(threadId)?.task;
    if (task?.personId) return { personId: task.personId };
    if (task?.team) return { team: true };
    return null;
  }

  /** A member's private conversations, gone with them when they leave
   * the workspace. Busy ones are kept until their turn ends; returned. */
  dropMemberLanes(personId: string): string[] {
    const kept: string[] = [];
    let changed = false;
    for (const bot of this.bots) {
      for (const task of bot.tasks.filter((t) => t.personId === personId)) {
        if (task.busy) {
          kept.push(task.id);
          continue;
        }
        bot.tasks = bot.tasks.filter((t) => t.id !== task.id);
        this.dropTranscript(task.id);
        changed = true;
      }
    }
    if (changed) this.saveBots();
    return kept;
  }

  /** Closing a lane deletes it and its transcript. General, the first
   * lane, is never closed; it is cleared instead. Nor is the team lane:
   * it is everyone's on the agent's list, not the owner's alone, and once
   * closed the next person to open Team would start a new one with none
   * of what was said in it (GitHub 567). */
  deleteTask(botId: string, taskId: string): "ok" | "busy" | "missing" | "general" | "team" {
    const bot = this.bot(botId);
    const task = bot?.tasks.find((t) => t.id === taskId);
    if (!bot || !task) return "missing";
    if (task.team) return "team";
    if (task.busy) return "busy";
    if (task === bot.tasks[0]) return "general";

    bot.tasks = bot.tasks.filter((t) => t.id !== taskId);
    this.dropTranscript(task.id);
    // a closed lane's unread goes with it
    bot.unread = bot.tasks.some((t) => t.unread);
    if (bot.activeTaskId === task.id) {
      this.setActiveTask(botId, bot.tasks[0].id);
    } else {
      this.saveBots();
    }
    return "ok";
  }

  /** Clearing a lane empties it in place: the same id and title, with a
   * fresh transcript and session. */
  clearTask(botId: string, taskId: string): "ok" | "busy" | "missing" {
    const bot = this.bot(botId);
    const index = bot?.tasks.findIndex(({ id }) => id === taskId) ?? -1;
    if (!bot || index < 0) return "missing";

    const task = bot.tasks[index];
    if (task.busy) return "busy";

    // A cleared team lane is still the team's: without its mark the owner
    // would keep an empty lane called Team, and the next person to open
    // Team would be given a new one beside it.
    bot.tasks[index] = { id: task.id, title: task.title, resumeCursors: {}, createdAt: Date.now(), ...(task.team ? { team: true } : {}) };
    this.dropTranscript(task.id);
    bot.unread = bot.tasks.some(({ unread }) => unread);
    this.saveBots();
    return "ok";
  }

  private dropTranscript(taskId: string) {
    this.messages.delete(taskId);
    this.preparationSources.delete(taskId);
    this.waiting.delete(taskId);
    try {
      unlinkSync(messagesFile(taskId));
    } catch {}
    this.onRewrite?.(taskId, null);
  }

  /** Read or unread, one lane at a time, with the agent's flag following
   * as "any lane unread" so every older reader of it stays right. */
  markLane(botId: string, taskId: string, unread: boolean) {
    const bot = this.bot(botId);
    const task = bot?.tasks.find((t) => t.id === taskId);
    if (!bot || !task) return;
    // a member's private conversation never lights the agent up on the
    // owner's screen: it is not the owner's to read
    if (task.personId && unread) return;
    task.unread = unread || undefined;
    bot.unread = bot.tasks.some((t) => t.unread);
    this.saveBots();
  }

  patchTaskTitle(botId: string, taskId: string, title: string) {
    const bot = this.bot(botId);
    const task = bot?.tasks.find((t) => t.id === taskId);
    if (!task || !title.trim()) return;
    task.title = title.trim();
    this.saveBots();
  }

  /** A lane's folder is decided on its first turn, and kept until the
   * folder its agent works in changes (moveTaskCwd) or it starts over. */
  pinTaskCwd(threadId: string, cwd: string | null): string | null {
    const found = this.taskByThread(threadId);
    if (!found) return cwd;
    if (found.task.cwd === undefined) {
      found.task.cwd = cwd;
      this.saveBots();
    }
    return found.task.cwd;
  }

  /** A settled turn's tokens fold into its lane's lifetime tally. */
  addTaskUsage(threadId: string, input: number, output: number, fill?: number) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    const safe = (n: number) => Math.max(0, Math.trunc(Number.isFinite(n) ? n : 0));
    const usage = found.task.usage ?? { input: 0, output: 0, turns: 0 };
    usage.input += safe(input);
    usage.output += safe(output);
    usage.turns += 1;
    found.task.usage = usage;
    // The last turn's input is how full this lane was, which is what the
    // ring shows. A running total is a different question. A turn that
    // compacted the session says how full it is now instead (`fill`).
    found.task.lastInput = safe(fill ?? input);
    this.saveBots();
  }

  /** Tool calls in a thread that never reported back, marked stopped:
   * the turn they belonged to is over, so no answer is coming and a
   * spinner would say an agent is working when it is not. `from` limits
   * it to one member's calls in a room. Returns what changed. */
  settleOpenTools(threadId: string, from?: string): Message[] {
    // All in one write. One patch each rewrote the whole transcript once
    // per call, and a turn stopped with dozens of calls open held the
    // server for as many full rewrites.
    const open = this.messagesFor(threadId).filter(
      (m) => m.kind === "activity" && m.tool && m.tool.ok === undefined && !m.tool.stopped && (from === undefined || m.from === from),
    );
    return this.patchMessages(threadId, open.map((m) => m.id), (m) => ({ tool: { ...m.tool!, stopped: true } }));
  }

  /** Questions and approvals in a thread that a stopped engine was
   * waiting on, settled as cut off. The engine process that held each
   * request is gone, and a new one may number its own requests the same
   * way, so an answer to an old card must never reach it as permission.
   * A workflow's card waits on disk rather than on an engine, and stays.
   * A prompt to set up hearing was held in memory, and went the same way. */
  settleOpenAsks(threadId: string): Message[] {
    // in one write, as settleOpenTools
    const hearing = (m: Message) => m.card?.hearingOffer?.state === "pending" || m.card?.hearingOffer?.state === "applying";
    const open = this.messagesFor(threadId).filter(
      (m) => m.kind === "options" && !m.card?.answered && !m.card?.dismissed && ((m.card?.requestId && !m.card.runId) || hearing(m)),
    );
    return this.patchMessages(threadId, open.map((m) => m.id), (m) => ({
      card: hearing(m)
        ? { ...m.card!, answered: "Closed", hearingOffer: { ...m.card!.hearingOffer!, state: "expired" as const, outcome: LOST_OFFER } }
        : { ...m.card!, answered: "Cut off when Bloks stopped", cutOff: true },
    }));
  }

  /** A lane starts a new engine session on its next turn, replaying
   * only what is still in its transcript. Every engine's cursor goes,
   * because each of them remembers the part being taken back. */
  forgetLaneSessions(threadId: string) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    found.task.resumeCursors = {};
    delete found.task.lastInstanceId;
    // a reading measured a session that is not coming back
    delete found.task.reading;
    delete found.task.pendingCompaction;
    this.saveBots();
  }

  /**
   * A lane moved to the folder its agent works in now (GitHub 328). An
   * engine's session belongs to the folder it began in (Claude Code keeps
   * its sessions by folder), so none is resumed: the next turn starts a
   * new session there and, marked as served by no engine in particular,
   * is told the conversation so far, as after an engine switch.
   */
  moveTaskCwd(threadId: string, cwd: string | null) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    found.task.cwd = cwd;
    found.task.resumeCursors = {};
    found.task.lastInstanceId = "";
    // a reading measured a session that is not coming back
    delete found.task.reading;
    delete found.task.pendingCompaction;
    this.saveBots();
  }

  /** A member's private conversation now works at their own desk. */
  markDesk(threadId: string) {
    const found = this.taskByThread(threadId);
    if (!found || found.task.desk) return;
    found.task.desk = true;
    this.saveBots();
  }

  /** The lane's agent works somewhere else now (or here again): the
   * session it had lives where it was, so it starts a new one where the
   * agent is, as moveTaskCwd does for a folder. */
  moveTaskPlace(threadId: string, where: string | undefined) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    if (where) found.task.where = where;
    else delete found.task.where;
    found.task.resumeCursors = {};
    found.task.lastInstanceId = "";
    delete found.task.reading;
    delete found.task.pendingCompaction;
    this.saveBots();
  }

  /**
   * The account this lane's turns on an engine run on now
   * (server/engine-accounts.ts). The engine keeps a session in the
   * folder of the account that made it, so a session from another
   * account cannot be resumed: its cursor goes, and, marked as served by
   * no engine in particular, the next turn is told the conversation so
   * far, as after a move to another folder. Only that engine's session
   * goes; another engine's, in its own folder, is untouched. True when a
   * session was left behind, which the chat then says.
   */
  moveTaskAccount(threadId: string, instanceId: string, accountId: string, main: string): boolean {
    const found = this.taskByThread(threadId);
    if (!found) return false;
    const task = found.task;
    const was = task.sessionAccounts?.[instanceId] ?? main;
    if (was === accountId) return false;
    const accounts = { ...task.sessionAccounts };
    if (accountId === main) delete accounts[instanceId];
    else accounts[instanceId] = accountId;
    if (Object.keys(accounts).length) task.sessionAccounts = accounts;
    else delete task.sessionAccounts;
    const left = typeof task.resumeCursors[instanceId] === "string";
    if (left) {
      delete task.resumeCursors[instanceId];
      task.lastInstanceId = "";
      if (task.reading?.instanceId === instanceId) delete task.reading;
      if (task.pendingCompaction?.instanceId === instanceId) delete task.pendingCompaction;
    }
    this.saveBots();
    return left;
  }

  /** A new engine session on the lane's next turn, without the old one's
   * context: every cursor goes, but the engine that served it is kept, so
   * the next turn is not treated as an engine that missed the conversation
   * and handed the whole transcript instead (GitHub 139). The transcript
   * itself stays. With `refolder`, its folder goes too, so the new session
   * starts in the one its agent works in now (GitHub 328); a lane with a
   * folder of its own (a rehearsal's copy, a conversation brought over)
   * is started fresh where it is. */
  startFreshSession(threadId: string, refolder = false) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    if (refolder) delete found.task.cwd;
    found.task.resumeCursors = {};
    delete found.task.reading;
    delete found.task.pendingCompaction;
    this.saveBots();
  }

  /** One engine's session in a lane that must never be resumed: a safety
   * refusal, which the session goes on refusing (GitHub 284). Its cursor
   * goes, and the lane is marked as served by no engine in particular
   * (an empty lastInstanceId), so whichever engine takes the next turn
   * is told the conversation so far rather than starting blank or
   * resuming a session that missed the last turns. */
  dropSession(threadId: string, instanceId: string) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    delete found.task.resumeCursors[instanceId];
    found.task.lastInstanceId = "";
    if (found.task.reading?.instanceId === instanceId) delete found.task.reading;
    if (found.task.pendingCompaction?.instanceId === instanceId) delete found.task.pendingCompaction;
    this.saveBots();
  }

  /**
   * Fold an engine's word on how full a lane is into what the lane knows.
   * A part it did not say keeps its last value, but only from the same
   * engine and model: a window measured by another is not this one's.
   */
  noteReading(
    threadId: string,
    by: { instanceId: string; model: string | null },
    said: { used: number | null; window: number | null },
    at = Date.now(),
  ) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    const was = found.task.reading;
    const same = was && was.instanceId === by.instanceId && (was.model ?? null) === by.model ? was : null;
    const used = said.used ?? same?.used ?? 0;
    const window = said.window ?? same?.window ?? null;
    const next = { used: Math.max(0, Math.round(used)), window, instanceId: by.instanceId, model: by.model, at };
    found.task.reading = next;
    // a tool loop restates the same numbers often; the file is written
    // when they change, not each time they are said
    if (same && same.used === next.used && same.window === next.window) return;
    this.saveBots();
  }

  /** Compaction metadata is not a request size. Keep only the matching
   * window until this session makes its next request. A second boundary
   * replaces the single pending link, leaving the earlier marker alone. */
  beginCompaction(threadId: string, by: { instanceId: string; model: string | null }, where: string, messageId: string) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    const own = readingFor(found.task.reading, by);
    if (own) found.task.reading = { ...own, used: 0, at: Date.now() };
    else delete found.task.reading;
    const cursor = found.task.resumeCursors[by.instanceId];
    found.task.pendingCompaction = { ...by, threadId: where, messageId, sessionId: typeof cursor === "string" ? cursor : null };
    this.saveBots();
  }

  /** Only the first real request from the same engine, model and session
   * completes a marker. Reset or replacement sessions must not pair their
   * request with a compaction they never went through. */
  resolveCompaction(threadId: string, by: { instanceId: string; model: string | null }, used: number | null) {
    const found = this.taskByThread(threadId);
    const pending = found?.task.pendingCompaction;
    if (!found || !pending) return null;
    const cursor = found.task.resumeCursors[by.instanceId];
    const same = pending.instanceId === by.instanceId && pending.model === by.model
      && pending.sessionId === (typeof cursor === "string" ? cursor : null);
    if (same && (typeof used !== "number" || !Number.isFinite(used) || used <= 0)) return null;
    delete found.task.pendingCompaction;
    this.saveBots();
    if (!same) return null;
    const marker = this.messagesFor(pending.threadId).find((m) => m.id === pending.messageId);
    if (!marker?.compaction || marker.deleted) return null;
    const compaction = { ...marker.compaction, after: Math.round(used!) };
    const message = this.patchMessage(pending.threadId, pending.messageId, { compaction, text: compactedNotice(compaction) });
    return message ? { threadId: pending.threadId, message } : null;
  }

  /** A lane's goal, set, moved on or cleared (undefined). */
  setTaskGoal(threadId: string, goal: Goal | undefined): Goal | undefined {
    const found = this.taskByThread(threadId);
    if (!found) return undefined;
    if (goal) found.task.goal = goal;
    else delete found.task.goal;
    this.saveBots();
    return found.task.goal;
  }

  /** Record what a lane's earlier messages were folded into. */
  setTaskContext(
    threadId: string,
    context: { summary: string; through: number; at: number; microFrom?: number } | null,
  ) {
    const found = this.taskByThread(threadId);
    if (!found) return;
    if (context) found.task.context = context;
    else delete found.task.context;
    this.saveBots();
  }

  /**
   * Drops a lane's saved summary before a message it covers changes. True
   * once that is saved. A drop that cannot be saved throws, so the message
   * is left as it was, and the summary is back in memory only when
   * bots.json still has it as it was: a write that fell back to writing in
   * place (writeFileAtomic) can fail with the file already changed.
   */
  dropTaskContext(threadId: string): boolean {
    const found = this.taskByThread(threadId);
    const context = found?.task.context;
    if (!found || !context) return false;
    delete found.task.context;
    try {
      this.saveBots();
    } catch (error) {
      if (savedContextOf(threadId) === JSON.stringify(context)) found.task.context = context;
      throw error;
    }
    return true;
  }

  markTaskDispatched(botId: string, taskId: string, instanceId: string, cli?: string): void {
    const bot = this.bot(botId);
    const task = bot?.tasks.find((t) => t.id === taskId);
    if (!task) return;
    const cliChanged = cli !== undefined && task.briefedCli !== cli;
    if (task.lastInstanceId === instanceId && !cliChanged) return;
    task.lastInstanceId = instanceId;
    if (cliChanged) task.briefedCli = cli;
    this.saveBots();
  }

  /** The task gate flips here; bot.busy is recomputed as the rollup. */
  setTaskBusy(threadId: string, busy: boolean): BotRecord | null {
    const found = this.taskByThread(threadId);
    if (!found) return null;
    found.task.busy = busy;
    found.bot.busy = found.bot.tasks.some((t) => t.busy);
    this.saveBots();
    // a turn that is over has nothing left waiting to be written
    if (!busy) this.writeWaiting();
    this.onBusy?.(threadId, busy);
    return found.bot;
  }

  /** First-run seed: one agent so the app never opens empty.
   *
   *  Deliberately not called "your first agent". Setup ends at the agent
   *  picker, so by the time anyone reads this Nova may well be the
   *  second agent in the list, sitting under a role the user chose. The
   *  copy has to be true either way. */
  seedIfEmpty() {
    if (this.bots.length) return;
    this.createBot({
      name: "Nova",
      title: "Generalist",
      color: "blue",
      shape: "star",
      greeting:
        "I'm Nova, and I'll take anything you throw at me. Tell me what you need, or make more of us, each with its own job.",
    });
  }
}
