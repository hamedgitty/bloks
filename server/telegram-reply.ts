import { dismissedPreparation } from "./preparation-state.ts";
import type { Message } from "./store.ts";
import { withoutUi } from "./genui.ts";

export interface TelegramText { text: string; markdown: boolean; empty?: true }

export const TELEGRAM_MESSAGE_CHARS = 4_000;

export function clipTelegramText(text: string): string {
  if (text.length <= TELEGRAM_MESSAGE_CHARS) return text;
  return `${text.slice(0, TELEGRAM_MESSAGE_CHARS - 1).replace(/[\uD800-\uDBFF]$/, "")}…`;
}

/** The same reply eligibility as the desktop fold, including legacy replies. */
export function botWords(m: Message): boolean {
  return m.role === "bot" && m.kind === "text" && (!m.agent || m.agent.dir === "reply") && !m.deleted && !m.quiet;
}

function startsTurn(m: Message): boolean {
  return m.role === "user" && m.kind === "text" && !m.midTurn;
}

/** What this request heard, not a turn it waited behind or a later one.
 * Waiting rows are outside the desktop transcript until delivered. A
 * delivered burst has adjacent heads; steering has no remaining head. */
export function replySpan(messages: readonly Message[], requestId: string | undefined): Message[] {
  const visible = messages.filter((m) => !m.queued && !m.unsent && !dismissedPreparation(m));
  const at = visible.findIndex((m) => m.id === requestId);
  const request = visible[at];
  if (!request || request.deleted || request.role !== "user" || request.kind !== "text") return [];
  let first = at + 1;
  if (!request.midTurn) while (first < visible.length && startsTurn(visible[first])) first++;
  let end = first;
  while (end < visible.length && !startsTurn(visible[end])) end++;
  return visible.slice(first, end);
}

export function telegramReply(messages: readonly Message[], redact: (text: string) => string): TelegramText {
  // Interface the app draws would arrive as code; the words around it
  // are the reply here, or a line saying where the rest of it is.
  const text = withoutUi(messages.findLast(botWords)?.text ?? "");
  return text ? { text, markdown: true } : telegramFallback(messages, redact);
}

/** Without reply text, carry the app's last plain notice to the phone.
 * Provider notices can quote credentials, and are not agent Markdown. */
export function telegramFallback(messages: readonly Message[], redact: (text: string) => string): TelegramText {
  const notice = messages.findLast((m) => m.role === "bot" && m.kind === "notice" && m.text?.trim() &&
    !m.deleted && !m.quiet && !m.compaction && !m.sessionReset);
  const text = redact((notice?.phoneText ?? notice?.text)?.trim() ?? "");
  return text ? { text: clipTelegramText(text), markdown: false }
    : { text: "(the agent finished without saying anything)", markdown: false, empty: true };
}
