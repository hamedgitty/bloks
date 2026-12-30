// One clock for a whole waterfall.
//
// The data arrives when something happens in the turn; between arrivals
// the playhead, the running bars and their counters move on by
// themselves. So this takes the time each arrival was true at and runs it
// forward on the page's own clock, one loop for everything on screen. It
// never steps back for a reading a moment behind the one before it, which
// is what keeps the playhead from twitching on every reading.
//
// It ticks a few times a second, not once a frame: at the scale of a
// turn, now moves a pixel or two in a quarter of a second, and drawing
// that 60 or 120 times a second is what made an open Timeline the
// heaviest thing in the app (GitHub 618). `pace` sets how often, by how
// fast now is moving across the screen. Only while a listener is easing
// something (the ruler settling after a rescale) does it run every frame.
// With nothing running, nobody listening, or a window nobody can see, it
// stops.
import { useEffect, useLayoutEffect, useRef } from "react";

/** Called each tick with the time (epoch ms, the server's clock) and the
 * milliseconds since the last frame. Answers true to be called again on
 * the very next frame, for something that is easing. */
export type ClockListener = (now: number, dt: number) => boolean | void;

export interface TraceClock {
  read(): number;
  subscribe(listener: ClockListener): () => void;
  /** One more tick, on the next frame, for a listener that has something
   * to settle. */
  kick(): void;
  /** How long between ticks while nothing is easing. */
  pace(ms: number): void;
}

/** A correction this large is new data, not jitter: taken as it is. */
const JUMP_MS = 2000;

/** The slowest it ticks, and the pace until it is told another. */
export const TICK_MS = 250;
/** The quickest, but for easing. */
const FASTEST_MS = 90;
/** How far now moves between two ticks, in pixels, when it can: far
 * enough to be worth drawing, near enough to read as moving on. */
const TICK_PX = 1.2;

/** How often to tick when a millisecond is this many pixels wide: often
 * in a turn's first seconds, when now crosses the panel quickly, and a
 * few times a second after that. */
export function paceFor(pxPerMs: number): number {
  return Math.min(TICK_MS, Math.max(FASTEST_MS, pxPerMs > 0 ? TICK_PX / pxPerMs : TICK_MS));
}

const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

export function createClock(): TraceClock & { set(now: number, running: boolean): void } {
  let base = 0;
  let baseAt = 0;
  let live = false;
  let last = 0;
  let raf = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let every = TICK_MS;
  let previous = 0;
  const listeners = new Set<ClockListener>();
  const read = () => {
    if (!live) return (last = base);
    const ahead = base + (performance.now() - baseAt);
    last = ahead < last && last - ahead < JUMP_MS ? last : ahead;
    return last;
  };
  const rest = () => {
    if (raf) cancelAnimationFrame(raf);
    if (timer) clearTimeout(timer);
    raf = 0;
    timer = null;
    previous = 0;
  };
  const kick = () => {
    if (raf || !listeners.size || pageHidden() || typeof requestAnimationFrame !== "function") return;
    if (timer) clearTimeout(timer);
    timer = null;
    raf = requestAnimationFrame(tick);
  };
  const tick = (at: number) => {
    raf = 0;
    const dt = previous ? Math.min(100, at - previous) : 16;
    const now = read();
    let easing = false;
    for (const listener of listeners) if (listener(now, dt)) easing = true;
    previous = easing ? at : 0;
    if (easing) kick();
    else if (live && !timer) timer = setTimeout(kick, every);
  };
  // shown again, it catches up at once rather than at its next tick
  const onVisible = () => (pageHidden() ? rest() : kick());
  return {
    read,
    kick,
    pace(ms) {
      every = ms;
    },
    set(now, running) {
      base = now;
      baseAt = performance.now();
      live = running;
      kick();
    },
    subscribe(listener) {
      if (!listeners.size && typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
      listeners.add(listener);
      kick();
      return () => {
        listeners.delete(listener);
        if (listeners.size) return;
        rest();
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
      };
    },
  };
}

/** A clock that `now` (as of the last arrival) sets, running on while
 * `running`. */
export function useTraceClock(now: number, running: boolean): TraceClock {
  const clock = useRef<ReturnType<typeof createClock> | null>(null);
  if (!clock.current) {
    clock.current = createClock();
    clock.current.set(now, running);
  }
  useLayoutEffect(() => {
    clock.current!.set(now, running);
  }, [now, running]);
  return clock.current;
}

/** Text that follows the clock, written straight into its element when
 * it changes rather than rendered: a running step's "4.2s" counts on by
 * itself, and nothing else on the row needs to know. Text that is not
 * `live` is written once per render and never listens. */
export function useLiveText<T extends HTMLElement>(clock: TraceClock, format: (now: number) => string, live = true) {
  const ref = useRef<T>(null);
  const said = useRef(format);
  said.current = format;
  useLayoutEffect(() => {
    if (ref.current) ref.current.textContent = said.current(clock.read());
  });
  useEffect(() => {
    if (!live) return;
    return clock.subscribe((now) => {
      const el = ref.current;
      if (!el) return;
      const text = said.current(now);
      if (el.textContent !== text) el.textContent = text;
    });
  }, [clock, live]);
  return ref;
}
