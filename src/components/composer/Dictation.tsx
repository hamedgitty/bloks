// Dictation for a message box, an agent's or a room's: speech into the
// words, never sent by them. Dictation is only typing by voice, so it
// works the same in every box: what is heard is a draft to edit.
//
// Two ways to hear (src/lib/hearing.ts pickDictation). The Mac's own
// recognizer, through the native helper, writes as you speak. Anywhere
// else, or where the person chose it in Settings, Voices, the microphone
// is recorded until Stop and whoever hears for the workspace writes it
// down (src/lib/dictation.ts). That is how a browser gets dictation at
// all, and how a language the Mac does not hear gets it in the app.
import { useEffect, useRef, useState } from "react";
import { Mic } from "@/components/icons";
import { RANK, TrayButton, type Notice } from "@/components/composer/Tray";
import { ClipDictation, addHeard, clock, type ClipPhase } from "@/lib/dictation";
import { DICTATION_PAUSES } from "@/lib/hearing";
import { troubleText, useDictationWay } from "@/lib/hearingWords";
import { t, type MessageKey } from "@/lib/i18n";
import { dictationMicrophone, transcribeClip } from "@/lib/listen";
import { useStore } from "@/state/store";

/** What the helper's error words mean to a person. */
const SPEECH_TROUBLE: Record<string, MessageKey> = {
  "speech-not-authorized": "dictation.speech.notAuthorized",
  "recognizer-unavailable": "dictation.speech.recognizerUnavailable",
  "mic-failed": "dictation.speech.micFailed",
  "recognition-error": "dictation.speech.recognitionError",
};

/**
 * Five bars that move with your voice. A recording state that shows only
 * a red dot cannot distinguish "listening" from "deaf", which is exactly
 * the doubt somebody has when nothing appears in the field.
 */
export function VoiceMeter({ level }: { level: number }) {
  const bars = [0.45, 0.75, 1, 0.75, 0.45];
  return (
    <span className="flex h-[17px] items-center gap-[2px]" aria-hidden>
      {bars.map((weight, i) => (
        <span
          key={i}
          // a full bar scaled, so each tick moves a layer rather than
          // laying the row out again
          className="h-[15px] w-[2px] rounded-full bg-current transition-transform duration-100 ease-out"
          style={{ transform: `scaleY(${Math.max(3, Math.min(15, 3 + level * weight * 22)) / 15})` }}
        />
      ))}
    </span>
  );
}

/**
 * Listening, and what it heard. `text` is what is in the box, so speech is
 * added to what was typed rather than replacing it; `onText` is each new
 * reading of the whole. `off` stops it, for a box that can no longer
 * send: a recording stopped that way is still written down, since the
 * box is still there to hold the words.
 */
export function useDictation(text: string, onText: (next: string) => void, off = false) {
  const { dispatch } = useStore();
  const way = useDictationWay();
  /** The Mac's recognizer is listening. */
  const [recording, setRecording] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** A standing denial: macOS will not ask again, so the pane is offered. */
  const [denied, setDenied] = useState(false);
  const [pane, setPane] = useState<"mic" | "speech">("mic");
  /** Nothing here can hear, so the notice offers Settings, Voices. */
  const [nobody, setNobody] = useState(false);
  /** Loudness right now, 0 to 1, from whichever microphone is on. */
  const [level, setLevel] = useState(0);
  const base = useRef("");
  const write = useRef(onText);
  write.current = onText;
  // the box as it is when a recording's words come back, which can be a
  // while after Stop, and after more typing
  const current = useRef(text);
  current.current = text;

  const [clipPhase, setClipPhase] = useState<ClipPhase>({ phase: "idle" });
  const clips = useRef<ClipDictation | null>(null);
  clips.current ??= new ClipDictation(
    { open: dictationMicrophone, transcribe: transcribeClip },
    {
      changed: (phase) => {
        setClipPhase(phase);
        if (phase.phase !== "recording") setLevel(0);
      },
      level: setLevel,
      heard: (words) => write.current(addHeard(current.current, words)),
    },
  );
  const clip = clips.current;
  const clipOn = clipPhase.phase === "opening" || clipPhase.phase === "recording";

  // a box that goes away takes its microphone, and its recording, with it
  useEffect(() => () => clips.current?.cancel(), []);

  // the clock beside a recording
  const [now, setNow] = useState(() => Date.now());
  const since = clipPhase.phase === "recording" ? clipPhase.since : null;
  useEffect(() => {
    if (since === null) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(timer);
  }, [since]);

  useEffect(() => {
    if (!recording) return;
    const bridge = window.bloks;
    if (!bridge) {
      setRecording(false);
      return;
    }
    setError(null);
    const offTranscript = bridge.onSpeechTranscript((line) => {
      // The helper speaks three kinds of line on one channel. Reading only
      // the transcript threw its errors away: a missing Speech Recognition
      // grant arrived, was dropped, and the button looked broken.
      if (typeof line.level === "number") {
        setLevel(Math.max(0, Math.min(1, line.level)));
        return;
      }
      if (typeof line.error === "string") {
        setRecording(false);
        setError(t(SPEECH_TROUBLE[line.error] ?? "dictation.speech.stoppedUnexpectedly"));
        setPane(line.error === "speech-not-authorized" ? "speech" : "mic");
        return;
      }
      if (typeof line.text === "string") write.current(base.current ? `${base.current} ${line.text}` : line.text);
    });
    const offEnd = bridge.onSpeechEnd(({ code }) => {
      setRecording(false);
      setLevel(0);
      // only if nothing more specific already explained itself
      if (code === 1) {
        setError((current) => current ?? t("dictation.speech.allowInSettings"));
      }
    });
    void bridge.speechStart();
    return () => {
      offTranscript();
      offEnd();
      void bridge.speechStop();
    };
  }, [recording]);

  // the microphone goes with the box, never on without it
  useEffect(() => {
    if (!off) return;
    if (recording) setRecording(false);
    if (clipOn) clips.current?.stop();
  }, [off, recording, clipOn]);

  const stop = () => {
    if (clip.recording) clip.stop();
    else setRecording(false);
  };

  /**
   * Dictation is worthless if the button silently does nothing, which is
   * exactly what a missing microphone grant looked like: macOS refuses,
   * the helper never starts, and the icon just sits there. So the grant
   * is settled before the Mac listens. A first refusal is macOS's to ask;
   * a standing denial it will never ask about again, so that case offers
   * the Settings pane instead of a dead end. A recording settles it as
   * the microphone opens (src/lib/listen.ts openMicrophone).
   */
  const toggle = async () => {
    if (clip.recording) return clip.stop();
    if (recording) return setRecording(false);
    // still being written down: a second tap is not a second recording
    if (clipPhase.phase === "writing") return;
    setError(null);
    setDenied(false);
    setNobody(false);
    if (way.kind === "none") {
      setNobody(true);
      return setError(t("dictation.speech.needsDesktop"));
    }
    if (way.kind === "server") return clip.start();
    const bridge = window.bloks;
    if (!bridge) return;
    const status = await bridge.permStatus().catch(() => null);
    let mic = status?.mic ?? "unknown";
    if (mic === "not-determined") mic = (await bridge.permRequestMic().catch(() => false)) ? "granted" : "denied";
    if (mic === "denied" || mic === "restricted") {
      setDenied(true);
      setError(t("dictation.speech.noMicAccess"));
      return;
    }
    base.current = text.trim();
    setRecording(true);
  };

  const notice = clipNotice(clipPhase, clip, now) ?? errorNotice();

  function errorNotice(): Notice | null {
    if (!error) return null;
    return {
      id: "speech",
      tone: "warn",
      rank: RANK.feedback,
      icon: <Mic size={14} />,
      title: error,
      actions: nobody ? (
        <TrayButton onClick={() => dispatch({ type: "toggleAppSettings", open: true, page: "voices" })}>{t("dictation.setUpHearing")}</TrayButton>
      ) : (
        (denied || pane === "speech") && (
          <TrayButton onClick={() => void window.bloks?.permOpenSettings(pane)}>{t("dictation.openSettings")}</TrayButton>
        )
      ),
      onDismiss: () => {
        setError(null);
        setNobody(false);
      },
    };
  }

  return { recording: recording || clipOn, level, toggle, stop, notice };
}

/** What a recording says above the box: how long it has run and how to
 * end it, that it is being written down, or why it was not, with the
 * recording kept to try again. */
function clipNotice(phase: ClipPhase, clip: ClipDictation, now: number): Notice | null {
  const icon = <Mic size={14} />;
  if (phase.phase === "opening" || phase.phase === "recording") {
    return {
      id: "speech",
      tone: "info",
      rank: RANK.feedback,
      icon,
      title: t("dictation.recording", { time: clock(phase.phase === "recording" ? now - phase.since : 0) }),
      detail: t("dictation.recordingLimit", { limit: clock(DICTATION_PAUSES.maxMs) }),
      actions: (
        <>
          <TrayButton onClick={() => clip.cancel()}>{t("common.cancel")}</TrayButton>
          <TrayButton strong onClick={() => clip.stop()}>
            {t("common.stop")}
          </TrayButton>
        </>
      ),
    };
  }
  if (phase.phase === "writing") {
    return {
      id: "speech",
      tone: "info",
      rank: RANK.feedback,
      icon,
      title: t("dictation.writing"),
      actions: <TrayButton onClick={() => clip.cancel()}>{t("common.cancel")}</TrayButton>,
    };
  }
  if (phase.phase === "failed") {
    const { trouble, kept } = phase;
    return {
      id: "speech",
      tone: "warn",
      rank: RANK.feedback,
      icon,
      title: troubleText(trouble),
      detail: kept ? t("dictation.keptToRetry") : undefined,
      actions: (
        <>
          {trouble.code === "mic-denied" && window.bloks?.permOpenSettings && (
            <TrayButton onClick={() => void window.bloks?.permOpenSettings("mic")}>{t("dictation.openSettings")}</TrayButton>
          )}
          {kept && (
            <TrayButton strong onClick={() => clip.retry()}>
              {t("common.tryAgain")}
            </TrayButton>
          )}
        </>
      ),
      onDismiss: () => clip.cancel(),
      dismissLabel: kept ? t("dictation.discard") : undefined,
    };
  }
  return null;
}
