// Keeping what the person draws: which of a canvas's elements the server
// does not have yet, and getting them there.
//
// A save carries only what changed. The server merges a save element by
// element (server/canvases.ts), so nothing else has to travel, and a board
// with a thousand things on it saves one moved note as one note.
//
// A save that fails is tried again on its own, further apart each time,
// until it goes: a server restarting for an update, a laptop opened on a
// train. The board says so meanwhile, and nothing is dropped, not even
// when the canvas is closed while it is still trying. Only a refusal ends
// it: the canvas is gone, or the server will not take what is on it.
//
// No React and no Excalidraw here, so the tests read all of it.

/** The little of an element a save has to know. */
export interface SavedElement {
  id: string;
  version: number;
}

export interface SaveBody<E extends SavedElement> {
  elements: E[];
  appState?: { viewBackgroundColor: string };
}

/** `waiting` is trying again; `refused` is that trying again is no use. */
export type SaveState = "saved" | "saving" | "waiting" | "refused";

/** How long after the last change a save goes. */
export const SAVE_MS = 700;
/** Between tries, the last of them for as long as it takes. */
export const RETRY_MS = [1_500, 4_000, 10_000, 20_000, 30_000];
/** The most a page may send as it closes (fetch keepalive's own limit,
 * with some left for headers). */
export const LEAVING_MAX = 60_000;

/** An answer that will be the same however often it is asked for. */
const final = (error: unknown): boolean => {
  const status = (error as { status?: number } | null)?.status;
  return status !== undefined && status >= 400 && status < 500 && status !== 401 && status !== 408 && status !== 429;
};

export class CanvasSaver<E extends SavedElement> {
  state: SaveState = "saved";
  private readonly put: (body: SaveBody<E>, leaving: boolean) => Promise<unknown>;
  private readonly onState: (state: SaveState, error: Error | null) => void;
  /** Each element's version as the server last had it. */
  private known = new Map<string, number>();
  private background: string | undefined;
  /** The scene as last drawn. */
  private scene: { elements: readonly E[]; background: string | undefined } = { elements: [], background: undefined };
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private again = false;
  private tries = 0;
  private closed = false;

  constructor(put: (body: SaveBody<E>, leaving: boolean) => Promise<unknown>, onState: (state: SaveState, error: Error | null) => void = () => {}) {
    this.put = put;
    this.onState = onState;
  }

  /** What the server has, as it was read: at opening, and after somebody
   * else's change. */
  heard(elements: readonly SavedElement[], background?: string) {
    for (const e of elements) this.known.set(e.id, Math.max(this.known.get(e.id) ?? 0, e.version));
    if (background !== undefined) this.background = background;
  }

  private changed(): E[] {
    // an older copy than the server's is somebody else's news still on its
    // way here, not something to send
    return this.scene.elements.filter((e) => e.version > (this.known.get(e.id) ?? -1));
  }

  private backgroundChanged(): boolean {
    return this.scene.background !== undefined && this.scene.background !== this.background;
  }

  /** The scene as it is drawn now. Saved a moment after it stops
   * changing, when there is anything in it the server does not have. */
  note(elements: readonly E[], background?: string) {
    this.scene = { elements, background };
    if (!this.changed().length && !this.backgroundChanged()) return;
    // already trying again: the newest scene goes with the next try, and
    // drawing on is no reason to ask a server that is down more often
    if (this.state === "waiting" && this.timer) return;
    if (this.state !== "waiting") this.say("saving");
    this.after(SAVE_MS);
  }

  /** Whatever is waiting, now. `leaving` is the page closing, which only
   * lets a small request outlive it. */
  flush(leaving = false) {
    if (!this.timer) return;
    this.stop();
    void this.save(leaving);
  }

  /** Tried again now: the person asked, or the connection came back. */
  retry() {
    if (this.state !== "waiting" && this.state !== "refused") return;
    this.tries = 0;
    this.stop();
    void this.save();
  }

  /** The canvas was closed: what is unsaved is still seen to, unwatched. */
  close() {
    this.closed = true;
    if (this.state === "waiting") this.retry();
    else this.flush();
  }

  private stop() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private after(ms: number) {
    this.stop();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.save();
    }, ms);
  }

  private say(state: SaveState, error: Error | null = null) {
    if (state === this.state && !error) return;
    this.state = state;
    if (!this.closed) this.onState(state, error);
  }

  private async save(leaving = false): Promise<void> {
    if (this.running) {
      this.again = true;
      return;
    }
    const elements = this.changed();
    const background = this.backgroundChanged() ? this.scene.background : undefined;
    if (!elements.length && background === undefined) return this.say("saved");
    this.running = true;
    try {
      await this.put({ elements, ...(background !== undefined ? { appState: { viewBackgroundColor: background } } : {}) }, leaving);
      this.heard(elements, background);
      this.tries = 0;
      this.running = false;
      // drawn on while it was going: that part is still to come
      if (this.changed().length || this.backgroundChanged()) {
        this.say("saving");
        if (this.again || !this.timer) this.after(this.again ? 0 : SAVE_MS);
      } else this.say("saved");
    } catch (error) {
      this.running = false;
      if (final(error)) this.say("refused", error as Error);
      else {
        const wait = RETRY_MS[Math.min(this.tries++, RETRY_MS.length - 1)];
        this.say("waiting", this.tries === 1 ? (error as Error) : null);
        this.after(wait);
      }
    } finally {
      this.again = false;
    }
  }
}
