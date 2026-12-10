// A complete first-grant instruction is read from the owner's original
// authenticated message. Match the entire sentence, not independent
// keywords, so a quoted phrase or an extra condition cannot add consent.
// Other wording remains a request for clarification or an owner card.
import { createHash } from "node:crypto";
import { checkSourcePath, MAX_SETUP_WORDS, OPENAI_ORIGIN } from "./hearing-setup.ts";
import type { Incoming, TelegramState } from "./telegram.ts";

const complete = [
  /^(?:please\s+)?(?:set up|configure) openai (?:hearing|transcription) (?:using|with) OPENAI_API_KEY (?:in|from) (?<file>\/\S+?)\.\s+(?:you may read it and send it|read and send this key) to https:\/\/api\.openai\.com (?:to check it|for validation) and transcribe my voice messages, calls, meetings and dictation\.\s+(?:bill|charge) the openai project that owns (?:that|the) key\.?$/iu,
  /^(?:будь ласка,?\s+)?(?:налаштуй|увімкни) (?:транскрипцію|розпізнавання голосу) openai (?:з|використовуючи) OPENAI_API_KEY (?:у|з) (?<file>\/\S+?)\.\s+(?:можна прочитати цей ключ і надіслати його|прочитай і надішли цей ключ) на https:\/\/api\.openai\.com для перевірки та транскрипції моїх голосових повідомлень, дзвінків, зустрічей і диктування\.\s+(?:оплата з проєкту openai, якому належить цей ключ|оплату здійснює проєкт openai, якому належить ключ)\.?$/iu,
  /^i authorize bloks to set up openai hearing\.\s+read OPENAI_API_KEY from (?<file>\/\S+?) and send it to https:\/\/api\.openai\.com for validation and transcription of my calls, meetings, voice messages and dictation\.\s+bill the openai project owning the key\.?$/iu,
  /^я дозволяю bloks налаштувати розпізнавання голосу openai\.\s+прочитай OPENAI_API_KEY з (?<file>\/\S+?) і надішли його на https:\/\/api\.openai\.com для перевірки та транскрипції моїх дзвінків, зустрічей, голосових повідомлень і диктування\.\s+оплату здійснює проєкт openai, якому належить ключ\.?$/iu,
];

export type CompleteHearingInstruction = { ok: true; path: string } | { ok: false };

export function completeHearingInstruction(original: string): CompleteHearingInstruction {
  if (!original || original.length > MAX_SETUP_WORDS) return { ok: false };
  for (const grammar of complete) {
    const path = grammar.exec(original)?.groups?.file;
    if (!path) continue;
    const checked = checkSourcePath(path);
    return checked.ok ? { ok: true, path: checked.path } : { ok: false };
  }
  return { ok: false };
}

/** A partial request can lead to a new owner card only when the whole
 * request is understood. An unrecognized trailing restriction must not
 * be replaced by the generic terms in that card. */
export function simpleHearingRequest(original: string): boolean {
  if (!original || original.length > MAX_SETUP_WORDS) return false;
  return /^(?:please\s+)?(?:set up|configure|turn on|enable) (?:openai )?(?:hearing|voice transcription|transcription|voice messages)(?: (?:using|with|from) (?:the )?(?:openai )?(?:key(?: file)? (?:in|at|from) )?\/\S+)?[.!]?$/iu.test(original)
    || /^(?:будь ласка,?\s+)?(?:налаштуй|увімкни) (?:openai )?(?:голосові|транскрипцію|розпізнавання голосу)(?: (?:з|використовуючи) \/\S+)?[.!]?$/iu.test(original);
}

/** The Telegram decoder keeps bounded evidence from the original update.
 * This proves only the representation and paired sender, not that an
 * update fetched after a restart was originally sent after that restart. */
export function exactTelegramOwnerText(input: Incoming, state: TelegramState): string | null {
  const evidence = input.hearingInput;
  if (input.chatType !== "private" || !input.messageId || input.fromBot !== false || input.anonymous || input.media ||
      !state.ownerUserId || input.fromId !== state.ownerUserId || !state.ownerChatId || input.chatId !== state.ownerChatId ||
      !evidence || evidence.edited || evidence.forwarded || !evidence.entities || evidence.caption ||
      evidence.original === undefined || evidence.originalLength !== evidence.original.length || evidence.original !== input.text) return null;
  // Telegram may annotate the literal OpenAI URL, or a slash-prefixed
  // file path as a bot command. Neither changes the text. Blockquotes,
  // hidden links and all other formatting remain ineligible.
  const original = evidence.original;
  const paths = [...original.matchAll(/\/\S+/gu)].map((match) => [match.index!, match.index! + match[0].length] as const);
  for (const entity of evidence.entities) {
    const end = entity.offset + entity.length;
    if (entity.offset < 0 || entity.length <= 0 || end > original.length) return null;
    const literal = original.slice(entity.offset, end);
    if (entity.type === "url" && literal.toLowerCase() === OPENAI_ORIGIN) continue;
    if (entity.type === "bot_command" && /^\/[\w]{1,32}$/u.test(literal) && paths.some(([start, finish]) => entity.offset === start && end <= finish)) continue;
    return null;
  }
  return evidence.original;
}

type TelegramMarkerIdentity = { bot: string; generation: string; botUserId: number; ownerUserId: number; chatId: number };

/** A native reply refers to a specific bot message. Retain only messages
 * confirmed by Telegram after the current Remove/restore boundary. */
export class HearingTelegramMarkers {
  private period = 0;
  private readonly entries = new Map<string, true>();
  snapshot(): number { return this.period; }
  revoke(): void { this.period++; this.entries.clear(); }
  private key(identity: TelegramMarkerIdentity, message: number): string {
    return JSON.stringify([identity.bot, identity.generation, identity.botUserId, identity.ownerUserId, identity.chatId, message]);
  }
  note(period: number, identity: TelegramMarkerIdentity, value: unknown): void {
    const answer = value as { ok?: unknown; result?: { message_id?: unknown; chat?: { id?: unknown; type?: unknown }; from?: { id?: unknown; is_bot?: unknown } } } | null;
    const sent = answer?.result;
    if (period !== this.period || answer?.ok !== true || !sent || !Number.isSafeInteger(sent.message_id) || (sent.message_id as number) <= 0 ||
        sent.chat?.id !== identity.chatId || sent.chat.type !== "private" || sent.from?.id !== identity.botUserId || sent.from.is_bot !== true) return;
    if (this.entries.size >= 512) this.entries.clear();
    this.entries.set(this.key(identity, sent.message_id as number), true);
  }
  replied(identity: TelegramMarkerIdentity, input: Incoming): boolean {
    const evidence = input.hearingInput;
    return Boolean(evidence && evidence.replyChatId === identity.chatId && input.replyToMessageId &&
      this.entries.has(this.key(identity, input.replyToMessageId)));
  }
}

export interface HearingAdmission {
  id: string;
  principal: string;
  channel: "app" | "telegram";
  generation: number;
  sequence: number;
  digest: string;
  direct: boolean;
  mayPrompt: boolean;
  principalCurrent: () => boolean;
  lane?: string;
  message?: string;
  consumed: boolean;
}

/** Process-local evidence for a message accepted through an authenticated
 * ingress. Transport freshness and caller identity must be checked by the
 * caller before admitting and again before using this evidence. */
export class HearingAdmissions {
  private generation = 0;
  private sequence = 0;
  private readonly entries = new Map<string, HearingAdmission>();
  private readonly latest = new Map<string, number>();
  private readonly bound: number;

  constructor(bound = 512) {
    this.bound = Math.max(1, bound);
  }

  /** An authenticated input can supersede earlier words even if this
   * input is itself ineligible to authorize anything. */
  admit(id: string, principal: string, channel: "app" | "telegram", original: string, direct = true, principalCurrent: () => boolean = () => true, mayPrompt = true): HearingAdmission {
    if (this.entries.size >= this.bound) this.revoke();
    const admission: HearingAdmission = {
      id, principal, channel, generation: this.generation, sequence: ++this.sequence,
      digest: createHash("sha256").update(original).digest("hex"), direct, mayPrompt, principalCurrent, consumed: false,
    };
    this.entries.set(id, admission);
    return admission;
  }

  /** Mark the selected lane before awaiting routing. Even if the message
   * later fails to store, this newer owner input cannot resurrect older
   * authority. */
  observeLane(admission: HearingAdmission, lane: string): boolean {
    if (this.entries.get(admission.id) !== admission || admission.generation !== this.generation || admission.lane) return false;
    admission.lane = lane;
    this.latest.set(lane, Math.max(this.latest.get(lane) ?? 0, admission.sequence));
    return true;
  }

  /** Bind only to the actual selected lane and its server-stored row. */
  bind(admission: HearingAdmission, lane: string, message: string): boolean {
    if (!admission.lane && !this.observeLane(admission, lane)) return false;
    if (this.entries.get(admission.id) !== admission || admission.generation !== this.generation || admission.lane !== lane || admission.message) return false;
    admission.message = message;
    return true;
  }

  private current(admission: HearingAdmission, lane: string, message: string, principal: string, original: string): boolean {
    let principalCurrent = false;
    try { principalCurrent = admission.principalCurrent(); } catch { /* no longer authenticated */ }
    if (!admission.direct || !principalCurrent || this.entries.get(admission.id) !== admission || admission.generation !== this.generation ||
        admission.lane !== lane || admission.message !== message || admission.principal !== principal ||
        this.latest.get(lane) !== admission.sequence || admission.digest !== createHash("sha256").update(original).digest("hex")) return false;
    // A later input not yet bound to its actual lane could supersede this
    // one. Do not guess where that input will land.
    return ![...this.entries.values()].some((other) => other.sequence > admission.sequence && !other.lane);
  }

  forMessage(lane: string, message: string): HearingAdmission | undefined {
    return [...this.entries.values()].find((entry) => entry.lane === lane && entry.message === message);
  }

  /** A fresh approval card must not appear for words superseded by a
   * newer input, including one that has not reached its lane yet. */
  mayOffer(lane: string, message: string): boolean {
    const entry = this.forMessage(lane, message);
    if (entry) return this.latest.get(lane) === entry.sequence && ![...this.entries.values()].some((other) => other.sequence > entry.sequence && !other.lane);
    return ![...this.entries.values()].some((other) => !other.lane || other.lane === lane);
  }

  eligible(admission: HearingAdmission, lane: string, message: string, principal: string, original: string): boolean {
    return !admission.consumed && this.current(admission, lane, message, principal, original);
  }

  validReserved(admission: HearingAdmission, lane: string, message: string, principal: string, original: string): boolean {
    return admission.consumed && this.current(admission, lane, message, principal, original);
  }

  reserve(admission: HearingAdmission, lane: string, message: string, principal: string, original: string): boolean {
    if (!this.eligible(admission, lane, message, principal, original)) return false;
    admission.consumed = true;
    return true;
  }

  /** Remove and restore invalidate even instructions not yet associated
   * with a message. Restart creates a new, empty registry. */
  revoke(): void {
    this.generation++;
    this.entries.clear();
    this.latest.clear();
  }
}
