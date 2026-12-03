// What Bloks said in the owner's paired Telegram chat that the agent did
// not write and was not there to see: the stand-in sent when a turn ended
// without words, the line about files from a turn that did not come, and
// the line saying an answer Telegram refused could not be sent there.
// Nothing starts a turn to say them. They wait on the lane (TaskRecord)
// for the owner's next turn there, which hears each once, and they are let
// go only when a turn that heard them ends well: a refused start, a failed
// turn or a restart keeps them, so the retry, the backup or the next turn
// hears them instead.

import { MAX_TELEGRAM_NOTICE_CHARS, MAX_TELEGRAM_NOTICES } from "./limits.ts";

/** How a notice went: Telegram took it, Telegram said no, or the line
 * went before Telegram answered, so it may or may not have arrived. */
export type NoticeDelivery = "sent" | "failed" | "uncertain";

export interface TelegramNotice {
  id: string;
  /** In place of an answer with no words, or after one, about its files,
   * or in place of one Telegram refused (GitHub 576). */
  kind: "empty" | "files" | "unsent";
  /** Exactly what went to the phone, secrets already taken out. */
  text: string;
  delivery: NoticeDelivery;
  /** The connection and owner it was said to. A notice from another
   * connection, or to another owner, is never heard. */
  generation: string;
  ownerUserId: number;
  at: number;
}

/** A lane's notices with one more, the oldest let go unheard past the
 * limit. */
export function withNotice(notices: readonly TelegramNotice[] | undefined, notice: TelegramNotice): TelegramNotice[] {
  return [...(notices ?? []), { ...notice, text: notice.text.slice(0, MAX_TELEGRAM_NOTICE_CHARS) }].slice(-MAX_TELEGRAM_NOTICES);
}

/** The notices the owner's turn may hear now, oldest first: said on the
 * agent's current connection, to its current owner. The rest (`stale`)
 * can never be heard, since a connection's generation is never reused. */
export function noticesFor(
  notices: readonly TelegramNotice[] | undefined,
  binding: { generation?: string; ownerUserId?: number } | undefined,
): { hear: TelegramNotice[]; stale: string[] } {
  const hear: TelegramNotice[] = [];
  const stale: string[] = [];
  for (const notice of notices ?? []) {
    const current = binding?.generation !== undefined && notice.generation === binding.generation &&
      binding.ownerUserId !== undefined && notice.ownerUserId === binding.ownerUserId;
    if (current) hear.push(notice);
    else stale.push(notice.id);
  }
  return { hear, stale };
}

const SAID: Record<TelegramNotice["kind"], string> = {
  empty: "Your turn for their Telegram message ended without words, so in place of an answer",
  files: "After your answer to their Telegram message, about files from that turn,",
  unsent: "Telegram refused your answer to their Telegram message, so in place of it",
};

const HOW: Record<NoticeDelivery, string> = {
  sent: "Bloks sent them",
  failed: "Bloks tried to send them this, but Telegram refused it, so it did not reach them:",
  uncertain: "Bloks sent them this, but Telegram did not confirm it arrived:",
};

/** The line an owner turn opens with: each notice word for word, what it
 * was about and how its send went (Telegram took it, refused it, or did
 * not say). Context, never the person's words, and no claim that anyone
 * read it. */
export function noticeLine(notices: readonly TelegramNotice[]): string {
  const each = notices.map((notice) => `${SAID[notice.kind]} ${HOW[notice.delivery]} ${JSON.stringify(notice.text)}.`);
  return `(A note from Bloks: since your last turn here, Bloks itself wrote to the person in Telegram. These are Bloks' words, not yours and not the person's. ${each.join(" ")} This is not a new request, and nothing needs sending again unless it helps them.)`;
}

/**
 * The notices each lane's running turn heard, until that turn ends. Only
 * a turn that ends well has surely read them; one that fails or never
 * starts (an engine that refuses the turn after taking it) leaves them
 * for the next. A turn can end before its engine has said it took it, so
 * an early end is remembered for that turn, for a little while.
 */
export class CarriedNotices {
  private carried = new Map<string, { turnId: string; ids: string[] }>();
  private ended = new Map<string, boolean>();

  /** The ids a lane may let go now: those of a turn that already ended well. */
  carry(laneId: string, turnId: string, ids: readonly string[]): string[] {
    const ok = this.ended.get(turnId);
    if (ok !== undefined) {
      this.ended.delete(turnId);
      return ok ? [...ids] : [];
    }
    this.carried.set(laneId, { turnId, ids: [...ids] });
    return [];
  }

  /** At the end of a lane's turn, the ids it may let go: all it heard if
   * it ended well, none if not. */
  end(laneId: string, turnId: string | undefined, ok: boolean): string[] {
    const held = this.carried.get(laneId);
    if (held && held.turnId === turnId) {
      this.carried.delete(laneId);
      return ok ? held.ids : [];
    }
    if (turnId) {
      this.ended.set(turnId, ok);
      while (this.ended.size > 64) this.ended.delete(this.ended.keys().next().value!);
    }
    return [];
  }
}
