// Dictation by recording (#558): the microphone kept open until Stop,
// the recording written down by whoever hears for the workspace, and the
// words added to the draft, never sent. Driven here with a microphone and
// a hearer of our own, so nothing records and nothing leaves the machine.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { ClipDictation, addHeard, clock, type ClipHandlers, type ClipMicrophone, type ClipPhase } from "../src/lib/dictation.ts";

/** Lets every answer already given land. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** A microphone that hands over `said` at Stop, or nothing when it is null. */
class FakeMic implements ClipMicrophone {
  started = false;
  stopped = false;
  released = false;
  said: Blob | null;
  readonly handlers: ClipHandlers;
  constructor(handlers: ClipHandlers, said: Blob | null) {
    this.handlers = handlers;
    this.said = said;
  }
  start() {
    this.started = true;
  }
  finish() {
    if (this.said) this.handlers.onClip(this.said);
    return Promise.resolve();
  }
  stop() {
    this.stopped = true;
  }
  release() {
    this.released = true;
  }
}

/** A hearer whose answers the test gives, one call at a time. */
function fakeHearer() {
  const calls: Array<{ clip: Blob; resolve: (text: string) => void; reject: (error: unknown) => void }> = [];
  return {
    calls,
    transcribe: (clip: Blob) => new Promise<string>((resolve, reject) => calls.push({ clip, resolve, reject })),
  };
}

function setup({ said = new Blob(["speech"], { type: "audio/webm" }) as Blob | null, refuse = null as unknown } = {}) {
  const hearer = fakeHearer();
  const mics: FakeMic[] = [];
  const phases: ClipPhase[] = [];
  const heard: string[] = [];
  const levels: number[] = [];
  const dictation = new ClipDictation(
    {
      open: (handlers) => {
        if (refuse) return Promise.reject(refuse);
        const mic = new FakeMic(handlers, said);
        mics.push(mic);
        return Promise.resolve(mic);
      },
      transcribe: hearer.transcribe,
      now: () => 1_000,
    },
    { changed: (phase) => phases.push(phase), level: (level) => levels.push(level), heard: (words) => heard.push(words) },
  );
  return { dictation, hearer, mics, phases, heard, levels };
}

describe("dictation by recording", () => {
  test("Stop sends the recording, and the words come back to be added to the draft, never sent", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    assert.deepEqual(s.dictation.phase, { phase: "recording", since: 1_000 });
    assert.equal(s.mics[0].started, true);
    s.mics[0].handlers.onLevel(0.4);
    assert.deepEqual(s.levels, [0.4], "the meter moves while it records");

    s.dictation.stop();
    assert.equal(s.dictation.phase.phase, "writing");
    assert.equal(s.hearer.calls.length, 1);
    assert.equal(s.mics[0].released, true, "the microphone is let go of once the recording is in hand");
    s.hearer.calls[0].resolve("  привет, hello there  ");
    await settle();
    assert.deepEqual(s.heard, ["привет, hello there"]);
    assert.deepEqual(s.dictation.phase, { phase: "idle" });
  });

  test("a failure keeps the recording, and Try again sends the very same one, not a new one", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    s.dictation.stop();
    const first = s.hearer.calls[0];
    first.reject({ trouble: { code: "server", message: "OpenAI did not accept the key. Paste a new one in Settings, Voices." } });
    await settle();
    assert.deepEqual(s.dictation.phase, {
      phase: "failed",
      trouble: { code: "server", message: "OpenAI did not accept the key. Paste a new one in Settings, Voices." },
      kept: true,
    });
    assert.deepEqual(s.heard, []);

    s.dictation.retry();
    assert.equal(s.dictation.phase.phase, "writing");
    assert.equal(s.hearer.calls.length, 2);
    assert.equal(s.hearer.calls[1].clip, first.clip, "the person does not have to say it twice");
    assert.equal(s.mics.length, 1, "and the microphone is not opened again");
    s.hearer.calls[1].resolve("said once");
    await settle();
    assert.deepEqual(s.heard, ["said once"]);
  });

  test("an error with no words of its own still says what it was", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    s.dictation.stop();
    s.hearer.calls[0].reject(new Error("Failed to fetch"));
    await settle();
    assert.deepEqual(s.dictation.phase, { phase: "failed", trouble: { code: "server", message: "Failed to fetch" }, kept: true });
  });

  test("a limit reached ends the recording by itself, and what there is is written down", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    // the recorder cut it at two minutes, or at what the server takes
    const clip = new Blob(["two minutes"], { type: "audio/webm" });
    s.mics[0].handlers.onClip(clip);
    assert.equal(s.dictation.phase.phase, "writing");
    assert.equal(s.hearer.calls[0].clip, clip);
    s.hearer.calls[0].resolve("all of it");
    await settle();
    assert.deepEqual(s.heard, ["all of it"]);
  });

  test("Cancel throws the recording away, and words that come back after it are not added", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    s.dictation.cancel();
    assert.equal(s.mics[0].stopped, true);
    assert.equal(s.mics[0].released, true);
    assert.equal(s.hearer.calls.length, 0, "nothing recorded is sent");
    assert.deepEqual(s.dictation.phase, { phase: "idle" });

    s.dictation.start();
    await settle();
    s.dictation.stop();
    s.dictation.cancel();
    s.hearer.calls[0].resolve("too late");
    await settle();
    assert.deepEqual(s.heard, [], "a draft is never written into after Cancel");
    assert.deepEqual(s.dictation.phase, { phase: "idle" });
  });

  test("a failed recording is dismissed by Cancel, and a new recording lets go of it", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    s.dictation.stop();
    s.hearer.calls[0].reject(new Error("502"));
    await settle();
    s.dictation.start();
    await settle();
    assert.equal(s.dictation.phase.phase, "recording");
    s.dictation.retry();
    assert.equal(s.hearer.calls.length, 1, "nothing old to try again once a new one began");
  });

  test("with no speech in it, nothing is sent and nothing is kept to try again", async () => {
    const s = setup({ said: null });
    s.dictation.start();
    await settle();
    s.dictation.stop();
    await settle();
    assert.deepEqual(s.dictation.phase, { phase: "failed", trouble: { code: "silent" }, kept: false });
    assert.equal(s.hearer.calls.length, 0);

    // and two minutes of silence end it the same way
    const quiet = setup();
    quiet.dictation.start();
    await settle();
    quiet.mics[0].handlers.onSilence();
    assert.deepEqual(quiet.dictation.phase, { phase: "failed", trouble: { code: "silent" }, kept: false });
    assert.equal(quiet.mics[0].released, true);
  });

  test("a hearer that hears nothing is said as such, not as words added", async () => {
    const s = setup();
    s.dictation.start();
    await settle();
    s.dictation.stop();
    s.hearer.calls[0].resolve("   ");
    await settle();
    assert.deepEqual(s.heard, []);
    assert.deepEqual(s.dictation.phase, { phase: "failed", trouble: { code: "silent" }, kept: false });
  });

  test("a microphone refused says why, and a second tap while one opens is not a second recording", async () => {
    const s = setup({ refuse: { trouble: { code: "mic-denied" } } });
    s.dictation.start();
    s.dictation.start();
    await settle();
    assert.deepEqual(s.dictation.phase, { phase: "failed", trouble: { code: "mic-denied" }, kept: false });
    assert.equal(s.mics.length, 0);
  });

  test("Stop pressed before the microphone has opened lets it go the moment it does", async () => {
    const s = setup();
    s.dictation.start();
    s.dictation.stop();
    await settle();
    assert.deepEqual(s.dictation.phase, { phase: "idle" });
    assert.equal(s.mics[0].released, true);
    assert.equal(s.mics[0].started, false, "it never records");
  });
});

describe("the words, into the draft", () => {
  test("added after what was typed, with one space between, and never replacing it", () => {
    assert.equal(addHeard("", "hello"), "hello");
    assert.equal(addHeard("Dear Sam,", "thanks for the notes"), "Dear Sam, thanks for the notes");
    assert.equal(addHeard("Dear Sam,\n", "thanks"), "Dear Sam,\nthanks");
    assert.equal(addHeard("ends in a space ", "more"), "ends in a space more");
    assert.equal(addHeard("   ", "words"), "words");
    assert.equal(addHeard("kept as it is", "   "), "kept as it is");
  });

  test("time recorded reads as a clock", () => {
    assert.equal(clock(0), "0:00");
    assert.equal(clock(7_400), "0:07");
    assert.equal(clock(102_000), "1:42");
    assert.equal(clock(120_000), "2:00");
    assert.equal(clock(-50), "0:00");
  });
});
