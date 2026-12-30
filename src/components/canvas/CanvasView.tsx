// A canvas with its frame: its name, which the person renames in place, a
// way back, who has drawn on it, whether it is saved, the Library's files
// beside it to drag on, and its menu; and over the board, the strip where
// an agent is asked about it (CanvasAsk.tsx). The drawing surface itself (CanvasBoard.tsx) is loaded the
// first time a canvas opens, so a workspace that never opens one never
// downloads it. The same view fills the Library's page and the side
// panel's Canvas (CanvasPanel.tsx), smaller there.
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, Copy, Files, MoreHorizontal, Pencil, Plus, Search, Star, StarFilled, Trash2, Undo2, X } from "@/components/icons";
import { AgentAvatar } from "@/components/Avatar";
import { Tip } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ArtifactViewer } from "@/components/Artifacts";
import { toast } from "@/components/ui/toast";
import { useStore } from "@/state/store";
import { BLOK_COLORS } from "@/lib/mascot";
import type { CanvasChange } from "@/lib/canvasEvents";
import type { SaveState } from "@/lib/canvasSave";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { DRAG_TYPE, titleOf, type DraggedFile, type LibraryFile } from "@/lib/library";
import { useLibrary } from "@/components/library/useLibrary";
import { deleteItem, duplicateCanvas, renameCanvas, setStar, undoAgentChange } from "@/components/library/actions";
import { ItemThumb } from "@/components/library/ItemThumb";
import type { CanvasBoardHandle, Picked } from "./CanvasBoard";
import { CanvasAsk } from "./CanvasAsk";
import { CanvasStarters } from "./CanvasStarters";

/** Where Excalidraw finds its fonts: the app's own origin, as
 * vite.config.ts serves and copies them (EXCALIDRAW_ASSETS there). */
const EXCALIDRAW_ASSETS = "/excalidraw-assets/";

const CanvasBoard = lazy(() => {
  (window as Window & { EXCALIDRAW_ASSET_PATH?: string }).EXCALIDRAW_ASSET_PATH = EXCALIDRAW_ASSETS;
  return import("./CanvasBoard");
});

const FILES_KEY = "bloks-canvas-files";
function filesKept(): boolean {
  try {
    return localStorage.getItem(FILES_KEY) === "open";
  } catch {
    return false;
  }
}

const iconButton = "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-[background-color,color,scale] duration-150 ease-out hover:bg-accent hover:text-foreground active:scale-[0.96]";

export function CanvasView({
  canvasId,
  compact = false,
  placeKey,
  onBack,
  onGone,
  onOpen,
}: {
  canvasId: string;
  /** In the side panel: a narrower frame, and the files over the board. */
  compact?: boolean;
  /** The conversation it is beside, in the side panel. */
  placeKey?: string;
  /** Back to the list this canvas was opened from. */
  onBack?: () => void;
  /** The canvas was deleted, here or elsewhere. */
  onGone: () => void;
  /** Another canvas in its place: a copy just made of it. */
  onOpen?: (id: string) => void;
}) {
  const { state, dispatch } = useStore();
  const { data } = useLibrary();
  const canvas = data?.canvases.find((c) => c.id === canvasId) ?? null;
  // deleted in another window, or by the person in the Library meanwhile
  const known = useRef(false);
  useEffect(() => {
    if (canvas) known.current = true;
    else if (data && known.current) onGone();
  }, [canvas, data, onGone]);

  const [naming, setNaming] = useState<string | null>(null);
  // the board comes first; the files stay open beside it for whoever
  // keeps them there, where there is room
  const [filesOpen, setFilesOpen] = useState(() => !compact && window.innerWidth >= 768 && filesKept());
  const showFiles = (open: boolean) => {
    setFilesOpen(open);
    if (compact) return;
    try {
      localStorage.setItem(FILES_KEY, open ? "open" : "closed");
    } catch {
      /* storage refused: closed again next time */
    }
  };
  const [viewing, setViewing] = useState<LibraryFile | null>(null);
  const board = useRef<CanvasBoardHandle | null>(null);
  const [saving, setSaving] = useState<SaveState>("saved");
  const [picked, setPicked] = useState<Picked>({ ids: [], words: "" });
  const [empty, setEmpty] = useState(false);
  const [change, setChange] = useState<CanvasChange | null>(null);
  const bots = useRef(state.bots);
  bots.current = state.bots;
  const agentColor = useCallback((botId: string) => {
    const color = bots.current.find((b) => b.id === botId)?.color;
    return color ? BLOK_COLORS[color] : undefined;
  }, []);
  const authors = (canvas?.authors ?? []).flatMap((a) => {
    const bot = state.bots.find((b) => b.id === a.id);
    return bot ? [bot] : [];
  });

  const commitName = async () => {
    const name = naming?.trim();
    setNaming(null);
    if (!name || !canvas || name === canvas.name) return;
    await renameCanvas(canvasId, name);
  };

  const openFile = (file: DraggedFile) => {
    const found = data?.files.find((f) => f.botId === file.botId && f.name === file.name);
    if (found) setViewing(found);
    else toast.error(t("canvas.fileGone"));
  };

  return (
    <div className="flex h-full min-h-0 w-full min-w-0 flex-col bg-background">
      <div className={cn("flex shrink-0 items-center gap-1.5 border-b", compact ? "h-11 px-2" : "h-14 px-3 sm:px-4")}>
        {onBack && (
          <Tip label={t("canvas.back")}>
            <button type="button" onClick={onBack} aria-label={t("canvas.back")} className={iconButton}>
              <ArrowLeft size={16} />
            </button>
          </Tip>
        )}
        {naming !== null ? (
          <input
            autoFocus
            value={naming}
            maxLength={80}
            aria-label={t("canvas.name")}
            onChange={(e) => setNaming(e.target.value)}
            onBlur={() => void commitName()}
            onKeyDown={(e) => {
              if (e.key === "Enter") void commitName();
              if (e.key === "Escape") setNaming(null);
            }}
            className="h-8 min-w-0 flex-1 rounded-md border border-input bg-transparent px-2 text-ui font-medium text-foreground outline-none focus-visible:border-ring/60"
          />
        ) : (
          <button
            type="button"
            onClick={() => canvas && setNaming(canvas.name)}
            title={t("canvas.rename")}
            className="min-w-0 truncate rounded-md px-2 py-1 text-left text-ui font-medium text-foreground outline-none transition-colors duration-150 hover:bg-accent/60"
          >
            {canvas?.name ?? ""}
          </button>
        )}
        {naming === null && (
          <span className="flex min-w-0 flex-1 items-center gap-2.5">
            {authors.length > 0 && (
              <span className="flex shrink-0 -space-x-1.5">
                {authors.slice(0, compact ? 3 : 5).map((bot) => (
                  <Tip key={bot.id} label={t("canvas.drewHere", { name: bot.name })}>
                    <button type="button" onClick={() => dispatch({ type: "select", id: bot.id })} aria-label={t("canvas.drewHere", { name: bot.name })} className="rounded-[7px] outline-none ring-2 ring-background transition-transform duration-150 ease-out hover:-translate-y-0.5 focus-visible:-translate-y-0.5">
                      <AgentAvatar bot={bot} size={22} />
                    </button>
                  </Tip>
                ))}
              </span>
            )}
            <SaveWord state={saving} compact={compact} onRetry={() => board.current?.retry()} />
          </span>
        )}
        <Tip label={filesOpen ? t("canvas.hideFiles") : t("canvas.showFiles")}>
          <button
            type="button"
            onClick={() => showFiles(!filesOpen)}
            aria-label={filesOpen ? t("canvas.hideFiles") : t("canvas.showFiles")}
            aria-pressed={filesOpen}
            className={cn(iconButton, filesOpen && "bg-accent text-foreground")}
          >
            <Files size={16} />
          </button>
        </Tip>
        <DropdownMenu>
          <Tip label={t("canvas.more")}>
            <DropdownMenuTrigger asChild>
              <button type="button" aria-label={t("canvas.more")} className={iconButton}>
                <MoreHorizontal size={16} />
              </button>
            </DropdownMenuTrigger>
          </Tip>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => canvas && setNaming(canvas.name)}>
              <Pencil size={14} />
              {t("canvas.rename")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => canvas && void duplicateCanvas(canvas).then((id) => id && onOpen?.(id))}>
              <Copy size={14} />
              {t("canvas.duplicate")}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => canvas && void setStar(canvas, !canvas.starred)}>
              {canvas?.starred ? <StarFilled size={14} /> : <Star size={14} />}
              {canvas?.starred ? t("library.unstar") : t("library.star")}
            </DropdownMenuItem>
            {canvas?.undo && (
              <DropdownMenuItem
                onSelect={() => {
                  setChange(null);
                  void undoAgentChange(canvasId, canvas.undo?.id).catch((error: Error) => toast.error(error.message));
                }}
              >
                <Undo2 size={14} />
                {t("canvas.undoAgent", { name: canvas.undo.by })}
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem
              className="text-destructive focus:text-destructive"
              onSelect={() => {
                if (canvas) void deleteItem(canvas).then((gone) => gone && onGone());
              }}
            >
              <Trash2 size={14} />
              {t("canvas.delete")}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <div className="relative flex min-h-0 flex-1">
        <div className="@container relative min-h-0 min-w-0 flex-1">
          <Suspense fallback={<div className="h-full w-full animate-pulse bg-muted/40" aria-busy="true" aria-label={t("canvas.opening")} />}>
            <CanvasBoard
              canvasId={canvasId}
              surface={compact ? "panel" : "page"}
              onOpenFile={openFile}
              onSave={setSaving}
              onPicked={setPicked}
              onEmpty={setEmpty}
              onAgent={setChange}
              agentColor={agentColor}
              handle={board}
            />
          </Suspense>
          {empty && canvas && <CanvasStarters canvasId={canvasId} compact={compact} />}
          {canvas && (
            // over Excalidraw's own controls along the foot of the board,
            // and between them where the board is wide enough
            <div className="pointer-events-none absolute inset-x-0 bottom-[4.25rem] z-[4] flex flex-col items-center gap-2 px-3 @[1080px]:bottom-4">
              <CanvasAsk canvas={canvas} picked={picked} placeKey={placeKey} change={change} onSeen={() => setChange(null)} onShow={(ids) => board.current?.show(ids)} />
            </div>
          )}
        </div>
        {filesOpen && (
          <FilesStrip
            files={data?.files ?? null}
            compact={compact}
            onAdd={(file) => void board.current?.addFile(file).catch((error: Error) => toast.error(error.message))}
            onClose={() => showFiles(false)}
          />
        )}
      </div>
      {viewing && <ArtifactViewer botId={viewing.botId} artifact={{ name: viewing.name, mime: viewing.mime, size: viewing.size }} onClose={() => setViewing(null)} />}
    </div>
  );
}

/** Whether what is drawn is kept, said quietly while it is. */
function SaveWord({ state, compact, onRetry }: { state: SaveState; compact: boolean; onRetry: () => void }) {
  if (state === "waiting" || state === "refused") {
    return (
      <button type="button" onClick={onRetry} title={t("canvas.notSavedTip")} className="min-w-0 truncate rounded-md px-1.5 py-0.5 text-small font-medium text-destructive outline-none transition-colors duration-150 hover:bg-destructive/10" role="status">
        {state === "waiting" ? t("canvas.retrying") : t("canvas.notSavedState")}
      </button>
    );
  }
  if (compact) return null;
  return <span className="truncate text-small text-muted-foreground">{state === "saving" ? t("canvas.saving") : t("canvas.saved")}</span>;
}

/** The Library's files beside a canvas, to drag onto it or add with a
 * press: the newest first, narrowed by what is typed. */
function FilesStrip({
  files,
  compact,
  onAdd,
  onClose,
}: {
  files: LibraryFile[] | null;
  compact: boolean;
  onAdd: (file: DraggedFile) => void;
  onClose: () => void;
}) {
  const [search, setSearch] = useState("");
  const shown = useMemo(() => {
    const words = search.toLowerCase().split(/\s+/).filter(Boolean);
    return (files ?? []).filter((f) => words.every((w) => `${f.name} ${f.agent}`.toLowerCase().includes(w))).slice(0, 200);
  }, [files, search]);
  return (
    <aside
      aria-label={t("canvas.filesLabel")}
      className={cn(
        "flex min-h-0 w-64 shrink-0 flex-col border-l bg-sidebar",
        // on a phone and in the side panel there is no room beside the
        // board: over it
        "max-md:absolute max-md:inset-y-0 max-md:right-0 max-md:z-10 max-md:shadow-lg max-md:shadow-(color:--shadow-color)",
        compact && "absolute inset-y-0 right-0 z-10 w-[min(16rem,85%)] shadow-lg shadow-(color:--shadow-color)",
      )}
    >
      <div className="flex items-center gap-1 border-b p-2">
        <div className="relative min-w-0 flex-1">
          <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" />
          <input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("canvas.findFile")}
            aria-label={t("canvas.findFile")}
            className="h-8 w-full rounded-lg border border-input bg-background pl-8 pr-2 text-body text-foreground outline-none placeholder:text-muted-foreground focus-visible:border-ring/60"
          />
        </div>
        <Tip label={t("canvas.hideFiles")}>
          <button type="button" onClick={onClose} aria-label={t("canvas.hideFiles")} className={iconButton}>
            <X size={15} />
          </button>
        </Tip>
      </div>
      <p className="px-3 pt-2 text-small text-muted-foreground">{t("canvas.dragHint")}</p>
      <ul className="min-h-0 flex-1 overflow-y-auto p-1.5">
        {files === null ? null : shown.length === 0 ? (
          <li className="px-2 py-6 text-center text-small text-muted-foreground">{files.length ? t("library.nothingMatches") : t("canvas.noFiles")}</li>
        ) : (
          shown.map((file) => {
            const dragged: DraggedFile = { botId: file.botId, name: file.name, mime: file.mime, size: file.size };
            return (
              <li
                key={file.key}
                draggable
                onDragStart={(e) => {
                  e.dataTransfer.setData(DRAG_TYPE, JSON.stringify(dragged));
                  e.dataTransfer.effectAllowed = "copy";
                }}
                className="group flex cursor-grab items-center gap-2 rounded-lg p-1.5 hover:bg-accent/60 active:cursor-grabbing"
              >
                <span className="size-9 shrink-0 overflow-hidden rounded-md border">
                  <ItemThumb item={file} small />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body text-foreground" title={file.name}>
                    {titleOf(file)}
                  </span>
                  <span className="block truncate text-small text-muted-foreground">{file.agent}</span>
                </span>
                <Tip label={t("canvas.addToCanvas")}>
                  <button
                    type="button"
                    onClick={() => onAdd(dragged)}
                    aria-label={t("canvas.addNamed", { name: titleOf(file) })}
                    className={cn(iconButton, "size-7 opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100")}
                  >
                    <Plus size={14} />
                  </button>
                </Tip>
              </li>
            );
          })
        )}
      </ul>
    </aside>
  );
}
