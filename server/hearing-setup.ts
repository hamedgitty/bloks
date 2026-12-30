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
// What the owner approves is one file, one key and one destination.
// Bloks reads OPENAI_API_KEY from that file each time it hears and sends
// it only while the bytes are the ones approved (server/speech.ts). A
// changed key is another key: a path or a suffix says nothing about its
// project, access or billing, so it waits for a new yes.
//
// Pure: the words, the path, the prompt, the check with OpenAI and the
// offers, which live in memory and end with the process. Reading the
// conversation, writing settings and showing the prompt are
// server/index.ts's.
import { createHash } from "node:crypto";
import { isAbsolute, normalize } from "node:path";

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

const fold = (text: string) => text.normalize("NFKC").toLowerCase();
/** Any of these, as a word or the start of one. */
const stems = (list: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${list.join("|")})`, "u");
/** Any of these, as whole words. */
const words = (list: readonly string[]) => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${list.join("|")})(?![\\p{L}\\p{N}_])`, "u");

const HEARING = stems([
  "voice\\s+(?:message|note|memo|input|transcri)", "hearing", "transcri", "speech[\\s-]+to[\\s-]+text", "dictat",
  "голосов", "транскри", "розпізна", "розшифр", "диктуван", "надиктов", "расшифр", "распозна",
]);
const SETUP = words([
  "set\\s*up", "set\\s+it\\s+up", "configure", "enable", "turn\\s+on", "switch\\s+on", "connect", "fix", "repair",
  "налаштуй", "налаштуйте", "налаштувати", "налаштуєш", "підключи", "підключіть", "підключити", "увімкни", "увімкніть",
  "увімкнути", "ввімкни", "полагодь", "полагодити", "виправ", "виправте", "виправити", "зроби", "зробіть", "запусти",
  "настрой", "настройте", "настроить", "подключи", "включи", "почини", "исправь", "сделай",
]);
const QUESTION_START = words([
  "can", "could", "would", "will", "should", "shall", "do", "does", "did", "is", "are", "how", "what", "why", "when", "where", "whether",
  "чи", "як", "чому", "коли", "де", "що", "навіщо", "можеш", "можете", "зможеш", "можно", "можешь", "как", "почему", "зачем", "ли",
]);
const NEGATION = words([
  "not", "don't", "dont", "never", "no", "stop", "disable", "remove", "без",
  "не", "ні", "ніколи", "вимкни", "вимкнути", "прибери", "зупини", "нет", "никогда", "выключи", "убери",
]);
const CONDITION = words(["if", "unless", "when", "once", "after", "before", "якщо", "якби", "коли", "після", "перед", "если", "когда", "после"]);
const REPORTED = words(["said", "says", "told", "asked", "сказав", "сказала", "казав", "казала", "просив", "просила", "написав", "написала", "сказал", "сказала", "просил"]);
const QUOTES = /["“”«»„‘’`]/u;
/** What Bloks could not check or hold to: a project of the owner's
 * choosing, or a limit on what it spends. */
const UNENFORCEABLE = new RegExp(
  `${words(["project", "projects", "проєкт", "проєкту", "проєкті", "проект", "проекту", "проекте", "limit", "limits", "ліміт", "ліміту", "лимит",
    "budget", "бюджет", "cap", "spend", "spending", "витрат", "витрати", "max", "maximum", "максимум", "usd", "eur", "gbp", "uah", "грн",
    "dollars?", "доларів", "долара", "євро", "евро", "cents?", "центів"]).source}|[$€£₴]`,
  "u",
);
const UNVERIFIED_SCOPE = stems(["account", "billing", "billable", "(?:work|personal|business|company)\\s+(?:key|project)", "проєкт", "проект", "акаунт", "рахунк", "обліков", "робоч", "счет", "счёт", "бюджет", "ліміт", "лимит", "витрат"]);
const RESTRICTED_USE = words(["only", "just", "exclusively", "лише", "тільки", "лиш", "только", "лишь"]);
const OTHER_PROVIDER = stems(["whisper", "elevenlabs", "eleven\\s+labs", "deepgram", "groq", "google", "azure", "assembly", "speechmatics", "gladia", "локальн", "local\\s+model"]);
/** Voices that speak, models, or anything else the key would pay for. */
const BROADER = stems(["voices", "text[\\s-]+to[\\s-]+speech", "tts", "speak", "озвуч", "голоси", "model", "модел"]);

export type SetupWords = { ok: true; selectOpenAI: boolean } | { ok: false; reason: string; pending?: true };

/** Whether the owner's words ask, plainly, to set up voice transcription.
 * Narrow on purpose: whatever does not read as that is the agent's to ask
 * about, and a project or a spending limit Bloks cannot hold to leaves
 * setup waiting rather than set up without it. */
export function readSetupWords(text: string): SetupWords {
  const said = fold(text).trim();
  if (!said) return { ok: false, reason: "it has no words" };
  if (said.length > MAX_SETUP_WORDS) return { ok: false, reason: "it is long, so it is a discussion rather than an instruction" };
  if (QUOTES.test(said) || REPORTED.test(said)) return { ok: false, reason: "it quotes or reports someone's words" };
  if (NEGATION.test(said)) return { ok: false, reason: "it says not to, or to stop" };
  if (said.includes("?") || QUESTION_START.test(said.split(/\s+/u)[0] ?? "")) return { ok: false, reason: "it is a question" };
  if (CONDITION.test(said)) return { ok: false, reason: "it has a condition" };
  if (UNENFORCEABLE.test(said) || UNVERIFIED_SCOPE.test(said) || RESTRICTED_USE.test(said)) {
    return { ok: false, pending: true, reason: "it names an account, project, spending limit or restricted use that Bloks cannot verify or enforce for this setup" };
  }
  if (OTHER_PROVIDER.test(said)) return { ok: false, reason: "it names another way of hearing than OpenAI with a key file" };
  if (BROADER.test(said)) return { ok: false, reason: "it asks for more than hearing, which this key never pays for" };
  if (!HEARING.test(said)) return { ok: false, reason: "it does not ask about turning speech into text" };
  if (!SETUP.test(said)) return { ok: false, reason: "it does not ask to set it up" };
  return { ok: true, selectOpenAI: /\bopenai\b/u.test(said) };
}

/** A request leads to a prompt only when the whole of it is understood. An
 * unrecognized trailing restriction must not be replaced by the generic
 * terms in that prompt. */
export function simpleHearingRequest(original: string): boolean {
  if (!original || original.length > MAX_SETUP_WORDS) return false;
  return /^(?:please\s+)?(?:set up|configure|turn on|enable) (?:openai )?(?:hearing|voice transcription|transcription|voice messages)(?: (?:using|with|from) (?:the )?(?:openai )?(?:key(?: file)? (?:in|at|from) )?\/\S+)?[.!]?$/iu.test(original)
    || /^(?:будь ласка,?\s+)?(?:налаштуй|увімкни) (?:openai )?(?:голосові|транскрипцію|розпізнавання голосу)(?: (?:з|використовуючи) \/\S+)?[.!]?$/iu.test(original);
}

const NO = new Set([
  "no", "nope", "no thanks", "no thank you", "not now", "cancel", "decline", "stop", "don't", "do not", "never mind",
  "ні", "нє", "ні дякую", "не треба", "не потрібно", "не зараз", "скасуй", "скасувати", "відміна", "відміни", "не налаштовуй",
  "нет", "не надо", "отмена", "отмени",
]);

/** The owner's plain no: the whole message, give or take its stops. */
export function plainNo(text: string | undefined): boolean {
  if (!text) return false;
  const said = fold(text).trim().replace(/[,!]/gu, "").replace(/[\s.]+$/u, "").replace(/\s+/gu, " ");
  return NO.has(said) || /^(?:do not|don't) (?:set up|enable|configure) (?:openai )?(?:hearing|voice transcription|transcription|voice messages)$/u.test(said)
    || /^не (?:налаштовуй|увімкни|вмикай) (?:openai )?(?:голосові|транскрипцію|розпізнавання голосу)$/u.test(said);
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

export interface OfferWords {
  agentName: string;
  path: string;
  /** When the owner approved the key this one replaces, if it does. */
  changedSince?: number;
}

export const OFFER_TITLE = "Set up OpenAI transcription with a key file?";

/** The prompt, every word of it the server's. The file is on a line of
 * its own, exactly as it will be read. */
export function offerText(o: OfferWords): string {
  const changed = o.changedSince
    ? `The OpenAI key in this file changed since you approved it on ${new Date(o.changedSince).toISOString().slice(0, 10)}, so Bloks stopped using it.\n`
    : "";
  return [
    `${changed}An agent asks to set up hearing with the OpenAI API key in this file:`,
    o.path,
    `Approve lets Bloks read OPENAI_API_KEY from that file and send it to OpenAI (${OPENAI_ORIGIN}) once to check it, before any recording. ` +
      "Then Bloks reads it there each time and sends it only to OpenAI to turn your calls, meeting notes, dictation and voice messages into text, and selects OpenAI for hearing.",
    "Bloks has not verified which OpenAI project this key belongs to. OpenAI bills the project that owns the key for each recording it transcribes.",
    "This setup never gives the key to agents, though Bloks does not control who else can read the file. Voices and models never use it. " +
      "If the key in the file changes, Bloks stops using it until you approve again.",
  ].join("\n");
}

// ── the one check before any recording ─────────────────────────────────

export type KeyCheck = { ok: true } | { ok: false; rejected: boolean; status?: number; why: string };

/**
 * Whether OpenAI lists models for this key: the one request made before
 * the owner's first recording, to OpenAI's own endpoint, with no
 * redirect followed. Only a 200 counts, and it shows only that the key
 * lists models; whether it may transcribe shows on the first recording.
 * Any other answer, a 403 included, proves nothing about the key and
 * leaves it unused. Never the provider's words: they can echo the key.
 */
export async function checkWithOpenAI(key: string, request: typeof fetch = fetch): Promise<KeyCheck> {
  let res: Response;
  try {
    res = await request(`${OPENAI_ORIGIN}/v1/models`, {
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

/** Everything that decides who turns speech into text and whose account
 * pays, folded into one value: an approval is written only if this has
 * not moved since the prompt was made. Keys enter it as hashes. */
export function hearingBasis(speech: Record<string, unknown> | undefined): string {
  const s = speech ?? {};
  const secret = (v: unknown) => (typeof v === "string" && v ? keyHash(v) : null);
  return createHash("sha256")
    .update(JSON.stringify([
      s.hearing ?? null, secret(s.openaiKey), Boolean(s.useDiscoveredOpenAI), secret(s.elevenlabsKey), s.whisperUrl ?? null, s.hearingKey ?? null,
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
  /** The registry's epoch when it was made: Remove and restore move it. */
  epoch: number;
  state: OfferState;
  /** What happened, in words for the owner and the agent. */
  outcome?: string;
  /** The prompt in the conversation. */
  cardMessageId?: string;
  /** The prompt in the owner's private Telegram chat: shown once Telegram
   * gave it a message id; its buttons carry `token` and answer only it. */
  telegram?: { chatId: number; generation: string; token: string; messageId?: number; failed?: boolean; closed?: boolean };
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
