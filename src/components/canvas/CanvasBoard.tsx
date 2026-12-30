// The drawing surface of a canvas: Excalidraw, kept in step with the
// server (server/canvases.ts). Loaded on its own, the first time a canvas
// is opened (CanvasView.tsx), so the app's own bundle carries none of it.
//
// What is on screen and what is kept meet in three places:
//
//   - Opening reads the scene and its pictures, and draws them.
//   - A change by the person is saved a moment after they stop, only what
//     changed, and tried again until it goes (src/lib/canvasSave.ts); the
//     server merges it element by element, so a save never takes away what
//     an agent added meanwhile.
//   - A change by anyone else (an agent's `bloks canvas add`, the person
//     in another window) arrives on the stream (src/lib/canvasEvents.ts):
//     the scene is read again and merged into what is drawn with
//     Excalidraw's own reconciliation, which keeps whatever the person is
//     in the middle of. It never joins their undo history: undo takes back
//     what they did, not what an agent did. An agent is seen doing it: its
//     cursor, in its own colour, goes over what it drew and then leaves.
//
// A canvas opens with all of it in view, or where it was last looked at
// from (src/lib/canvasPlace.ts).
//
// Pictures travel apart from the scene. One the person pastes or drops is
// kept beside the canvas as its bytes, once; one that arrives is read once
// and handed to Excalidraw.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CaptureUpdateAction,
  Excalidraw,
  FONT_FAMILY,
  Footer,
  MainMenu,
  THEME,
  convertToExcalidrawElements,
  reconcileElements,
  restoreElements,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFileData, BinaryFiles, Collaborator, DataURL, ExcalidrawImperativeAPI, SocketId } from "@excalidraw/excalidraw/types";
import { Maximize2 } from "@/components/icons";
import { api } from "@/state/store";
import { useTheme } from "@/lib/theme";
import { getLanguage, t } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";
import { useCanvasChange, type CanvasChange } from "@/lib/canvasEvents";
import { cursorId } from "@/lib/canvasCursor";
import { centred, boundsOf, fit, keepSpot, lastSpot, scrollTo, shows, spotOf, type Insets, type Surface } from "@/lib/canvasPlace";
import { CanvasSaver, LEAVING_MAX, type SaveState } from "@/lib/canvasSave";
import { DRAG_TYPE, readDragged, type DraggedFile } from "@/lib/library";
import { artifactHref, fileBase, viewerFor } from "@/lib/sharedFile";

/** The biggest picture a canvas keeps (MAX_FILE_BYTES in server/canvases.ts). */
const MAX_PICTURE = 10 * 1024 * 1024;
const PICTURE = /^image\/(png|jpeg|gif|webp|svg\+xml)$/;
/** A file card's fill: the grey the server gives an agent's file card
 * (NOTE_COLORS in server/canvases.ts), so a card looks the same whoever
 * put it there. It is ink on the drawing, which Excalidraw turns for its
 * dark mode itself, not one of the app's own colours. */
const CARD_FILL = "#e9ecef";

/** Excalidraw's own words, in the language the app speaks. */
const EXCALIDRAW_LANG: Record<string, string> = { en: "en", de: "de-DE", es: "es-ES", fr: "fr-FR", ja: "ja-JP", "pt-BR": "pt-BR", "zh-CN": "zh-CN" };

interface Scene {
  canvas: { id: string; name: string };
  elements: ExcalidrawElement[];
  appState: { viewBackgroundColor?: string };
  files: Record<string, { mimeType: string; created: number }>;
}

/** What the board can be asked to do from around it (CanvasView.tsx). */
export interface CanvasBoardHandle {
  /** A file from the Library, onto the canvas: where it was dropped, or
   * in the middle of what is in view. */
  addFile(file: DraggedFile, at?: { clientX: number; clientY: number }): Promise<void>;
  /** These things in view, by id; everything when none are named. */
  show(ids?: readonly string[]): void;
  /** A save that is not going, tried now. */
  retry(): void;
}

/** What the person has picked: the ids, words on a shape left to it, and
 * the words themselves, to say what a question is about. */
export interface Picked {
  ids: string[];
  words: string;
}

/** Whether merging a scene in made it any different from what is drawn. */
function differs(merged: readonly ExcalidrawElement[], drawn: readonly ExcalidrawElement[]): boolean {
  if (merged.length !== drawn.length) return true;
  const known = new Map(drawn.map((e) => [e.id, e] as const));
  return merged.some((e) => known.get(e.id)?.version !== e.version || known.get(e.id)?.versionNonce !== e.versionNonce);
}

/** The room Excalidraw's own controls and the ask bar take. */
const insetsFor = (width: number): Insets => (width < 730 ? { top: 72, right: 20, bottom: 128, left: 20 } : { top: 84, right: 40, bottom: 128, left: 40 });

/** How long an agent's cursor stays once it is done. */
const LINGER_MS = 5_000;

function pickedIn(elements: readonly ExcalidrawElement[], selected: Readonly<Record<string, true>>): Picked {
  const things = elements.filter((e) => selected[e.id] && !(e.type === "text" && e.containerId && selected[e.containerId]));
  const words = things.map((e) => {
    if (e.type === "text") return e.originalText || e.text;
    const label = elements.find((o) => o.type === "text" && o.containerId === e.id);
    return label && label.type === "text" ? label.originalText || label.text : "";
  });
  return { ids: things.map((e) => e.id), words: words.map((w) => w.replace(/\s+/g, " ").trim()).filter(Boolean).join(", ") };
}

function dataUrlOf(blob: Blob): Promise<DataURL> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as DataURL);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}

/** A data URL's bytes, read by hand: the page may not fetch data: URLs. */
function bytesOf(dataURL: string): Uint8Array {
  const comma = dataURL.indexOf(",");
  const binary = atob(dataURL.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

async function sha1(bytes: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-1", bytes);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function pictureSize(dataURL: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const image = new Image();
    image.onload = () => resolve({ width: image.naturalWidth || 400, height: image.naturalHeight || 300 });
    image.onerror = () => resolve({ width: 400, height: 300 });
    image.src = dataURL;
  });
}

/** Excalidraw's typefaces by the number an element names each with. */
const FACES = new Map(Object.entries(FONT_FAMILY).map(([name, n]) => [n as number, name] as const));

/**
 * The typefaces a scene's words are in, fetched for the letters they use.
 * Words are measured as they are drawn, and measured before their face has
 * arrived they are measured in another one, too narrow, and lose their
 * first and last letters. Excalidraw names its faces to the page only once
 * it is on screen, and a face the page has not heard of loads as nothing at
 * all, so that is waited for first. Never for long: a face that does not
 * come is drawn in the one there is.
 */
async function facesFor(elements: readonly ExcalidrawElement[]): Promise<void> {
  const letters = new Map<string, Set<string>>();
  for (const e of elements) {
    if (e.type !== "text" || e.isDeleted) continue;
    const face = FACES.get(e.fontFamily) ?? "Excalifont";
    const seen = letters.get(face) ?? new Set<string>();
    for (const letter of e.text) seen.add(letter);
    letters.set(face, seen);
  }
  if (!letters.size) return;
  const until = performance.now() + 3_000;
  const known = (face: string) => [...document.fonts].some((f) => f.family.replace(/["']/g, "") === face);
  while (![...letters.keys()].every(known) && performance.now() < until) await new Promise((resolve) => setTimeout(resolve, 25));
  const loading = [...letters].map(([face, seen]) => document.fonts.load(`20px "${face}", Xiaolai`, [...seen].join("")));
  await Promise.race([Promise.allSettled(loading), new Promise((resolve) => setTimeout(resolve, Math.max(0, until - performance.now())))]);
}

/** A scene off the server, ready to draw: its words measured as they will
 * be drawn, and what is bound to what made sure of. */
const measured = (elements: readonly ExcalidrawElement[]) => centred(restoreElements(elements, null, { refreshDimensions: true, repairBindings: true }));

/** The pictures a scene names that the board does not have yet. */
async function loadFiles(canvasId: string, files: Scene["files"], have: (id: string) => boolean): Promise<BinaryFileData[]> {
  const wanted = Object.entries(files).filter(([id]) => !have(id));
  const loaded = await Promise.all(
    wanted.map(async ([id, meta]) => {
      try {
        const res = await fetch(`/api/canvases/${canvasId}/files/${encodeURIComponent(id)}`);
        if (!res.ok) return null;
        const dataURL = await dataUrlOf(await res.blob());
        return { id, mimeType: meta.mimeType, dataURL, created: meta.created } as BinaryFileData;
      } catch {
        return null;
      }
    }),
  );
  return loaded.filter((f): f is BinaryFileData => f !== null);
}

export default function CanvasBoard({
  canvasId,
  surface,
  onOpenFile,
  onSave,
  onPicked,
  onEmpty,
  onAgent,
  agentColor,
  handle,
}: {
  canvasId: string;
  /** Which of the app's two windows onto a board this is. */
  surface: Surface;
  /** Where the person's drawing is: kept, on its way, or not going. */
  onSave: (state: SaveState) => void;
  onPicked: (picked: Picked) => void;
  /** Whether there is nothing on the board. */
  onEmpty: (empty: boolean) => void;
  /** An agent changed the canvas, and it is on screen now. */
  onAgent: (change: CanvasChange) => void;
  /** An agent's own colour, for its cursor. */
  agentColor: (botId: string) => string | undefined;
  /** A file card on the canvas was opened: the file, in the app's viewer. */
  onOpenFile: (file: DraggedFile) => void;
  /** Filled once the board is ready, for the view around it. */
  handle?: React.MutableRefObject<CanvasBoardHandle | null>;
}) {
  const { resolvedTheme } = useTheme();
  const [initial, setInitial] = useState<{ elements: OrderedExcalidrawElement[]; appState: Partial<AppState>; files: BinaryFileData[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const board = useRef<ExcalidrawImperativeAPI | null>(null);
  const frame = useRef<HTMLDivElement | null>(null);
  const uploaded = useRef(new Set<string>());
  const saver = useRef<CanvasSaver<ExcalidrawElement> | null>(null);
  // the callbacks as they are now, for what outlives a render
  const said = useRef({ onSave, onPicked, onEmpty, onAgent, agentColor });
  said.current = { onSave, onPicked, onEmpty, onAgent, agentColor };
  // until the person takes hold of the board, it is kept fitted: a side
  // panel still sliding open is not the size it is about to be
  const settling = useRef(true);

  // opening: the scene, then its pictures, then the board
  useEffect(() => {
    let live = true;
    setInitial(null);
    setFailed(false);
    settling.current = true;
    const keeping = new CanvasSaver<ExcalidrawElement>(
      (body, leaving) => {
        const sent = JSON.stringify(body);
        return api(`/api/canvases/${canvasId}`, { method: "PUT", body: sent, ...(leaving && sent.length < LEAVING_MAX ? { keepalive: true } : {}) });
      },
      (state, error) => {
        said.current.onSave(state);
        if (state === "refused") toast.error(t("canvas.notSaved"), { id: `canvas-save:${canvasId}`, description: error?.message });
      },
    );
    saver.current = keeping;
    void (async () => {
      try {
        const scene: Scene = await api(`/api/canvases/${canvasId}`);
        const files = await loadFiles(canvasId, scene.files, () => false);
        if (!live) return;
        for (const id of Object.keys(scene.files)) uploaded.current.add(id);
        const elements = measured(scene.elements);
        keeping.heard(scene.elements, scene.appState.viewBackgroundColor ?? "#ffffff");
        said.current.onEmpty(!elements.some((e) => !e.isDeleted));
        const size = { width: frame.current?.clientWidth ?? 0, height: frame.current?.clientHeight ?? 0 };
        const spot = lastSpot(canvasId, surface);
        const back = spot && scrollTo(spot, size);
        const remembered = back && shows(back, size, elements);
        if (remembered) settling.current = false;
        const view = remembered ? back : fit(boundsOf(elements), size, insetsFor(size.width));
        setInitial({
          elements,
          appState: {
            ...(scene.appState.viewBackgroundColor ? { viewBackgroundColor: scene.appState.viewBackgroundColor } : {}),
            scrollX: view.scrollX,
            scrollY: view.scrollY,
            zoom: { value: view.zoom } as AppState["zoom"],
          },
          files,
        });
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
      keeping.close();
    };
  }, [canvasId, surface]);

  // what is waiting goes when the page does, and is tried again when the
  // connection comes back
  useEffect(() => {
    const leaving = () => saver.current?.flush(true);
    const online = () => saver.current?.retry();
    window.addEventListener("pagehide", leaving);
    window.addEventListener("online", online);
    return () => {
      window.removeEventListener("pagehide", leaving);
      window.removeEventListener("online", online);
    };
  }, []);

  const fitAll = useCallback((animate: boolean) => {
    const excalidraw = board.current;
    const at = frame.current;
    if (!excalidraw || !at) return;
    const elements = excalidraw.getSceneElements();
    const view = fit(boundsOf(elements), { width: at.clientWidth, height: at.clientHeight }, insetsFor(at.clientWidth));
    if (animate && elements.length) {
      excalidraw.scrollToContent(elements, { fitToViewport: true, viewportZoomFactor: 0.78, maxZoom: 1, animate: true, duration: 240 });
      return;
    }
    excalidraw.updateScene({ appState: { scrollX: view.scrollX, scrollY: view.scrollY, zoom: { value: view.zoom } as AppState["zoom"] }, captureUpdate: CaptureUpdateAction.NEVER });
  }, []);

  // fitted again while the space around it is still finding its size
  useEffect(() => {
    const at = frame.current;
    if (!initial || !at) return;
    const done = () => (settling.current = false);
    const timer = setTimeout(done, 900);
    const seen = new ResizeObserver(() => settling.current && fitAll(false));
    seen.observe(at);
    at.addEventListener("pointerdown", done, true);
    at.addEventListener("wheel", done, { capture: true, passive: true });
    return () => {
      clearTimeout(timer);
      seen.disconnect();
      at.removeEventListener("pointerdown", done, true);
      at.removeEventListener("wheel", done, true);
    };
  }, [initial, fitAll]);

  // Excalidraw brings its typefaces with it, so the words it opened with
  // are measured again once they are here
  useEffect(() => {
    if (!initial) return;
    let live = true;
    void facesFor(initial.elements).then(() => {
      const excalidraw = board.current;
      if (live && excalidraw) excalidraw.updateScene({ elements: measured(excalidraw.getSceneElementsIncludingDeleted()), captureUpdate: CaptureUpdateAction.NEVER });
    });
    return () => {
      live = false;
    };
  }, [initial]);

  // where it is looked at from, kept once it rests
  const resting = useRef<ReturnType<typeof setTimeout> | null>(null);
  const onScrollChange = useCallback(
    (scrollX: number, scrollY: number, zoom: { value: number }) => {
      if (resting.current) clearTimeout(resting.current);
      resting.current = setTimeout(() => {
        const at = frame.current;
        if (at && !settling.current) keepSpot(canvasId, surface, spotOf({ scrollX, scrollY, zoom: zoom.value }, { width: at.clientWidth, height: at.clientHeight }));
      }, 400);
    },
    [canvasId, surface],
  );
  useEffect(() => () => void (resting.current && clearTimeout(resting.current)), []);

  /** A picture the person put on the canvas, kept beside it once. */
  const upload = useCallback(
    async (file: BinaryFileData) => {
      if (uploaded.current.has(file.id)) return;
      uploaded.current.add(file.id);
      try {
        const bytes = bytesOf(file.dataURL);
        if (bytes.length > MAX_PICTURE || !PICTURE.test(file.mimeType)) throw new Error(t("canvas.pictureTooLarge"));
        const res = await fetch(`/api/canvases/${canvasId}/files/${encodeURIComponent(file.id)}?type=${encodeURIComponent(file.mimeType)}`, {
          method: "PUT",
          headers: { "content-type": "application/octet-stream" },
          body: bytes as unknown as BodyInit,
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? res.statusText);
      } catch (error) {
        uploaded.current.delete(file.id);
        toast.error(t("canvas.pictureNotKept"), { id: `canvas-file:${file.id}`, description: (error as Error).message });
      }
    },
    [canvasId],
  );

  const last = useRef({ picked: "", empty: false });
  const onChange = useCallback(
    (elements: readonly ExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
      for (const file of Object.values(files)) if (!uploaded.current.has(file.id)) void upload(file);
      saver.current?.note(elements, appState.viewBackgroundColor);
      const selected = Object.keys(appState.selectedElementIds).sort().join();
      if (selected !== last.current.picked) {
        last.current.picked = selected;
        said.current.onPicked(pickedIn(elements, appState.selectedElementIds));
      }
      // something being drawn counts: the starters are not in its way
      const empty = !appState.newElement && !elements.some((e) => !e.isDeleted);
      if (empty !== last.current.empty) {
        last.current.empty = empty;
        said.current.onEmpty(empty);
      }
    },
    [upload],
  );

  // ── agents at work on it ──
  const visitors = useRef(new Map<string, { at: Collaborator; timer: ReturnType<typeof setTimeout> | null }>());
  const drawVisitors = useCallback(() => {
    const collaborators = new Map([...visitors.current].map(([id, v]) => [id as SocketId, v.at] as const));
    board.current?.updateScene({ collaborators, captureUpdate: CaptureUpdateAction.NEVER });
  }, []);
  /** An agent's cursor over what it drew, one thing after another, then
   * gone. With less motion asked for, it is only where it ended. */
  const visit = useCallback(
    (botId: string, name: string, things: readonly ExcalidrawElement[]) => {
      const stops = things.filter((e) => !e.isDeleted && !(e.type === "text" && e.containerId)).slice(0, 40);
      if (!stops.length) return;
      const id = cursorId(botId, said.current.agentColor(botId));
      const was = visitors.current.get(botId);
      if (was?.timer) clearTimeout(was.timer);
      const still = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
      const every = Math.min(220, Math.max(45, 1600 / stops.length));
      const step = (n: number) => {
        const on = stops[n];
        const visitor = {
          at: {
            id,
            username: name,
            pointer: { x: on.x + on.width * 0.8, y: on.y + on.height * 0.8, tool: "pointer" as const },
            selectedElementIds: Object.fromEntries(stops.slice(0, n + 1).map((e) => [e.id, true as const])),
          },
          timer: setTimeout(
            () => {
              if (n + 1 < stops.length) return step(n + 1);
              visitors.current.delete(botId);
              drawVisitors();
            },
            n + 1 < stops.length ? every : LINGER_MS,
          ),
        };
        visitors.current.set(botId, visitor);
        drawVisitors();
      };
      step(still ? stops.length - 1 : 0);
    },
    [drawVisitors],
  );
  /** An agent's cursor goes with what it drew, when that is taken back. */
  const leave = useCallback(
    (elements: readonly ExcalidrawElement[]) => {
      const there = new Set(elements.filter((e) => !e.isDeleted).map((e) => e.id));
      for (const [botId, v] of visitors.current) {
        if (Object.keys(v.at.selectedElementIds ?? {}).some((id) => there.has(id))) continue;
        if (v.timer) clearTimeout(v.timer);
        visitors.current.delete(botId);
      }
      drawVisitors();
    },
    [drawVisitors],
  );
  useEffect(() => {
    const here = visitors.current;
    return () => {
      for (const v of here.values()) if (v.timer) clearTimeout(v.timer);
      here.clear();
    };
  }, []);

  // somebody else's change: read the scene again and fold it in
  const change = useCanvasChange(canvasId);
  const heard = useRef(0);
  useEffect(() => {
    if (!change || change.n === heard.current || !initial) return;
    heard.current = change.n;
    let live = true;
    void (async () => {
      const excalidraw = board.current;
      if (!excalidraw) return;
      try {
        const scene: Scene = await api(`/api/canvases/${canvasId}`);
        if (!live) return;
        const missing = await loadFiles(canvasId, scene.files, (id) => Boolean(excalidraw.getFiles()[id]));
        if (missing.length) excalidraw.addFiles(missing);
        for (const id of Object.keys(scene.files)) uploaded.current.add(id);
        await facesFor(scene.elements);
        if (!live) return;
        const remote = measured(scene.elements);
        const local = excalidraw.getSceneElementsIncludingDeleted();
        // what the server sent is the remote side, which Excalidraw marks by type
        const merged = reconcileElements(local, remote as unknown as Parameters<typeof reconcileElements>[1], excalidraw.getAppState());
        saver.current?.heard(scene.elements, scene.appState.viewBackgroundColor);
        const nothing = !local.some((e) => !e.isDeleted);
        const paper = scene.appState.viewBackgroundColor;
        const repainted = paper && paper !== excalidraw.getAppState().viewBackgroundColor ? { appState: { viewBackgroundColor: paper } } : {};
        if (differs(merged, local) || "appState" in repainted) excalidraw.updateScene({ elements: merged, ...repainted, captureUpdate: CaptureUpdateAction.NEVER });
        // the first things on an empty board are what there is to look at
        if (nothing && merged.some((e) => !e.isDeleted)) requestAnimationFrame(() => fitAll(false));
        if (change.botId) {
          const touched = [...change.added, ...change.edited];
          visit(change.botId, change.by, merged.filter((e) => touched.includes(e.id)));
          said.current.onAgent(change);
        } else if (visitors.current.size) leave(merged);
      } catch {
        // the next change reads it again
      }
    })();
    return () => {
      live = false;
    };
  }, [change, canvasId, initial, visit, leave, fitAll]);

  const addFile = useCallback(
    async (file: DraggedFile, at?: { clientX: number; clientY: number }) => {
      const excalidraw = board.current;
      if (!excalidraw) return;
      const appState = excalidraw.getAppState();
      const point = viewportCoordsToSceneCoords(
        at ?? { clientX: appState.offsetLeft + appState.width / 2, clientY: appState.offsetTop + appState.height / 2 },
        appState,
      );
      const artifact = { botId: file.botId, name: file.name };
      let made: ExcalidrawElement[];
      if (PICTURE.test(file.mime) && file.size <= MAX_PICTURE) {
        const res = await fetch(artifactHref(file.botId, file.name));
        if (!res.ok) throw new Error(t("canvas.fileGone"));
        const blob = await res.blob();
        const id = await sha1(await blob.arrayBuffer());
        const dataURL = await dataUrlOf(blob);
        const size = await pictureSize(dataURL);
        const scale = Math.min(1, 480 / Math.max(size.width, size.height, 1));
        const width = size.width * scale;
        const height = size.height * scale;
        excalidraw.addFiles([{ id, mimeType: file.mime, dataURL, created: Date.now() } as BinaryFileData]);
        made = convertToExcalidrawElements([{ type: "image", fileId: id as BinaryFileData["id"], x: point.x - width / 2, y: point.y - height / 2, width, height }]).map((e) => ({ ...e, customData: { artifact } }));
      } else {
        made = convertToExcalidrawElements([
          {
            type: "rectangle",
            x: point.x - 140,
            y: point.y - 45,
            width: 280,
            height: 90,
            backgroundColor: CARD_FILL,
            fillStyle: "solid",
            strokeWidth: 1,
            roundness: { type: 3 },
            label: { text: `${fileBase(file.name)}\n${kindWords(file)}` },
          },
        ]).map((e) => (e.type === "rectangle" ? { ...e, link: artifactHref(file.botId, file.name), customData: { artifact } } : e));
      }
      excalidraw.updateScene({ elements: [...excalidraw.getSceneElementsIncludingDeleted(), ...made], captureUpdate: CaptureUpdateAction.IMMEDIATELY });
    },
    [],
  );

  useEffect(() => {
    if (!handle) return;
    handle.current = {
      addFile,
      show: (ids) => {
        const elements = board.current?.getSceneElements() ?? [];
        const named = ids?.length ? elements.filter((e) => ids.includes(e.id)) : [];
        settling.current = false;
        if (named.length) board.current?.scrollToContent(named, { fitToViewport: true, viewportZoomFactor: 0.6, maxZoom: 1, animate: true, duration: 320 });
        else fitAll(true);
      },
      retry: () => saver.current?.retry(),
    };
    return () => {
      handle.current = null;
    };
  }, [handle, addFile, fitAll]);

  // a file dragged from the Library: taken here, before Excalidraw reads
  // the drop as a file from the desktop
  const onDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes(DRAG_TYPE)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
  };
  const onDrop = (e: React.DragEvent) => {
    const dragged = e.dataTransfer.types.includes(DRAG_TYPE) ? readDragged(e.dataTransfer.getData(DRAG_TYPE)) : null;
    if (!dragged) return;
    e.preventDefault();
    e.stopPropagation();
    void addFile(dragged, { clientX: e.clientX, clientY: e.clientY }).catch((error: Error) => toast.error(error.message));
  };

  // a card's link to one of the agents' files opens it in the app
  const onLinkOpen = useCallback(
    (element: ExcalidrawElement, event: CustomEvent<{ nativeEvent: MouseEvent | React.PointerEvent<HTMLCanvasElement> }>) => {
      const artifact = element.customData?.artifact as { botId?: string; name?: string } | undefined;
      if (!artifact?.botId || !artifact.name) return;
      event.preventDefault();
      onOpenFile({ botId: artifact.botId, name: artifact.name, mime: "", size: 0 });
    },
    [onOpenFile],
  );

  const langCode = useMemo(() => EXCALIDRAW_LANG[getLanguage()] ?? "en", []);

  if (failed) {
    return <div className="flex h-full items-center justify-center p-6 text-center text-body text-muted-foreground">{t("canvas.couldNotOpen")}</div>;
  }
  return (
    <div ref={frame} className="bloks-canvas h-full w-full" onDragOverCapture={onDragOver} onDropCapture={onDrop}>
      {!initial ? <div className="h-full w-full animate-pulse bg-muted/40" aria-busy="true" aria-label={t("canvas.opening")} /> : <Excalidraw
        key={canvasId}
        excalidrawAPI={(found) => {
          board.current = found;
        }}
        initialData={{ elements: initial.elements, appState: initial.appState, files: Object.fromEntries(initial.files.map((f) => [f.id, f])) }}
        onChange={onChange}
        onScrollChange={onScrollChange}
        onLinkOpen={onLinkOpen}
        theme={resolvedTheme === "dark" ? THEME.DARK : THEME.LIGHT}
        langCode={langCode}
        UIOptions={{
          canvasActions: { loadScene: false, saveToActiveFile: false, toggleTheme: null, export: { saveFileToDisk: true }, saveAsImage: true, clearCanvas: true, changeViewBackgroundColor: true },
          tools: { image: true },
        }}
      >
        {/* the app's own menu: what a board here can do, and none of
            Excalidraw's links out to its own site */}
        <MainMenu>
          <MainMenu.DefaultItems.SaveAsImage />
          <MainMenu.DefaultItems.Export />
          <MainMenu.DefaultItems.SearchMenu />
          <MainMenu.DefaultItems.Help />
          <MainMenu.DefaultItems.ClearCanvas />
          <MainMenu.Separator />
          <MainMenu.DefaultItems.ChangeCanvasBackground />
        </MainMenu>
        <Footer>
          <button type="button" className="bloks-canvas-fit" onClick={() => fitAll(true)} title={t("canvas.fit")} aria-label={t("canvas.fit")}>
            <Maximize2 size={15} />
          </button>
        </Footer>
      </Excalidraw>}
    </div>
  );
}

/** A file's kind and size, under its name on a card. */
function kindWords(file: DraggedFile): string {
  const viewer = viewerFor(file.mime, file.name);
  const ext = file.name.split(".").pop()?.toUpperCase() ?? "";
  const kind = viewer === "pdf" ? "PDF" : ext.length > 0 && ext.length <= 5 ? ext : t("canvas.file");
  if (!file.size) return kind;
  const size = file.size < 1024 * 1024 ? t("artifacts.size.kb", { n: Math.max(1, Math.round(file.size / 1024)) }) : t("artifacts.size.mb", { n: (file.size / 1024 / 1024).toFixed(1) });
  return `${kind} · ${size}`;
}
