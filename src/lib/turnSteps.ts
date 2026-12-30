// When something happens in a turn, for what reads the turn as a whole.
//
// The Timeline used to ask for the running turn every second for as long
// as it was open, whether or not anything had happened in it, and for a
// workspace on another computer each asking is a round trip through the
// relay (GitHub 618). The page already hears every event of every turn on
// its one stream, so the store passes them here and the Timeline reads
// when a step begins or ends. Words arriving one after another are one
// step, as they are in the trace itself (server/trace.ts).

const listeners = new Map<string, Set<() => void>>();
/** The conversations whose last event was a word, and of which kind. */
const writing = new Map<string, string>();

/** One event of a turn, as the stream carries it. */
export function noteTurnEvent(event: { type?: unknown; threadId?: unknown; streamKind?: unknown }) {
  if (typeof event?.threadId !== "string" || typeof event.type !== "string") return;
  const { threadId, type } = event;
  if (type === "content.delta") {
    const kind = String(event.streamKind);
    if (writing.get(threadId) === kind) return;
    writing.set(threadId, kind);
  } else writing.delete(threadId);
  for (const listener of [...(listeners.get(threadId) ?? [])]) listener();
}

/** Hears each step of a conversation's turns until told to stop. */
export function onTurnStep(threadId: string, listener: () => void): () => void {
  const all = listeners.get(threadId) ?? new Set();
  listeners.set(threadId, all.add(listener));
  return () => {
    all.delete(listener);
    if (!all.size && listeners.get(threadId) === all) listeners.delete(threadId);
  };
}

/** A step's events come in pairs, the end of one and the start of the
 * next, so a reading waits this long for the other half. */
export const STEP_SETTLE_MS = 120;
/** Between two readings, however quickly the steps come. */
export const READ_APART_MS = 1000;
/** With nothing heard: for what the stream dropped, and a reading that
 * failed. */
export const READ_ANYWAY_MS = 10_000;

/**
 * Reads now, again at each step, and every so often in case one was
 * missed, for as long as `read` says there is something to follow. One
 * reading at a time, and never sooner after another than READ_APART_MS.
 * Returns the way to stop.
 */
export function followSteps(threadId: string, read: () => Promise<boolean>): () => void {
  let stopped = false;
  let following = true;
  let reading = false;
  /** A step came while a reading was out: that reading may be from
   * before it. */
  let missed = false;
  let lastAt = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** The reading waited for is because of a step, so another step does
   * not put it off. */
  let soon = false;

  const wait = (ms: number, forStep: boolean) => {
    if (timer) clearTimeout(timer);
    soon = forStep;
    timer = setTimeout(once, ms);
  };
  const onStep = () => {
    if (reading) missed = true;
    else if (following && !soon) wait(Math.max(STEP_SETTLE_MS, lastAt + READ_APART_MS - Date.now()), true);
  };
  const once = async () => {
    timer = null;
    soon = false;
    missed = false;
    reading = true;
    following = await read().catch(() => true);
    reading = false;
    lastAt = Date.now();
    if (stopped || !following) return;
    if (missed) wait(READ_APART_MS, true);
    else wait(READ_ANYWAY_MS, false);
  };
  const deaf = onTurnStep(threadId, onStep);
  void once();
  return () => {
    stopped = true;
    deaf();
    if (timer) clearTimeout(timer);
  };
}
