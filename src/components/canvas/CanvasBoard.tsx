// The drawing surface of a canvas: Excalidraw, kept in step with the
// server (server/canvases.ts). Loaded on its own, the first time a canvas
// is opened (CanvasView.tsx), so the app's own bundle carries none of it.
//
// What is on screen and what is kept meet in three places:
//
//   - Opening reads the scene and its pictures, and draws them.
//   - A change by the person is saved a moment after they stop, the whole
//     scene each time; the server merges it element by element, so a save
//     never takes away what an agent added meanwhile.
//   - A change by anyone else (an agent's `bloks canvas add`, the person
//     in another window) arrives on the stream (src/lib/canvasEvents.ts):
//     the scene is read again and merged into what is drawn with
//     Excalidraw's own reconciliation, which keeps whatever the person is
//     in the middle of. It never joins their undo history: undo takes back
//     what they did, not what an agent did.
//
// Pictures travel apart from the scene. One the person pastes or drops is
// kept beside the canvas as its bytes, once; one that arrives is read once
// and handed to Excalidraw.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CaptureUpdateAction,
  Excalidraw,
  MainMenu,
  THEME,
  WelcomeScreen,
  convertToExcalidrawElements,
  reconcileElements,
  restoreElements,
  viewportCoordsToSceneCoords,
} from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import type { ExcalidrawElement, OrderedExcalidrawElement } from "@excalidraw/excalidraw/element/types";
import type { AppState, BinaryFileData, BinaryFiles, DataURL, ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { api } from "@/state/store";
import { useTheme } from "@/lib/theme";
import { getLanguage, t } from "@/lib/i18n";
import { toast } from "@/components/ui/toast";
import { useCanvasChange } from "@/lib/canvasEvents";
import { DRAG_TYPE, readDragged, type DraggedFile } from "@/lib/library";
import { artifactHref, fileBase, viewerFor } from "@/lib/sharedFile";

/** How long after the last change a save goes. */
const SAVE_MS = 700;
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
}

const versions = (elements: readonly ExcalidrawElement[]) => new Map(elements.map((e) => [e.id, e.version] as const));

/** Whether a scene has anything the last known copy of it does not. */
function differs(elements: readonly ExcalidrawElement[], known: Map<string, number>): boolean {
  if (elements.length !== known.size) return true;
  return elements.some((e) => known.get(e.id) !== e.version);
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
  onOpenFile,
  handle,
}: {
  canvasId: string;
  /** A file card on the canvas was opened: the file, in the app's viewer. */
  onOpenFile: (file: DraggedFile) => void;
  /** Filled once the board is ready, for the view around it. */
  handle?: React.MutableRefObject<CanvasBoardHandle | null>;
}) {
  const { resolvedTheme } = useTheme();
  const [initial, setInitial] = useState<{ elements: OrderedExcalidrawElement[]; appState: Partial<AppState>; files: BinaryFileData[] } | null>(null);
  const [failed, setFailed] = useState(false);
  const board = useRef<ExcalidrawImperativeAPI | null>(null);
  // the scene as the server last had it, by element id and version
  const known = useRef(new Map<string, number>());
  const uploaded = useRef(new Set<string>());
  const saving = useRef<{ timer: ReturnType<typeof setTimeout> | null; running: boolean; again: boolean }>({ timer: null, running: false, again: false });
  const background = useRef<string | undefined>(undefined);

  // opening: the scene, then its pictures, then the board
  useEffect(() => {
    let live = true;
    setInitial(null);
    setFailed(false);
    void (async () => {
      try {
        const scene: Scene = await api(`/api/canvases/${canvasId}`);
        const files = await loadFiles(canvasId, scene.files, () => false);
        if (!live) return;
        for (const id of Object.keys(scene.files)) uploaded.current.add(id);
        const elements = restoreElements(scene.elements, null, { refreshDimensions: true, repairBindings: true });
        known.current = versions(scene.elements);
        background.current = scene.appState.viewBackgroundColor;
        setInitial({ elements, appState: scene.appState.viewBackgroundColor ? { viewBackgroundColor: scene.appState.viewBackgroundColor } : {}, files });
      } catch {
        if (live) setFailed(true);
      }
    })();
    return () => {
      live = false;
    };
  }, [canvasId]);

  const save = useCallback(async () => {
    const state = saving.current;
    const excalidraw = board.current;
    if (!excalidraw) return;
    if (state.running) {
      state.again = true;
      return;
    }
    state.running = true;
    try {
      const elements = excalidraw.getSceneElementsIncludingDeleted();
      const viewBackgroundColor = excalidraw.getAppState().viewBackgroundColor;
      await api(`/api/canvases/${canvasId}`, { method: "PUT", body: JSON.stringify({ elements, appState: { viewBackgroundColor } }) });
      for (const e of elements) known.current.set(e.id, Math.max(known.current.get(e.id) ?? 0, e.version));
      background.current = viewBackgroundColor;
    } catch (error) {
      toast.error(t("canvas.notSaved"), { id: `canvas-save:${canvasId}`, description: (error as Error).message });
    } finally {
      state.running = false;
      if (state.again) {
        state.again = false;
        void save();
      }
    }
  }, [canvasId]);

  // what is waiting goes when the board does, not a moment later
  useEffect(() => {
    const flush = () => {
      if (!saving.current.timer) return;
      clearTimeout(saving.current.timer);
      saving.current.timer = null;
      void save();
    };
    window.addEventListener("pagehide", flush);
    return () => {
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [save]);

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

  const onChange = useCallback(
    (elements: readonly ExcalidrawElement[], appState: AppState, files: BinaryFiles) => {
      for (const file of Object.values(files)) if (!uploaded.current.has(file.id)) void upload(file);
      if (!differs(elements, known.current) && appState.viewBackgroundColor === background.current) return;
      if (saving.current.timer) clearTimeout(saving.current.timer);
      saving.current.timer = setTimeout(() => {
        saving.current.timer = null;
        void save();
      }, SAVE_MS);
    },
    [save, upload],
  );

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
        const remote = restoreElements(scene.elements, null, { refreshDimensions: true, repairBindings: true });
        const local = excalidraw.getSceneElementsIncludingDeleted();
        // what the server sent is the remote side, which Excalidraw marks by type
        const merged = reconcileElements(local, remote as unknown as Parameters<typeof reconcileElements>[1], excalidraw.getAppState());
        for (const e of scene.elements) known.current.set(e.id, Math.max(known.current.get(e.id) ?? 0, e.version));
        if (differs(merged, versions(local))) excalidraw.updateScene({ elements: merged, captureUpdate: CaptureUpdateAction.NEVER });
        if (change.by && change.by !== "you" && change.added.length) {
          const added = merged.filter((e) => change.added.includes(e.id));
          toast(t("canvas.agentAdded", { name: change.by, count: change.added.length }), {
            id: `canvas-added:${canvasId}`,
            action: { label: t("canvas.show"), onClick: () => board.current?.scrollToContent(added, { fitToContent: added.length > 1, animate: true }) },
          });
        }
      } catch {
        // the next change reads it again
      }
    })();
    return () => {
      live = false;
    };
  }, [change, canvasId, initial]);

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
    handle.current = { addFile };
    return () => {
      handle.current = null;
    };
  }, [handle, addFile]);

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
  if (!initial) return <div className="h-full w-full animate-pulse bg-muted/40" aria-busy="true" aria-label={t("canvas.opening")} />;
  return (
    <div className="bloks-canvas h-full w-full" onDragOverCapture={onDragOver} onDropCapture={onDrop}>
      <Excalidraw
        key={canvasId}
        excalidrawAPI={(found) => {
          board.current = found;
        }}
        initialData={{ elements: initial.elements, appState: initial.appState, files: Object.fromEntries(initial.files.map((f) => [f.id, f])), scrollToContent: true }}
        onChange={onChange}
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
        {/* Excalidraw's welcome says drawings are kept in the browser,
            which is not so here: they are kept with the workspace */}
        <WelcomeScreen>
          <WelcomeScreen.Hints.ToolbarHint />
          <WelcomeScreen.Hints.MenuHint />
          <WelcomeScreen.Center>
            <WelcomeScreen.Center.Heading>{t("canvas.welcome")}</WelcomeScreen.Center.Heading>
          </WelcomeScreen.Center>
        </WelcomeScreen>
      </Excalidraw>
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
