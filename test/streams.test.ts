// The words still arriving, and who is told of them.
//
// Every word used to be a new state for the whole app, so an agent
// writing in the background drew the open conversation again dozens of
// times a second (GitHub 618). What matters here is who is not told.
import { test } from "node:test";
import assert from "node:assert/strict";

import { createStreams } from "../src/state/streams.ts";

/** Streams whose frames come when the test says so, and what each
 * conversation's listener has been told. */
function setup() {
  const frames: Array<() => void> = [];
  const streams = createStreams((run) => frames.push(run));
  const told: Record<string, Array<string | undefined>> = {};
  const show = (threadId: string) => {
    told[threadId] = [];
    return streams.subscribe(threadId, () => told[threadId].push(streams.read(threadId)));
  };
  const frame = () => frames.splice(0).forEach((run) => run());
  return { streams, told, show, frame, waiting: () => frames.length };
}

test("a word for another conversation tells the open one nothing, and asks for no frame", () => {
  const h = setup();
  h.show("open");
  for (let i = 0; i < 200; i++) h.streams.words("elsewhere", "word ");
  assert.equal(h.waiting(), 0, "a conversation nobody is showing asked for a frame");
  h.frame();
  assert.deepEqual(h.told.open, []);
  // the words are kept all the same, for when it is opened
  assert.equal(h.streams.read("elsewhere")?.length, 1000);
});

test("a word for the open conversation tells that one and no other", () => {
  const h = setup();
  h.show("open");
  h.show("beside");
  h.streams.words("open", "Hel");
  h.streams.words("open", "lo");
  assert.deepEqual(h.told.open, [], "told before the frame");
  assert.equal(h.waiting(), 1, "one frame however many words");
  h.frame();
  assert.deepEqual(h.told.open, ["Hello"]);
  assert.deepEqual(h.told.beside, []);
});

test("a reply that lands lets its words go at once, in a conversation in the background too", () => {
  // At once, not on the next frame: the message and its words would both
  // be there for a moment, or neither.
  const h = setup();
  h.show("open");
  h.streams.words("open", "Hello");
  h.streams.words("back", "Here is the first part");
  h.streams.landed("back");
  assert.equal(h.streams.read("back"), undefined, "opening it mid-turn would say it again");
  h.streams.landed("open");
  assert.deepEqual(h.told.open, [undefined]);
  // the frame that was already asked for has nothing left to say
  h.frame();
  assert.equal(h.told.open.length, 1);
});

test("a finished turn's words stay until its message lands, and a late word cannot reopen it", () => {
  // Through the relay the message can arrive after the turn's end, and a
  // word after both. Neither may leave a gap or a second copy.
  const { streams } = setup();
  streams.started("t");
  streams.words("t", "Hello");
  streams.settled("t");
  assert.equal(streams.read("t"), "Hello", "the reply vanished before its message came");
  streams.landed("t");
  streams.words("t", "Hello");
  assert.equal(streams.read("t"), undefined, "a late word opened a second copy");
  // the next turn streams as usual, and the last one's timer does not
  // cut it off
  streams.started("t");
  streams.words("t", "Next");
  streams.lapsed("t");
  assert.equal(streams.read("t"), "Next");
});

test("a turn that ended with no message of its own lets its words go when its time is up", () => {
  const h = setup();
  h.show("t");
  h.streams.started("t", "u1");
  h.streams.words("t", "Half a thought");
  h.streams.settled("t", "u1");
  h.streams.lapsed("t");
  assert.equal(h.streams.read("t"), undefined);
  assert.deepEqual(h.told.t, [undefined]);
});

test("an earlier turn's end, heard after a newer one began, does not end the newer one's words", () => {
  const { streams } = setup();
  streams.started("t", "u1");
  streams.started("t", "u2");
  streams.words("t", "Second");
  streams.settled("t", "u1");
  streams.words("t", " turn");
  streams.lapsed("t");
  assert.equal(streams.read("t"), "Second turn");
  // its own end does
  streams.settled("t", "u2");
  streams.words("t", " late");
  assert.equal(streams.read("t"), "Second turn");
});

test("a stream that comes back without what it missed drops the half-said reply", () => {
  // The turn ended while the line was down. The reload brings the
  // finished reply, but the partial from before stayed under it, and the
  // next turn's words were added to it.
  const h = setup();
  h.show("t");
  h.streams.started("t", "u1");
  h.streams.words("t", "Half a rep");
  h.streams.settled("gone", "u9");
  h.streams.restarted();
  assert.equal(h.streams.read("t"), undefined);
  assert.deepEqual(h.told.t, [undefined]);
  h.streams.words("t", "Next");
  assert.equal(h.streams.read("t"), "Next");
  // and nothing is still taken for ended
  h.streams.words("gone", "Back");
  assert.equal(h.streams.read("gone"), "Back");
});

test("a conversation no longer shown is told nothing more", () => {
  const h = setup();
  const leave = h.show("t");
  h.streams.words("t", "one ");
  leave();
  h.frame();
  h.streams.words("t", "two");
  assert.equal(h.waiting(), 0);
  assert.deepEqual(h.told.t, []);
  // opened again, it reads everything said meanwhile
  assert.equal(h.streams.read("t"), "one two");
});
