import { dismissedPreparation } from "./preparation-state.ts";
import type { Message } from "./store.ts";
import { botWords, replySpan } from "./telegram-reply.ts";
import type { Progress } from "./telegram.ts";

/** Observe the solo turn that took one phone request. The display owns
 * its buffer and transport; this owns the request and completion boundary. */
export class TurnProgress {
  private began = false;
  private lastSeen?: string;
  private pending?: string;
  private closed = false;
  private finished?: Message[];
  /** Why the consuming turn could not run, when its end said so. */
  private failed?: string;
  /** Which of the lane's turns the captured end was. */
  private endedIn?: number;
  /** A component may be added only to the exact request and selected text
   * captured at this completion, never a later re-selection. */
  private componentCapture?: { request: string; reply: string; requestId: string; replyId: string };
  private componentsExcluded = false;
  /** Whether the captured end may add a component, kept for a steer whose
   * end came before its receipt. */
  private endEligible = false;
  private componentRequest?: string;
  private join?: { after?: string; accepted: boolean };
  private progress: Progress;
  private messages: () => readonly Message[];
  private requestId: () => string | undefined;
  private startedAt: () => number | undefined;
  private turn?: () => number | undefined;

  /** `turn` counts the lane's turns, so an end seen while a steer is
   * still being asked can be matched to the turn the words joined. */
  constructor(progress: Progress, messages: () => readonly Message[], requestId: () => string | undefined, startedAt: () => number | undefined, turn?: () => number | undefined) {
    this.progress = progress;
    this.messages = messages;
    this.requestId = requestId;
    this.startedAt = startedAt;
    this.turn = turn;
  }

  /** The request this follows, once it has a row. */
  get request(): string | undefined {
    return this.requestId();
  }

  /** A steer can finish before its successful RPC resumes the caller and
   * saves the input row. Keep one intake boundary until that decision. */
  joining(): void {
    this.join = { after: this.messages().findLast(m => !m.queued && !m.unsent && !dismissedPreparation(m))?.id, accepted: false };
  }

  joined(accepted: boolean): void {
    if (!this.join) return;
    if (!accepted) {
      this.join = undefined;
      // the old turn did not consume this request
      this.finished = undefined;
      this.failed = undefined;
      this.componentCapture = undefined;
      return;
    }
    this.join.accepted = true;
    // An end seen meanwhile is this request's only if it was the end of
    // the turn the words went into, not one that ended before another
    // turn started and took them.
    if (this.finished !== undefined && this.turn && this.endedIn !== this.turn()) {
      this.finished = undefined;
      this.failed = undefined;
    }
    if (this.finished !== undefined) {
      this.capture();
      void this.stop();
    }
  }

  private span(): Message[] {
    if (!this.join) return replySpan(this.messages(), this.requestId());
    const rows = this.messages();
    const at = this.join.after === undefined ? -1 : rows.findIndex(m => m.id === this.join!.after);
    if (this.join.after !== undefined && at < 0) return [];
    return rows.slice(at + 1).filter(m => !m.queued && !m.unsent && !dismissedPreparation(m));
  }

  private taken(): Message | undefined {
    const request = this.messages().find((m) => m.id === this.requestId());
    return request && request.role === "user" && request.kind === "text" && !request.queued && !request.unsent && !dismissedPreparation(request) && !request.deleted ? request : undefined;
  }

  /** Completed stored bot text, after the request joined its turn. A
   * single cursor also catches early notes written while startTurn resolves. */
  observe(): void {
    if (this.closed || this.finished) return;
    const request = this.taken();
    if (!request) return;
    if (!this.began) {
      this.began = true;
      const start = request.midTurn ? this.startedAt() ?? request.at : request.deliveredAt ?? this.startedAt() ?? request.at;
      this.progress.startAt(start);
    }
    const span = this.span();
    const after = this.lastSeen ? span.findIndex((m) => m.id === this.lastSeen) + 1 : 0;
    for (const m of span.slice(after)) {
      if (botWords(m) && m.text) {
        this.flush();
        this.pending = m.id;
      } else if (m.role === "bot" && m.kind === "activity" && m.tool && !m.deleted && !m.quiet) this.flush();
    }
    this.lastSeen = span.at(-1)?.id ?? this.lastSeen;
  }

  /** A last text may be the reply, even when turn/completed arrives later.
   * A following tool or another visible text confirms it as a work note. */
  private flush(): void {
    const note = this.messages().find((m) => m.id === this.pending);
    this.pending = undefined;
    if (note && botWords(note) && note.text) this.progress.note(note.text);
  }

  /** Capture before another turn can start, even if the waiter or the
   * answer send itself has to wait. A still-queued request is not this turn.
   * `failure` is why the turn could not run, said instead of its span. */
  ended(failure?: string, componentEligible = true): void {
    // While a steer is still being asked, a later end replaces an earlier
    // one: joined() keeps only the end of the turn the words went into.
    const tentative = this.join?.accepted === false;
    if ((this.finished !== undefined && !tentative) || (!this.taken() && !this.join)) return;
    this.finished = this.span();
    this.failed = failure;
    this.endedIn = this.turn?.();
    this.endEligible = componentEligible;
    // A refusal discards this tentative end and queues a different turn.
    // An accepted steer captures once it is confirmed (joined).
    if (!tentative) {
      this.capture();
      void this.stop();
    }
  }

  /** The reply this request's answer is, and the request itself, as they
   * are at the end of the turn that took it. A turn that went on with it
   * (a retry, the backup, a pickup) or that its words joined mid-way is
   * still that turn, and its last reply is the one the ordinary answer
   * already sends, so it shows the same interface a direct start's does
   * (GitHub 573). What makes it this request's is unchanged: the row
   * named before its engine was asked, the reply from the end that
   * consumed it, and both checked again at handoff. */
  private capture(): void {
    this.componentCapture = undefined;
    const request = this.taken();
    const reply = this.finished?.findLast(botWords);
    if (this.endEligible && !this.componentsExcluded && request && request.id === this.componentRequest && reply) {
      this.componentCapture = { request: JSON.stringify(request), reply: JSON.stringify(reply), requestId: request.id, replyId: reply.id };
    }
  }

  /** Empty output is still a completed request. */
  get completed(): boolean {
    return this.finished !== undefined && this.join?.accepted !== false;
  }

  /** Why the consuming turn could not run, once it has ended so. */
  get failure(): string | undefined {
    return this.completed ? this.failed : undefined;
  }

  answerSpan(): readonly Message[] {
    if (!this.taken()) return [];
    return this.finished ?? this.span();
  }

  /** Only an explicitly identified request may capture a component: the
   * queued waiter's own row, or the row a direct start wrote. A second,
   * different one leaves neither able to. */
  allowComponentsFor(requestId: string): void {
    if (this.componentRequest !== undefined && this.componentRequest !== requestId) this.componentsExcluded = true;
    this.componentRequest ??= requestId;
  }

  componentSource(): { message: Message; current: () => boolean } | null {
    const captured = this.componentCapture;
    if (!captured || !this.completed || this.failed !== undefined || this.componentsExcluded) return null;
    const current = () => {
      const rows = this.messages();
      const request = rows.find((m) => m.id === captured.requestId);
      const reply = rows.find((m) => m.id === captured.replyId);
      return Boolean(request && reply && !request.deleted && !request.queued && !request.unsent &&
        botWords(reply) && JSON.stringify(request) === captured.request && JSON.stringify(reply) === captured.reply);
    };
    return current() ? { message: JSON.parse(captured.reply) as Message, current } : null;
  }

  stop(): Promise<void> {
    this.closed = true;
    this.pending = undefined;
    return this.progress.stop();
  }
}
