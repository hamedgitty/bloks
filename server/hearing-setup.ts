// Hearing set up on the owner's word (server/index.ts, setupHearing).
//
// The owner tells an agent, in their own conversation with it, to set up
// voice transcription. The agent runs `bloks hearing setup`, and the
// server reads the owner's message itself (server/model-instructions.ts
// says whose words count). Hearing that is configured already stays as it
// is, billing source and all. Anything else is a prompt the server writes
// and shows the owner, Approve or Decline, in Bloks and in the private
// Telegram chat the words came from. Only that answer, from the owner's
// own device or chat, lets Bloks read the file and send its OpenAI key
// anywhere, and then only to OpenAI's own HTTPS endpoint.
//
// A key the owner gave Bloks already, saved in Settings or in a file they
// approved, is what the prompt offers when there is one, and Approve then
// only selects it. On the card, and nowhere else, they may also let that
// agent check and select that same key again later (HearingGrant,
// `bloks hearing repair`).
//
// What the owner approves of a file is that file, one key and one
// destination. Bloks reads OPENAI_API_KEY from that file each time it hears and sends
// it only while the bytes are the ones approved (server/speech.ts). A
// changed key is another key: a path or a suffix says nothing about its
// project, access or billing, so it waits for a new yes.
//
// Pure: the words, the path, the prompt, the check with OpenAI and the
// offers, which live in memory and end with the process. Reading the
// conversation, writing settings and showing the prompt are
// server/index.ts's.
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import type { OwnKeyFile } from "./keys-file.ts";

/** The only place an approved key is ever sent. Not configurable: a key
 * approved under OpenAI's billing goes to OpenAI and nowhere else. */
export const OPENAI_ORIGIN = "https://api.openai.com";

/** How long a prompt waits for the owner. Long enough to see it on a
 * phone later; short enough that an old prompt is not a standing yes. */
export const OFFER_TTL_MS = 30 * 60_000;

/** Offers kept at once, across all conversations. */
export const MAX_OFFERS = 50;

/** The longest key file path taken. Longer is refused, never cut. */
export const MAX_PATH_CHARS = 512;

/** The longest owner message read as an instruction to set up hearing. */
export const MAX_SETUP_WORDS = 400;

/** How long OpenAI has to answer the one check before the key is used. */
export const CHECK_TIMEOUT_MS = 10_000;

export const keyHash = (key: string) => createHash("sha256").update(key, "utf8").digest("hex");

// ── what the owner said ─────────────────────────────────────────────────

const VOICE = String.raw`(?:hearing|voice transcription|transcription|speech to text|voice (?:messages|notes))`;
const GOLOS = String.raw`(?:голосові(?: повідомлення)?|транскрипцію|розпізнавання голосу)`;
/** A path up to the next space, without the stop that ends the sentence:
 * "with /home/me/.env." names /home/me/.env. */
const PATH = String.raw`~?\/\S*[^\s.,;:!?'"]`;

/** The whole of a plain request, in the two languages it is read in.
 * Groups: a repair, "openai", and the file (after "key in", or bare). */
const REQUESTS = [
  new RegExp(
    String.raw`^(?:please,? )?(?:(fix|repair|reconnect)|set ?up|configure|turn on|switch on|enable|connect) (?:my |the )?(openai )?${VOICE}` +
      String.raw`(?: (?:using|with|from) (?:(?:my |the )?(openai )?(?:api )?key(?: file)?(?: (?:in|at|from) (${PATH}))?|(${PATH})|(openai)))?(?:,? please)?[.!]?$`,
    "iu",
  ),
  new RegExp(
    String.raw`^(?:будь ласка,? )?(?:(полагодь|виправ)|налаштуй|увімкни|підключи) (openai )?${GOLOS}` +
      String.raw`(?: (?:з|із|через|використовуючи) (?:(openai )?ключем(?: (?:у|в|з|із) (${PATH}))?|(${PATH})|(openai)))?(?:,? будь ласка)?[.!]?$`,
    "iu",
  ),
];

const NO = new Set([
  "no", "nope", "no thanks", "no thank you", "not now", "cancel", "decline", "stop", "don't", "do not", "never mind",
  "ні", "нє", "ні дякую", "не треба", "не потрібно", "не зараз", "скасуй", "скасувати", "відміна", "відміни", "не налаштовуй",
  "нет", "не надо", "отмена", "отмени",
]);
const NO_REQUEST = new RegExp(String.raw`^(?:(?:please )?(?:do not|don't) (?:set up|turn on|enable|configure|connect) (?:openai )?${VOICE}|не (?:налаштовуй|вмикай|підключай) (?:openai )?${GOLOS})$`, "iu");

export type HearingWords =
  /** `openai`: they asked for OpenAI by name. `fix`: hearing is set up and
   * they say it does not work. `file`: the key file they named. */
  | { kind: "setup"; openai: boolean; fix: boolean; file?: string }
  | { kind: "no" }
  | { kind: "unclear" };

/**
 * The owner's words about hearing, read whole or not at all. A plain
 * request leads to a prompt and a plain no ends one. Everything else is
 * the agent's to ask about: a question, a condition, a quote, a limit or
 * a project Bloks could not hold to, or anything said besides, which the
 * prompt's own terms must not stand in for.
 */
export function readHearingWords(text: string | undefined, home = homedir()): HearingWords {
  const said = (text ?? "").trim().replace(/\s+/gu, " ");
  if (!said || said.length > MAX_SETUP_WORDS) return { kind: "unclear" };
  const bare = said.normalize("NFKC").toLowerCase().replace(/’/gu, "'").replace(/[,!]/gu, "").replace(/[\s.]+$/u, "");
  if (NO.has(bare) || NO_REQUEST.test(bare)) return { kind: "no" };
  for (const request of REQUESTS) {
    const m = said.match(request);
    if (!m) continue;
    const named = m[4] ?? m[5];
    const file = named?.startsWith("~/") ? join(home, named.slice(2)) : named;
    return { kind: "setup", openai: Boolean(m[2] || m[3] || m[6]), fix: Boolean(m[1]), ...(file ? { file } : {}) };
  }
  return { kind: "unclear" };
}

// ── which file ─────────────────────────────────────────────────────────

/** The key file as the agent named it, refused unless it is exactly one
 * plain absolute path. Nothing is cut, stripped or rewritten into
 * another path, and nothing is read: the owner approves this string. */
export function checkSourcePath(raw: unknown): { ok: true; path: string } | { ok: false; error: string } {
  if (typeof raw !== "string" || !raw) {
    return { ok: false, error: "Name the file that holds OPENAI_API_KEY with --file, as an absolute path. Nothing was read." };
  }
  if (raw.length > MAX_PATH_CHARS) return { ok: false, error: `That path is longer than ${MAX_PATH_CHARS} characters. Nothing was read.` };
  if (/[\p{C}\u2028\u2029]/u.test(raw) || /[^\S ]|^ | $/u.test(raw) || /\p{Z}/u.test(raw.replace(/ /g, ""))) {
    return { ok: false, error: "That path has invisible, control or unusual space characters, so it is not shown for approval. Nothing was read." };
  }
  if (!isAbsolute(raw)) return { ok: false, error: "The path must be absolute. Nothing was read." };
  if (normalize(raw) !== raw || (raw.length > 1 && raw.endsWith("/"))) {
    return { ok: false, error: "The path must be plain: no . or .. parts and no doubled or trailing slash. Nothing was read." };
  }
  return { ok: true, path: raw };
}

// ── what the owner is shown ───────────────────────────────────────────

/** The keys the owner gave Bloks themselves: pasted in Settings, in the
 * keys file named at launch, or in a file they approved here before. */
export type OwnersKeySource = "pasted" | "file" | "path";

/** What the owner is asked to let hear: a file nobody has read yet, with
 * how it stood when they were asked, or a key Bloks holds already, by its
 * hash, so that another in its place is not what they said yes to. */
export type OfferKey =
  | { kind: "path"; path: string; shown: OwnKeyFile; /** When they approved the key this one replaces. */ changedSince?: number }
  | { kind: "held"; source: OwnersKeySource; keyHash: string; label?: string };

export interface OfferWords {
  agentName: string;
  key: OfferKey;
  /** Where the key is sent, to be checked and then to hear. */
  base: string;
}

export const offerTitle = (o: OfferWords) => (o.key.kind === "path" ? "Set up OpenAI transcription with a key file?" : "Turn speech into text with your OpenAI key?");

/** A held key as agents are told of it: what it is, never where. */
export const HELD_KEYS: Record<OwnersKeySource, string> = {
  pasted: "the OpenAI key saved in Settings",
  file: "the OpenAI key in the server's keys file, which the owner approved for hearing",
  path: "the OpenAI key in a file the owner approved for hearing",
};

/** Where the card's Approve works. Not said in Telegram, whose own
 * buttons answer there. */
export const APPROVE_WHERE = "Approve works from Bloks on your phone, or in a browser you signed in to it with.";

const day = (at: number) => new Date(at).toISOString().slice(0, 10);

/** The prompt, every word of it the server's. A file is on a line of its
 * own, exactly as it was named, and where it leads on another. */
export function offerText(o: OfferWords): string {
  const { key } = o;
  if (key.kind === "held") {
    const which = key.source === "pasted" ? "the OpenAI key saved in Settings" : `the OpenAI key in ${key.label}, which you approved for hearing`;
    return [
      `${o.agentName} asks to turn your speech into text with ${which}.`,
      `Approve lets Bloks send that key to ${o.base} once to check it, before any recording. Then it selects OpenAI for hearing: your calls, meeting notes, dictation and voice messages go there to be turned into text.`,
      "OpenAI bills the project that owns the key for each recording it transcribes.",
      "This never gives the key to agents, and it turns on no voices.",
    ].join("\n");
  }
  const changed = key.changedSince
    ? `The OpenAI key in this file changed since you approved it on ${day(key.changedSince)}, so Bloks stopped using it.\n`
    : "";
  return [
    `${changed}${o.agentName} asks to set up hearing with the OpenAI API key in this file:`,
    key.path,
    ...(key.shown.resolved !== key.path ? ["That path leads to:", key.shown.resolved] : []),
    `The file last changed on ${new Date(key.shown.changedAt).toISOString().slice(0, 16).replace("T", " at ")} UTC.`,
    `Approve lets Bloks read OPENAI_API_KEY from that file and send it to OpenAI (${o.base}) once to check it, before any recording. ` +
      "Then Bloks reads it there each time and sends it only to OpenAI to turn your calls, meeting notes, dictation and voice messages into text, and selects OpenAI for hearing.",
    "Bloks has not verified which OpenAI project this key belongs to. OpenAI bills the project that owns the key for each recording it transcribes.",
    "This setup never gives the key to agents, though Bloks does not control who else can read the file. Voices and models never use it. " +
      "If the key in the file changes, Bloks stops using it until you approve again.",
  ].join("\n");
}

// ── what the agent may do later ───────────────────────────────────────

/** The owner's yes, ticked on the card, to one agent looking after one
 * key for hearing: checking it with OpenAI again, and selecting it again
 * where nothing is selected. Kept with the setting, so it outlives a
 * restart, and good only while everything in it still holds. */
export interface HearingGrant {
  id: string;
  botId: string;
  /** The agent's name then, for a list that cannot find it now. */
  agent: string;
  source: OwnersKeySource;
  /** The approved file, for a key in one. */
  sourceId?: string;
  keyHash: string;
  at: number;
}

interface HearingFields {
  hearing?: string;
  openaiKey?: string;
  hearingKey?: { source: string; id: string; keyHash?: string };
  hearingGrant?: HearingGrant;
}

/** The grant while its key is still the one the owner has here. Asked
 * wherever one is used or shown: a key replaced, removed or taken back by
 * any way at all leaves nothing to reconnect. */
export function standingGrant(speech: HearingFields | undefined): HearingGrant | null {
  const g = speech?.hearingGrant;
  if (!g || typeof g.id !== "string" || typeof g.botId !== "string" || typeof g.keyHash !== "string") return null;
  const bound = speech!.hearingKey;
  if (g.source === "pasted") return bound?.source !== "path" && speech!.openaiKey && keyHash(speech!.openaiKey) === g.keyHash ? g : null;
  if (bound?.source !== g.source || bound.id !== g.sourceId) return null;
  return bound.source === "file" || bound.keyHash === g.keyHash ? g : null;
}

/**
 * What a change saved in Settings ends, as fields to drop with it. A key
 * pasted there later is the owner's newer word on whose account pays, so
 * an earlier yes to a key file goes. Any other key or hearer they choose,
 * or a found key they allow ahead of the one an agent looks after, ends
 * that agent's leave to put it back.
 */
export function endedByChoice(
  speech: HearingFields | undefined,
  change: { openaiKey?: unknown; hearing?: unknown; useDiscoveredOpenAI?: unknown },
): { hearingKey?: undefined; hearingGrant?: undefined } {
  const pasted = typeof change.openaiKey === "string" && Boolean(change.openaiKey);
  const newKey = change.openaiKey !== undefined || (change.useDiscoveredOpenAI === true && speech?.hearingGrant?.source === "file");
  const newHearer = change.hearing !== undefined && change.hearing !== "openai";
  return {
    ...(pasted && speech?.hearingKey?.source === "path" ? { hearingKey: undefined } : {}),
    ...(speech?.hearingGrant && (newKey || newHearer) ? { hearingGrant: undefined } : {}),
  };
}

// ── the one check before any recording ─────────────────────────────────

export type KeyCheck = { ok: true } | { ok: false; rejected: boolean; status?: number; why: string };

/**
 * Whether OpenAI lists models for this key: the one request made before
 * the owner's first recording, to where the key will hear (OpenAI's own
 * endpoint, unless the operator set another for a key saved in Settings),
 * with no redirect followed. Only a 200 counts, and it shows only that the key
 * lists models; whether it may transcribe shows on the first recording.
 * Any other answer, a 403 included, proves nothing about the key and
 * leaves it unused. Never the provider's words: they can echo the key.
 */
export async function checkWithOpenAI(key: string, base = OPENAI_ORIGIN, request: typeof fetch = fetch): Promise<KeyCheck> {
  let res: Response;
  try {
    res = await request(`${base}/v1/models`, {
      headers: { authorization: `Bearer ${key}` },
      redirect: "error",
      signal: AbortSignal.timeout(CHECK_TIMEOUT_MS),
    });
  } catch {
    return { ok: false, rejected: false, why: "OpenAI could not be reached to check the key" };
  }
  await res.body?.cancel().catch(() => {});
  if (res.status === 200) return { ok: true };
  if (res.status === 401) return { ok: false, rejected: true, status: 401, why: "OpenAI did not accept this key (401)" };
  return { ok: false, rejected: false, status: res.status, why: `OpenAI answered ${res.status}, which does not show that this key works` };
}

// ── who hears and who pays, as one value ────────────────────────────────

/** Everything that decides who turns speech into text, whose account pays
 * and who may put that back, folded into one value: an approval or a
 * repair is written only if this has not moved since it was asked for.
 * Keys enter it as hashes. */
export function hearingBasis(speech: Record<string, unknown> | undefined): string {
  const s = speech ?? {};
  const secret = (v: unknown) => (typeof v === "string" && v ? keyHash(v) : null);
  return createHash("sha256")
    .update(JSON.stringify([
      s.hearing ?? null, secret(s.openaiKey), Boolean(s.useDiscoveredOpenAI), secret(s.elevenlabsKey), s.whisperUrl ?? null, s.hearingKey ?? null,
      (s.hearingGrant as HearingGrant | undefined)?.id ?? null,
    ]))
    .digest("hex");
}

// ── the prompts waiting on the owner ───────────────────────────────────

export type OfferState = "pending" | "applying" | "approved" | "declined" | "withdrawn" | "replaced" | "expired" | "failed" | "revoked";

export interface HearingOffer extends OfferWords {
  id: string;
  botId: string;
  laneId: string;
  /** The owner's message that asked. */
  instructionId: string;
  createdAt: number;
  expiresAt: number;
  /** Where the instruction came from, and so where the prompt is shown. */
  channel: "app" | "telegram";
  basis: string;
  /** The key file by the name the agent has for it, from the owner's words
   * or its own. Without it the agent is told only that there is one. */
  agentFile?: string;
  /** The registry's epoch when it was made: Remove and restore move it. */
  epoch: number;
  state: OfferState;
  /** What happened, in words for the owner and the agent. */
  outcome?: string;
  /** Approved with leave for the agent to reconnect it. */
  reconnect?: true;
  /** The prompt in the conversation. */
  cardMessageId?: string;
  /** The prompt in the owner's private Telegram chat: shown once Telegram
   * gave it a message id; its buttons carry `token` and answer only it. */
  telegram?: { chatId: number; generation: string; token: string; messageId?: number; failed?: boolean; closed?: boolean };
}

/** The prompt as its card in the conversation holds it. `text` says all of
 * it in the server's words, for an app that does not know the parts; the
 * parts are what the card lays out and says in the reader's language. */
export interface HearingOfferCard {
  id: string;
  laneId: string;
  agentName: string;
  /** The key: a file as it was named, or one Bloks holds, with its file
   * when it is in one. */
  key:
    | { kind: "path"; path: string; /** Where it leads, when somewhere else. */ resolved?: string; changedAt: number; changedSince?: number }
    | { kind: "held"; source: OwnersKeySource; label?: string };
  /** The host the key and the recordings go to. */
  sendsTo: string;
  text: string;
  state: OfferState;
  outcome?: string;
  /** Approved with leave to reconnect it. */
  reconnect?: true;
}

/** Said of a prompt this process does not hold: a press on it, and its
 * card, which is settled as Bloks starts (server/store.ts settleOpenAsks). */
export const LOST_OFFER = "This prompt is no longer open: it expired, or Bloks restarted. Nothing changed. Ask the agent again if you still want it.";

export function offerCard(o: HearingOffer): HearingOfferCard {
  const { key } = o;
  return {
    id: o.id,
    laneId: o.laneId,
    agentName: o.agentName,
    key: key.kind === "held"
      ? { kind: "held", source: key.source, ...(key.label ? { label: key.label } : {}) }
      : {
          kind: "path",
          path: key.path,
          ...(key.shown.resolved !== key.path ? { resolved: key.shown.resolved } : {}),
          changedAt: key.shown.changedAt,
          ...(key.changedSince ? { changedSince: key.changedSince } : {}),
        },
    sendsTo: o.base.replace(/^https?:\/\//u, ""),
    text: `${offerText(o)}\n${APPROVE_WHERE}`,
    state: o.state,
  };
}

/** Offers in memory: a restart ends every one, which is what the owner
 * then sees on a button that is pressed. One per conversation. */
export class HearingOffers {
  private readonly offers = new Map<string, HearingOffer>();
  /** Moved by Remove and by a restore. An approval begun before either
   * writes nothing. */
  epoch = 0;

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  /** Keeps a new offer; any other still open in its conversation is
   * replaced. Returns the ones it replaced. */
  add(offer: HearingOffer): HearingOffer[] {
    this.expire();
    const replaced: HearingOffer[] = [];
    for (const o of this.offers.values()) {
      if (o.laneId === offer.laneId && o.state === "pending") {
        o.state = "replaced";
        o.outcome = "A newer request replaced this one. Nothing changed.";
        replaced.push(o);
      }
    }
    this.offers.set(offer.id, offer);
    while (this.offers.size > MAX_OFFERS) {
      const oldest = this.offers.keys().next().value!;
      const o = this.offers.get(oldest)!;
      if (o.state === "pending") {
        o.state = "expired";
        o.outcome = "This request expired. Nothing changed.";
        replaced.push(o);
      }
      this.offers.delete(oldest);
    }
    return replaced;
  }

  get(id: string): HearingOffer | undefined {
    this.expire();
    return this.offers.get(id);
  }

  /** The offer still waiting in a conversation, if any. */
  openIn(laneId: string): HearingOffer | undefined {
    this.expire();
    return [...this.offers.values()].find((o) => o.laneId === laneId && (o.state === "pending" || o.state === "applying"));
  }

  open(): HearingOffer[] {
    this.expire();
    return [...this.offers.values()].filter((o) => o.state === "pending");
  }

  settle(offer: HearingOffer, state: OfferState, outcome: string): void {
    offer.state = state;
    offer.outcome = outcome;
  }

  /** Remove or a restore: every open offer ends and an approval in
   * flight writes nothing. Returns the ones it ended. */
  revokeAll(why: string): HearingOffer[] {
    this.epoch++;
    const ended: HearingOffer[] = [];
    for (const o of this.offers.values()) {
      if (o.state === "pending" || o.state === "applying") {
        o.state = "revoked";
        o.outcome = why;
        ended.push(o);
      }
    }
    return ended;
  }

  private expire(): void {
    const now = this.now();
    for (const o of this.offers.values()) {
      if (o.state === "pending" && now > o.expiresAt) {
        o.state = "expired";
        o.outcome = "This request expired. Nothing changed.";
      }
    }
  }
}
