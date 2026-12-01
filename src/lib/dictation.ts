// Dictation by recording: the microphone kept open through every pause
// until you press Stop, the recording written down by whoever hears for
// the workspace (POST /api/speech/transcribe), and the words added to
// what you were writing. Never sent: it is a draft to edit, the same as
// the Mac's dictation. This is how a browser gets dictation at all, and
// how the Mac app hears a language its own recognizer does not.
//
// The microphone and the server are handed in (src/lib/listen.ts
// dictationMicrophone and transcribeClip), so what happens between them
// is plain code the tests can drive. No "@/" imports for the same reason.
import type { Trouble } from "./hearing.ts";

/** Where a recording is. `kept` says a recording that failed to be
 * written down is still here, to try again without saying it twice. */
export type ClipPhase =
  | { phase: "idle" }
  | { phase: "opening" }
  | { phase: "recording"; since: number }
  | { phase: "writing" }
  | { phase: "failed"; trouble: Trouble; kept: boolean };

/** What the microphone hands back while it records. */
export interface ClipHandlers {
  onLevel(level: number): void;
  /** The recording, at Stop or at a limit, when it had speech in it. */
  onClip(clip: Blob): void;
  /** A limit reached with no speech heard: nothing to send. */
  onSilence(): void;
}

/** An open microphone. `finish` settles once a recording with speech in
 * it has gone to `onClip`; `stop` drops it; `release` lets go of it. */
export interface ClipMicrophone {
  start(): void;
  finish(): Promise<void>;
  stop(): void;
  release(): void;
}

export interface ClipParts {
  open(handlers: ClipHandlers): Promise<ClipMicrophone>;
  transcribe(clip: Blob): Promise<string>;
  now?: () => number;
}

export interface ClipEvents {
  changed(phase: ClipPhase): void;
  level?(level: number): void;
  /** Words to add to the draft. Never empty. */
  heard(words: string): void;
}

/** What went wrong, from an error that may or may not say it in a way
 * the screen knows (listen.ts TroubleError carries a `trouble`). */
function troubleOf(error: unknown): Trouble {
  const trouble = (error as { trouble?: Trouble } | null)?.trouble;
  if (trouble && typeof trouble.code === "string") return trouble;
  return { code: "server", message: error instanceof Error ? error.message : String(error) };
}

export class ClipDictation {
  phase: ClipPhase = { phase: "idle" };
  private mic: ClipMicrophone | null = null;
  /** The recording until its words are back: a failure keeps it. */
  private clip: Blob | null = null;
  /** Which start this is, so a microphone or an answer that arrives
   * after a Cancel, or after a newer recording began, is let go of. */
  private turn = 0;
  private readonly parts: ClipParts;
  private readonly events: ClipEvents;

  constructor(parts: ClipParts, events: ClipEvents) {
    this.parts = parts;
    this.events = events;
  }

  /** Whether the microphone is on, or about to be. */
  get recording(): boolean {
    return this.phase.phase === "opening" || this.phase.phase === "recording";
  }

  /** Begins a new recording. One that failed is let go of: a new one
   * means the person is saying it again. */
  start() {
    if (this.recording || this.phase.phase === "writing") return;
    this.clip = null;
    const mine = ++this.turn;
    this.set({ phase: "opening" });
    this.parts
      .open({
        onLevel: (level) => {
          if (mine === this.turn) this.events.level?.(level);
        },
        onClip: (clip) => {
          if (mine === this.turn) this.send(clip);
        },
        onSilence: () => {
          if (mine === this.turn) this.fail({ code: "silent" });
        },
      })
      .then(
        (mic) => {
          if (mine !== this.turn) return mic.release();
          this.mic = mic;
          mic.start();
          this.set({ phase: "recording", since: (this.parts.now ?? Date.now)() });
        },
        (error) => {
          if (mine === this.turn) this.fail(troubleOf(error));
        },
      );
  }

  /** Stop: what was said goes to be written down. */
  stop() {
    if (this.phase.phase === "opening") return this.cancel();
    if (this.phase.phase !== "recording" || !this.mic) return;
    const mine = this.turn;
    this.set({ phase: "writing" });
    void this.mic.finish().then(() => {
      // nothing was handed over: there was no speech in it to send
      if (mine === this.turn && !this.clip && this.phase.phase === "writing") this.fail({ code: "silent" });
    });
  }

  /** Sends the kept recording again. */
  retry() {
    if (this.phase.phase !== "failed" || !this.clip) return;
    this.turn += 1;
    this.send(this.clip);
  }

  /** Throws the recording away, wherever it is, and lets go of the
   * microphone. An answer still on its way is ignored. */
  cancel() {
    this.turn += 1;
    this.mic?.stop();
    this.release();
    this.clip = null;
    if (this.phase.phase !== "idle") this.set({ phase: "idle" });
  }

  private send(clip: Blob) {
    const mine = this.turn;
    this.release();
    this.clip = clip;
    this.set({ phase: "writing" });
    this.parts.transcribe(clip).then(
      (text) => {
        if (mine !== this.turn) return;
        const words = text.trim();
        // heard, and nothing in it: saying it again would hear the same
        this.clip = null;
        if (!words) return this.fail({ code: "silent" });
        this.set({ phase: "idle" });
        this.events.heard(words);
      },
      (error) => {
        if (mine === this.turn) this.fail(troubleOf(error));
      },
    );
  }

  private fail(trouble: Trouble) {
    this.release();
    this.set({ phase: "failed", trouble, kept: Boolean(this.clip) });
  }

  private release() {
    const mic = this.mic;
    this.mic = null;
    mic?.release();
  }

  private set(phase: ClipPhase) {
    this.phase = phase;
    this.events.changed(phase);
  }
}

/** Words heard, added to what is already in the box: after a space, or
 * straight on when the draft already ends in one. */
export function addHeard(draft: string, heard: string): string {
  const words = heard.trim();
  if (!words) return draft;
  if (!draft.trim()) return words;
  return /\s$/.test(draft) ? `${draft}${words}` : `${draft} ${words}`;
}

/** Time recorded, as a clock reads it: 0:07, 1:42. */
export function clock(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
