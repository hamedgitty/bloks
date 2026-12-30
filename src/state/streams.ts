// The words still arriving, kept apart from the rest of the app's state.
//
// A reply that streams changes with every word, and so does the reply of
// every other agent at work. While they were part of the one state the
// whole app reads, each word anywhere drew everything again: the shell,
// the sidebar, the open conversation with its whole transcript, dozens of
// times a second, for a chat nobody was looking at (GitHub 618). So they
// live here, by conversation, and only what shows a conversation's words
// hears of them. The reducer next door never sees a word until it is a
// message.
//
// Listeners are told on a frame, and about thirty times a second at most,
// however many words came meanwhile: a reply is read as Markdown again
// each time, and words that arrive faster than that are not read faster.
// A window nobody can see gets no frames, so it is told nothing until it
// is looked at again. An end (the reply landed, the turn let go) is said
// at once, so the finished message takes its words' place in one drawing.
import { useSyncExternalStore } from "react";
import { endsTurn } from "./reducer.ts";

export interface Streams {
  /** The words so far in a conversation, or undefined with none. */
  read(threadId: string): string | undefined;
  subscribe(threadId: string, listener: () => void): () => void;
  /** A turn began: what comes next is its, not a late piece of the last. */
  started(threadId: string, turnId?: string): void;
  words(threadId: string, delta: string): void;
  /** A turn ended. Its words stay until its message takes their place:
   * through the relay the message can come after the end of the turn, and
   * clearing them now left a gap where the reply was. */
  settled(threadId: string, turnId?: string): void;
  /** The reply is a message now, so its words have done their job. That
   * holds for a conversation in the background too: its words kept
   * growing, and opening it mid-turn said again what it had said. */
  landed(threadId: string): void;
  /** A while after a turn ended: one that left no message lets go. Not
   * when another has begun since. */
  lapsed(threadId: string): void;
  /** The line came back without what it missed (hello with resumed:
   * false). Whatever was arriving finished or moved on unseen, and the
   * next turn's words must not be added to the end of it. */
  restarted(): void;
}

/** Every other frame of a display that draws 60 a second, every third of
 * one that draws 120: a little under the two frames it waits for, so the
 * second is not missed by a hair. */
const APART_MS = 24;
let drawnAt = -APART_MS;
const onFrame = (run: () => void) => {
  const frame = () =>
    void requestAnimationFrame(() => {
      drawnAt = performance.now();
      run();
    });
  const wait = drawnAt + APART_MS - performance.now();
  if (wait > 0) setTimeout(frame, wait);
  else frame();
};

export function createStreams(schedule: (run: () => void) => void = onFrame): Streams {
  const texts = new Map<string, string>();
  /** Conversations whose turn has ended and no new one begun. A word for
   * one of them is late (pushes through the relay can arrive out of
   * order) and would reopen a finished reply beside its own message. */
  const ended = new Set<string>();
  const turns = new Map<string, string>();
  const listeners = new Map<string, Set<() => void>>();
  const changed = new Set<string>();
  let waiting = false;

  const tell = (threadId: string) => {
    changed.delete(threadId);
    for (const listener of [...(listeners.get(threadId) ?? [])]) listener();
  };
  const clear = (threadId: string) => {
    if (texts.delete(threadId)) tell(threadId);
  };
  return {
    read: (threadId) => texts.get(threadId),
    subscribe(threadId, listener) {
      const all = listeners.get(threadId) ?? new Set();
      listeners.set(threadId, all.add(listener));
      return () => {
        all.delete(listener);
        if (!all.size && listeners.get(threadId) === all) listeners.delete(threadId);
      };
    },
    started(threadId, turnId) {
      ended.delete(threadId);
      // a turn with no id of its own leaves nothing to tell its end from
      // an earlier one's, so whatever ends next ends it
      if (turnId) turns.set(threadId, turnId);
      else turns.delete(threadId);
    },
    words(threadId, delta) {
      if (!delta || ended.has(threadId)) return;
      texts.set(threadId, (texts.get(threadId) ?? "") + delta);
      // nobody is showing this one: the words are kept, and that is all
      if (!listeners.has(threadId)) return;
      changed.add(threadId);
      if (waiting) return;
      waiting = true;
      schedule(() => {
        waiting = false;
        for (const id of [...changed]) tell(id);
      });
    },
    settled(threadId, turnId) {
      if (!endsTurn(turns.get(threadId), turnId)) return;
      turns.delete(threadId);
      ended.add(threadId);
    },
    landed: clear,
    lapsed(threadId) {
      if (ended.has(threadId)) clear(threadId);
    },
    restarted() {
      ended.clear();
      turns.clear();
      for (const threadId of [...texts.keys()]) clear(threadId);
    },
  };
}

/** This window's. The store's event fold writes it (store.tsx). */
export const streams = createStreams();

/** A conversation's words as they arrive, or undefined with none. Drawn
 * again many times a second, so for the piece that shows them and nothing
 * larger. */
export function useStreamText(threadId: string): string | undefined {
  return useSyncExternalStore((listener) => streams.subscribe(threadId, listener), () => streams.read(threadId));
}

/** Whether a conversation has words arriving. Changes when they start and
 * when they have landed, and not for each one. */
export function useStreaming(threadId: string): boolean {
  return useSyncExternalStore((listener) => streams.subscribe(threadId, listener), () => Boolean(streams.read(threadId)));
}
