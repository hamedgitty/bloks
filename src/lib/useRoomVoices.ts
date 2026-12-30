// Who in a room has words to read as they arrive, and those words.
//
// A room can have several members writing at once, and drawing the whole
// room again for each word of each of them is most of what a busy room
// cost (GitHub 618). So the room asks only who is writing, which changes
// when somebody starts or lands a message, and each member's words are
// read by the one row that shows them (useVoiceWords).
//
// The stream is kept per lane, and a lane says which room its turn speaks
// in while it runs; the part that already landed in the room is cut off
// the front (roomVoices.ts, unsaid). Where each lane was cut is kept here
// between readings.
import { useCallback, useRef, useSyncExternalStore } from "react";
import { streams } from "@/state/streams";
import { unsaid, type StreamMark } from "./roomVoices";

export interface VoiceLane {
  botId: string;
  lane: string;
}

export interface RoomVoices {
  /** The members with something to read, in the order they were given. */
  speaking: VoiceLane[];
  /** What one of them is saying that the room does not have yet. */
  wordsOf: (voice: VoiceLane) => string;
}

/** `lastWords` is a member's newest message in the room. */
export function useRoomVoices(
  lanes: readonly VoiceLane[],
  lastWords: (botId: string) => { id: string; text: string } | undefined,
): RoomVoices {
  const marks = useRef(new Map<string, StreamMark>());
  for (const lane of [...marks.current.keys()]) if (!lanes.some((v) => v.lane === lane)) marks.current.delete(lane);
  const wordsOf = ({ botId, lane }: VoiceLane) => {
    const stream = streams.read(lane);
    if (!stream) {
      marks.current.delete(lane);
      return "";
    }
    const next = unsaid(stream, lastWords(botId), marks.current.get(lane));
    marks.current.set(lane, next.mark);
    return next.text;
  };
  const ids = lanes.map((v) => v.lane).join(" ");
  const subscribe = useCallback(
    (listener: () => void) => {
      const stops = ids ? ids.split(" ").map((lane) => streams.subscribe(lane, listener)) : [];
      return () => stops.forEach((stop) => stop());
    },
    [ids],
  );
  const who = useSyncExternalStore(subscribe, () =>
    lanes
      .filter((v) => wordsOf(v))
      .map((v) => v.lane)
      .join(" "),
  );
  const writing = new Set(who.split(" "));
  return { speaking: lanes.filter((v) => writing.has(v.lane)), wordsOf };
}

/** One member's words as they arrive. For the row that shows them, since
 * it is drawn again up to once a frame. */
export function useVoiceWords(voice: VoiceLane, wordsOf: RoomVoices["wordsOf"]): string {
  const subscribe = useCallback((listener: () => void) => streams.subscribe(voice.lane, listener), [voice.lane]);
  return useSyncExternalStore(subscribe, () => wordsOf(voice));
}
