// The Library: one page for every file the agents made and every canvas,
// across the whole workspace (server/library-routes.ts lists them).
//
// The shelves down the left are the person's own ways in: everything,
// what they starred, the canvases, and the collections they made. A
// collection holds files without moving them: each stays in the folder of
// the agent that made it, which is where every chat card and the side
// panel's Files still find it. Along the top are the search and the
// filters, the order, and grid or list. A file opens in the same viewer a
// chat card opens (Artifacts.tsx); a canvas opens here, full size.
//
// Where the window is wide, what is picked shows its details beside the
// list, and pressing it twice opens it. Where it is not there is no room
// for both, so a press opens it, and its details are on its menu, as
// everything the details do is anyway.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Download,
  Copy,
  Eye,
  FolderPlus,
  Info,
  LayoutGrid,
  MessageCircle,
  MoreHorizontal,
  Pencil,
  Plus,
  Rows3,
  Search,
  Shapes,
  Star,
  StarFilled,
  Trash2,
  X,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Tip } from "@/components/ui/tooltip";
import { ArtifactViewer } from "@/components/Artifacts";
import { CanvasView } from "@/components/canvas/CanvasView";
import { formatWhen, useStore } from "@/state/store";
import { cn } from "@/lib/cn";
import { formatDate, t } from "@/lib/i18n";
import {
  DEFAULT_VIEW,
  DRAG_TYPE,
  ITEM_TYPES,
  SORT_KEYS,
  filtered,
  itemsFor,
  originPlace,
  parseView,
  shelfCounts,
  titleOf,
  typeOf,
  type LibraryCollection,
  type LibraryData,
  type LibraryFile,
  type LibraryItem,
  type Shelf,
  type SortKey,
  type View,
} from "@/lib/library";
import { useLibrary } from "./useLibrary";
import { deleteCollection, deleteItem, duplicateCanvas, include, newCanvas, newCollection, renameCanvas, renameCollection, setStar } from "./actions";
import { ShowColumn, SideColumn } from "@/components/SideColumn";
import { useColumnFolded, type SideColumnSize } from "@/lib/sideColumn";
import { ItemThumb, sizeLabel, thingsLabel, TypeIcon, typeLabel } from "./ItemThumb";

const VIEW_KEY = "bloks-library-view";
const LAYOUT_KEY = "bloks-library-layout";
type Layout = "grid" | "list";

const iconButton =
  "flex size-8 shrink-0 items-center justify-center rounded-lg text-muted-foreground outline-none transition-[background-color,color,scale] duration-150 ease-out hover:bg-accent hover:text-foreground active:scale-[0.96]";

function readStored(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function store(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* storage refused: the page still works for this visit */
  }
}

export function LibraryPage() {
  const { state, dispatch } = useStore();
  const canvas = state.libraryCanvas;
  const closeCanvas = useCallback(() => dispatch({ type: "openLibrary", canvas: null }), [dispatch]);
  if (canvas) {
    return (
      <main className="flex h-full min-h-0 min-w-0 flex-1 flex-col bg-background max-md:pt-14">
        <CanvasView key={canvas} canvasId={canvas} onBack={closeCanvas} onGone={closeCanvas} onOpen={(id) => dispatch({ type: "openLibrary", canvas: id })} />
      </main>
    );
  }
  return <LibraryList />;
}

/** A name asked for: a new collection's, or a new one for a collection. */
type Naming = { kind: "new"; then?: LibraryItem } | { kind: "rename"; collection: LibraryCollection } | { kind: "canvas"; id: string; name: string };

function LibraryList() {
  const { state, dispatch } = useStore();
  const { data, failed, reload } = useLibrary();
  const [view, setView] = useState<View>(() => parseView(readStored(VIEW_KEY)));
  const [layout, setLayout] = useState<Layout>(() => (readStored(LAYOUT_KEY) === "list" ? "list" : "grid"));
  const [picked, setPicked] = useState<string | null>(null);
  const [viewing, setViewing] = useState<LibraryFile | null>(null);
  const [naming, setNaming] = useState<Naming | null>(null);
  const wide = useWide();

  // what is kept between visits: the shelf, the order and the layout;
  // a search or a filter is for now
  useEffect(() => store(VIEW_KEY, JSON.stringify({ shelf: view.shelf, sort: view.sort })), [view.shelf, view.sort]);
  useEffect(() => store(LAYOUT_KEY, layout), [layout]);
  // a collection removed, here or in another window, is no shelf to be on
  useEffect(() => {
    if (data && view.shelf.kind === "collection" && !data.collections.some((c) => c.id === (view.shelf as { id: string }).id)) setView((v) => ({ ...v, shelf: { kind: "all" } }));
  }, [data, view.shelf]);

  const items = useMemo(() => (data ? itemsFor(data, view) : []), [data, view]);
  const counts = useMemo(() => (data ? shelfCounts(data) : null), [data]);
  const pickedItem = (data && picked ? [...data.files, ...data.canvases].find((i) => i.key === picked) : null) ?? null;

  const open = (item: LibraryItem) => {
    if (item.kind === "canvas") dispatch({ type: "openLibrary", canvas: item.id });
    else setViewing(item);
  };
  const startCanvas = async () => {
    const id = await newCanvas();
    if (id) dispatch({ type: "openLibrary", canvas: id });
  };
  const goToOrigin = (file: LibraryFile) => {
    const place = originPlace(file.origin, state.bots, state.bloks);
    if (!place) return;
    if (place.kind === "room") dispatch({ type: "select", id: place.id });
    else dispatch({ type: "select", id: place.id, lane: place.lane });
  };

  const actions: ItemActions = {
    open,
    star: (item) => void setStar(item, !item.starred),
    include: (collection, item, on) => void include(collection, item, on),
    newCollectionFor: (item) => setNaming({ kind: "new", then: item }),
    rename: (item) => item.kind === "canvas" && setNaming({ kind: "canvas", id: item.id, name: item.name }),
    remove: (item) =>
      void deleteItem(item).then((gone) => {
        if (gone && picked === item.key) setPicked(null);
      }),
    origin: (file) => (originPlace(file.origin, state.bots, state.bloks) ? () => goToOrigin(file) : null),
    ...(wide ? {} : { details: (item: LibraryItem) => setPicked(item.key) }),
  };

  // The first press of two opens the details, which moves the grid under
  // the pointer, so the second lands on whatever slid there. What opens is
  // what was pressed first.
  const pressed = useRef<LibraryItem | null>(null);
  const press = (item: LibraryItem) => {
    if (!wide) return open(item);
    pressed.current = item;
    setPicked(item.key);
  };
  const pressAgain = (e: React.MouseEvent) => {
    if (e.detail !== 2 || !pressed.current) {
      pressed.current = null;
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    open(pressed.current);
    pressed.current = null;
  };

  const folded = useColumnFolded("library", LIBRARY_COLUMN);
  const totallyEmpty = data !== null && data.files.length === 0 && data.canvases.length === 0;

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-1 bg-background">
      <Shelves
        data={data}
        counts={counts}
        shelf={view.shelf}
        onShelf={(shelf) => setView((v) => ({ ...v, shelf }))}
        onNew={() => setNaming({ kind: "new" })}
        onRename={(collection) => setNaming({ kind: "rename", collection })}
      />
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        <header className="flex flex-wrap items-end justify-between gap-3 px-4 pb-4 pt-9 max-md:pt-16 sm:px-6 lg:px-8">
          <div className="min-w-0">
            <h1 className="text-balance text-display font-semibold text-foreground">{t("library.title")}</h1>
            <p className="mt-1 text-pretty text-ui text-muted-foreground">{shelfTitle(view.shelf, data)}</p>
          </div>
          <Button variant="brand" onClick={() => void startCanvas()}>
            <Shapes size={15} />
            {t("library.newCanvas")}
          </Button>
        </header>
        {!totallyEmpty && <ShelfRow folded={folded} data={data} counts={counts} shelf={view.shelf} onShelf={(shelf) => setView((v) => ({ ...v, shelf }))} />}
        {!totallyEmpty && (
          <Toolbar data={data} view={view} setView={setView} layout={layout} setLayout={setLayout} />
        )}
        <div className="min-h-0 flex-1 overflow-y-auto px-4 pb-16 pt-1 sm:px-6 lg:px-8" onClickCapture={pressAgain}>
          {failed && !data ? (
            <div className="flex flex-col items-start gap-3 py-10">
              <p className="text-body text-muted-foreground">{t("library.couldNotLoad")}</p>
              <Button variant="secondary" onClick={reload}>
                {t("library.tryAgain")}
              </Button>
            </div>
          ) : !data ? (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(180px,1fr))] gap-4">
              {Array.from({ length: 8 }, (_, i) => (
                <Skeleton key={i} className="aspect-[16/10] rounded-xl" />
              ))}
            </div>
          ) : totallyEmpty ? (
            <EmptyLibrary onChat={() => dispatch({ type: "openPage", page: null })} />
          ) : items.length === 0 ? (
            <EmptyShelf view={view} onClear={() => setView((v) => ({ ...DEFAULT_VIEW, shelf: v.shelf, sort: v.sort }))} onCanvas={() => void startCanvas()} />
          ) : layout === "grid" ? (
            <ul className="grid grid-cols-[repeat(auto-fill,minmax(150px,1fr))] gap-x-4 gap-y-5 sm:grid-cols-[repeat(auto-fill,minmax(200px,1fr))]" aria-label={t("library.items")}>
              {items.map((item) => (
                <GridItem key={item.key} item={item} data={data} picked={wide && picked === item.key} onPick={() => press(item)} actions={actions} />
              ))}
            </ul>
          ) : (
            <ListItems items={items} data={data} picked={wide ? picked : null} onPick={press} actions={actions} />
          )}
        </div>
      </section>
      {pickedItem && data && wide && (
        <aside className="hidden w-[300px] shrink-0 flex-col border-l xl:flex" aria-label={t("library.details")}>
          <Details item={pickedItem} data={data} actions={actions} onClose={() => setPicked(null)} />
        </aside>
      )}
      {pickedItem && data && !wide && (
        <Dialog open onOpenChange={(o) => !o && setPicked(null)}>
          <DialogContent className="w-[calc(100vw-24px)] max-w-[420px] p-0" aria-describedby={undefined}>
            <Details item={pickedItem} data={data} actions={actions} onClose={() => setPicked(null)} inDialog />
          </DialogContent>
        </Dialog>
      )}
      {viewing && <ArtifactViewer botId={viewing.botId} artifact={{ name: viewing.name, mime: viewing.mime, size: viewing.size }} onClose={() => setViewing(null)} />}
      {naming && (
        <NameDialog
          naming={naming}
          onClose={() => setNaming(null)}
          onDone={async (name) => {
            if (naming.kind === "rename") return renameCollection(naming.collection.id, name);
            if (naming.kind === "canvas") return renameCanvas(naming.id, name);
            const made = await newCollection(name);
            if (made && naming.then) await include(made.id, naming.then, true);
            return Boolean(made);
          }}
        />
      )}
    </main>
  );
}

/** Whether the window has room for the details beside the list. */
function useWide(): boolean {
  const query = "(min-width: 1280px)";
  const [wide, setWide] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia(query);
    const heard = () => setWide(media.matches);
    media.addEventListener("change", heard);
    return () => media.removeEventListener("change", heard);
  }, []);
  return wide;
}

function shelfTitle(shelf: Shelf, data: LibraryData | null): string {
  switch (shelf.kind) {
    case "starred":
      return t("library.starredAbout");
    case "canvases":
      return t("library.canvasesAbout");
    case "collection":
      return t("library.collectionAbout", { name: data?.collections.find((c) => c.id === shelf.id)?.name ?? "" });
    default:
      return t("library.about");
  }
}

// ── the shelves ────────────────────────────────────────────────────────

const LIBRARY_COLUMN: SideColumnSize = { min: 190, max: 360, initial: 232, foldBelow: 150 };

/** The shelves where they are not down the side, because the window has no
 * room for a column or the column is folded: a row to slide along, over
 * the list. */
function ShelfRow({ folded, data, counts, shelf, onShelf }: { folded: boolean;  data: LibraryData | null; counts: ReturnType<typeof shelfCounts> | null; shelf: Shelf; onShelf: (shelf: Shelf) => void }) {
  const chip = (key: string, label: string, count: number | undefined, here: boolean, onClick: () => void) => (
    <li key={key} className="shrink-0">
      <button
        type="button"
        onClick={onClick}
        aria-current={here ? "page" : undefined}
        className={cn("flex h-8 items-center gap-1.5 rounded-full border px-3 text-body outline-none transition-colors duration-150", here ? "border-transparent bg-primary font-medium text-primary-foreground" : "text-muted-foreground hover:bg-accent hover:text-foreground")}
      >
        <span className="max-w-40 truncate">{label}</span>
        {count !== undefined && <span className="text-small tabular-nums opacity-70">{count}</span>}
      </button>
    </li>
  );
  return (
    <nav aria-label={t("library.shelves")} className={cn("shrink-0 pb-3", !folded && "md:hidden")}>
      <ul className="flex gap-2 overflow-x-auto px-4 [scrollbar-width:none] sm:px-6 lg:px-8">
        {folded && (
          <li className="-ml-2 shrink-0">
            <ShowColumn id="library" />
          </li>
        )}
        {chip("all", t("library.shelf.all"), counts?.all, shelf.kind === "all", () => onShelf({ kind: "all" }))}
        {chip("starred", t("library.shelf.starred"), counts?.starred, shelf.kind === "starred", () => onShelf({ kind: "starred" }))}
        {chip("canvases", t("library.shelf.canvases"), counts?.canvases, shelf.kind === "canvases", () => onShelf({ kind: "canvases" }))}
        {(data?.collections ?? []).map((c) => chip(c.id, c.name, undefined, shelf.kind === "collection" && shelf.id === c.id, () => onShelf({ kind: "collection", id: c.id })))}
      </ul>
    </nav>
  );
}

function Shelves({
  data,
  counts,
  shelf,
  onShelf,
  onNew,
  onRename,
}: {
  data: LibraryData | null;
  counts: ReturnType<typeof shelfCounts> | null;
  shelf: Shelf;
  onShelf: (shelf: Shelf) => void;
  onNew: () => void;
  onRename: (collection: LibraryCollection) => void;
}) {
  const row = (key: string, label: string, count: number | undefined, here: boolean, onClick: () => void, icon: React.ReactNode, menu?: React.ReactNode) => (
    <li key={key} className="group relative">
      <button
        type="button"
        onClick={onClick}
        aria-current={here ? "page" : undefined}
        className={cn(
          "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-body outline-none transition-colors duration-150",
          here ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
        )}
      >
        <span className="flex size-4 shrink-0 items-center justify-center">{icon}</span>
        <span className="min-w-0 flex-1 truncate">{label}</span>
        {count !== undefined && <span className={cn("min-w-5 text-right text-small tabular-nums text-muted-foreground", menu && "group-hover:opacity-0 group-focus-within:opacity-0 pointer-coarse:opacity-0")}>{count}</span>}
      </button>
      {menu && <span className="absolute right-0.5 top-0.5 opacity-0 transition-opacity duration-150 focus-within:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100">{menu}</span>}
    </li>
  );
  return (
    <SideColumn id="library" size={LIBRARY_COLUMN} as="nav" label={t("library.shelves")} className="hidden h-full gap-5 overflow-y-auto bg-sidebar px-3 pb-6 pt-9 md:flex">
      <ul className="flex flex-col gap-0.5">
        {row("all", t("library.shelf.all"), counts?.all, shelf.kind === "all", () => onShelf({ kind: "all" }), <LayoutGrid size={15} />)}
        {row("starred", t("library.shelf.starred"), counts?.starred, shelf.kind === "starred", () => onShelf({ kind: "starred" }), <Star size={15} />)}
        {row("canvases", t("library.shelf.canvases"), counts?.canvases, shelf.kind === "canvases", () => onShelf({ kind: "canvases" }), <Shapes size={15} />)}
      </ul>
      <div>
        <div className="mb-1 flex items-center justify-between pl-2">
          <h2 className="text-small font-medium text-muted-foreground">{t("library.collections")}</h2>
          <Tip label={t("library.newCollection")}>
            <button type="button" onClick={onNew} aria-label={t("library.newCollection")} className={cn(iconButton, "size-7")}>
              <FolderPlus size={15} />
            </button>
          </Tip>
        </div>
        {data && data.collections.length === 0 ? (
          <p className="px-2 text-small text-muted-foreground">{t("library.noCollections")}</p>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {(data?.collections ?? []).map((collection) =>
              row(
                collection.id,
                collection.name,
                counts?.collections[collection.id],
                shelf.kind === "collection" && shelf.id === collection.id,
                () => onShelf({ kind: "collection", id: collection.id }),
                <FolderDot />,
                <DropdownMenu>
                  <Tip label={t("library.collectionMenu", { name: collection.name })}>
                    <DropdownMenuTrigger asChild>
                      <button type="button" aria-label={t("library.collectionMenu", { name: collection.name })} className={cn(iconButton, "size-7")}>
                        <MoreHorizontal size={14} />
                      </button>
                    </DropdownMenuTrigger>
                  </Tip>
                  <DropdownMenuContent align="start">
                    <DropdownMenuItem onSelect={() => onRename(collection)}>
                      <Pencil size={14} />
                      {t("library.renameCollection")}
                    </DropdownMenuItem>
                    <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => void deleteCollection(collection)}>
                      <Trash2 size={14} />
                      {t("library.deleteCollection")}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>,
              ),
            )}
          </ul>
        )}
      </div>
    </SideColumn>
  );
}

const FolderDot = () => <span className="size-2 rounded-[3px] bg-brand" />;

// ── the toolbar ────────────────────────────────────────────────────────

function Toolbar({
  data,
  view,
  setView,
  layout,
  setLayout,
}: {
  data: LibraryData | null;
  view: View;
  setView: React.Dispatch<React.SetStateAction<View>>;
  layout: Layout;
  setLayout: (layout: Layout) => void;
}) {
  const agentName = view.agent ? (data?.agents.find((a) => a.id === view.agent)?.name ?? "") : null;
  const menuButton = "h-8 max-w-[200px] gap-1.5 px-2.5 font-normal text-foreground";
  return (
    <div className="flex flex-wrap items-center gap-2 px-4 pb-4 sm:px-6 lg:px-8">
      <div className="relative min-w-[180px] flex-1 sm:max-w-[320px]">
        <Search size={14} className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
        <Input
          value={view.search}
          onChange={(e) => setView((v) => ({ ...v, search: e.target.value }))}
          placeholder={t("library.search")}
          aria-label={t("library.search")}
          className="h-8 pl-8 text-body"
        />
      </div>
      {/* where they do not fit in one line they slide, under the search */}
      <div className="flex gap-2 max-sm:order-1 max-sm:-mx-4 max-sm:w-[calc(100%+2rem)] max-sm:overflow-x-auto max-sm:px-4 max-sm:[scrollbar-width:none]">
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className={menuButton} aria-label={t("library.filterAgent", { chosen: agentName ?? t("library.everyAgent") })}>
              <span className="truncate">{agentName ?? t("library.everyAgent")}</span>
              <ChevronDown size={14} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start" className="max-h-[320px] overflow-y-auto">
            <DropdownMenuRadioGroup value={view.agent ?? ""} onValueChange={(value) => setView((v) => ({ ...v, agent: value || null }))}>
              <DropdownMenuRadioItem value="">{t("library.everyAgent")}</DropdownMenuRadioItem>
              {(data?.agents ?? []).map((a) => (
                <DropdownMenuRadioItem key={a.id} value={a.id}>
                  {a.name}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className={menuButton} aria-label={t("library.filterType", { chosen: view.type ? typeLabel(view.type) : t("library.everyType") })}>
              <span className="truncate">{view.type ? typeLabel(view.type) : t("library.everyType")}</span>
              <ChevronDown size={14} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuRadioGroup value={view.type ?? ""} onValueChange={(value) => setView((v) => ({ ...v, type: (value || null) as View["type"] }))}>
              <DropdownMenuRadioItem value="">{t("library.everyType")}</DropdownMenuRadioItem>
              {ITEM_TYPES.map((type) => (
                <DropdownMenuRadioItem key={type} value={type}>
                  {typeLabel(type)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="outline" size="sm" className={menuButton} aria-label={t("library.sortBy", { chosen: t(`library.sort.${view.sort}`) })}>
              <span className="truncate">{t(`library.sort.${view.sort}`)}</span>
              <ChevronDown size={14} />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="start">
            <DropdownMenuLabel>{t("library.sortLabel")}</DropdownMenuLabel>
            <DropdownMenuRadioGroup value={view.sort} onValueChange={(value) => setView((v) => ({ ...v, sort: value as SortKey }))}>
              {SORT_KEYS.map((key) => (
                <DropdownMenuRadioItem key={key} value={key}>
                  {t(`library.sort.${key}`)}
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuRadioGroup>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {filtered(view) && (
        <Button variant="ghost" size="sm" onClick={() => setView((v) => ({ ...v, agent: null, type: null, search: "" }))}>
          <X size={14} />
          {t("library.clearFilters")}
        </Button>
      )}
      <div className="ml-auto">
        <Segmented
          size="sm"
          aria-label={t("library.layout")}
          value={layout}
          onChange={setLayout}
          options={[
            { value: "grid", label: <LayoutGrid size={15} aria-label={t("library.grid")} />, title: t("library.grid") },
            { value: "list", label: <Rows3 size={15} aria-label={t("library.list")} />, title: t("library.list") },
          ]}
        />
      </div>
    </div>
  );
}

// ── an item ────────────────────────────────────────────────────────────

interface ItemActions {
  open: (item: LibraryItem) => void;
  star: (item: LibraryItem) => void;
  include: (collection: string, item: LibraryItem, on: boolean) => void;
  newCollectionFor: (item: LibraryItem) => void;
  rename: (item: LibraryItem) => void;
  remove: (item: LibraryItem) => void;
  /** The details over the list, where they are not beside it. */
  details?: (item: LibraryItem) => void;
  /** The way back to where a file was made, when it is known. */
  origin: (file: LibraryFile) => (() => void) | null;
}

/** What a file is dragged as, onto a canvas open beside the Library. */
function dragProps(item: LibraryItem) {
  if (item.kind !== "file") return {};
  return {
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.dataTransfer.setData(DRAG_TYPE, JSON.stringify({ botId: item.botId, name: item.name, mime: item.mime, size: item.size }));
      e.dataTransfer.effectAllowed = "copy";
    },
  };
}

function meta(item: LibraryItem): string {
  return item.kind === "file" ? `${item.agent} · ${formatWhen(item.modifiedAt)}` : `${thingsLabel(item.elements)} · ${formatWhen(item.modifiedAt)}`;
}

function StarButton({ item, onStar, className }: { item: LibraryItem; onStar: () => void; className?: string }) {
  const label = item.starred ? t("library.unstar") : t("library.star");
  return (
    <Tip label={label}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onStar();
        }}
        aria-label={label}
        aria-pressed={item.starred}
        className={cn(iconButton, "size-7", item.starred && "text-star hover:text-star", className)}
      >
        {item.starred ? <StarFilled size={15} /> : <Star size={15} />}
      </button>
    </Tip>
  );
}

function ItemMenu({ item, data, actions, className }: { item: LibraryItem; data: LibraryData; actions: ItemActions; className?: string }) {
  const back = item.kind === "file" ? actions.origin(item) : null;
  return (
    <DropdownMenu>
      <Tip label={t("library.itemMenu", { name: titleOf(item) })}>
        <DropdownMenuTrigger asChild>
          <button type="button" onClick={(e) => e.stopPropagation()} aria-label={t("library.itemMenu", { name: titleOf(item) })} className={cn(iconButton, "size-7", className)}>
            <MoreHorizontal size={15} />
          </button>
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        <DropdownMenuItem onSelect={() => actions.open(item)}>
          <Eye size={14} />
          {t("library.open")}
        </DropdownMenuItem>
        {actions.details && (
          <DropdownMenuItem onSelect={() => actions.details?.(item)}>
            <Info size={14} />
            {t("library.details")}
          </DropdownMenuItem>
        )}
        {item.kind === "file" && (
          <DropdownMenuItem asChild>
            <a href={`${item.href}?download`} download={titleOf(item)}>
              <Download size={14} />
              {t("library.download")}
            </a>
          </DropdownMenuItem>
        )}
        {back && (
          <DropdownMenuItem onSelect={back}>
            <MessageCircle size={14} />
            {t("library.showConversation")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem onSelect={() => actions.star(item)}>
          {item.starred ? <StarFilled size={14} /> : <Star size={14} />}
          {item.starred ? t("library.unstar") : t("library.star")}
        </DropdownMenuItem>
        <DropdownMenuSub>
          <DropdownMenuSubTrigger>
            <FolderPlus size={14} />
            {t("library.addToCollection")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent>
            {data.collections.map((c) => (
              <DropdownMenuCheckboxItem key={c.id} checked={item.collections.includes(c.id)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => actions.include(c.id, item, on === true)}>
                {c.name}
              </DropdownMenuCheckboxItem>
            ))}
            {data.collections.length > 0 && <DropdownMenuSeparator />}
            <DropdownMenuItem onSelect={() => actions.newCollectionFor(item)}>
              <Plus size={14} />
              {t("library.newCollectionEllipsis")}
            </DropdownMenuItem>
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        {item.kind === "canvas" && (
          <DropdownMenuItem onSelect={() => actions.rename(item)}>
            <Pencil size={14} />
            {t("library.rename")}
          </DropdownMenuItem>
        )}
        {item.kind === "canvas" && (
          <DropdownMenuItem onSelect={() => void duplicateCanvas(item)}>
            <Copy size={14} />
            {t("library.duplicate")}
          </DropdownMenuItem>
        )}
        <DropdownMenuSeparator />
        <DropdownMenuItem className="text-destructive focus:text-destructive" onSelect={() => actions.remove(item)}>
          <Trash2 size={14} />
          {t("library.deleteEllipsis")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function GridItem({ item, data, picked, onPick, actions }: { item: LibraryItem; data: LibraryData; picked: boolean; onPick: () => void; actions: ItemActions }) {
  return (
    <li className="group relative min-w-0" {...dragProps(item)}>
      <button
        type="button"
        onClick={onPick}
        onKeyDown={(e) => {
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey || picked)) {
            e.preventDefault();
            actions.open(item);
          }
        }}
        aria-pressed={picked}
        aria-label={`${titleOf(item)}, ${typeLabel(typeOf(item))}, ${meta(item)}`}
        className="block w-full rounded-xl text-left outline-none"
      >
        <span
          className={cn(
            "block aspect-[16/10] overflow-hidden rounded-xl border bg-card transition-[border-color,box-shadow] duration-150",
            picked ? "border-brand ring-2 ring-brand/30" : "group-hover:border-foreground/20",
          )}
        >
          <ItemThumb item={item} />
        </span>
        <span className="mt-2 flex min-w-0 items-center gap-1.5 pr-14">
          <span className="shrink-0 text-muted-foreground">
            <TypeIcon type={typeOf(item)} size={14} />
          </span>
          <span className="truncate text-body font-medium text-foreground" title={item.name}>
            {titleOf(item)}
          </span>
        </span>
        <span className="mt-0.5 block truncate pr-2 text-small text-muted-foreground">{meta(item)}</span>
      </button>
      <span className="absolute bottom-4 right-0 flex items-center">
        <StarButton item={item} onStar={() => actions.star(item)} className={cn(!item.starred && "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100")} />
        <ItemMenu item={item} data={data} actions={actions} className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100" />
      </span>
    </li>
  );
}

function ListItems({ items, data, picked, onPick, actions }: { items: LibraryItem[]; data: LibraryData; picked: string | null; onPick: (item: LibraryItem) => void; actions: ItemActions }) {
  return (
    <div role="table" aria-label={t("library.items")} className="min-w-0 text-body">
      <div role="row" className="grid grid-cols-[minmax(0,1fr)_64px] gap-3 border-b px-2 pb-2 text-small text-muted-foreground md:grid-cols-[minmax(0,1fr)_110px_140px_80px_100px_64px]">
        <span role="columnheader">{t("library.column.name")}</span>
        <span role="columnheader" className="max-md:hidden">{t("library.column.type")}</span>
        <span role="columnheader" className="max-md:hidden">{t("library.column.agent")}</span>
        <span role="columnheader" className="text-right max-md:hidden">{t("library.column.size")}</span>
        <span role="columnheader" className="max-md:hidden">{t("library.column.modified")}</span>
        <span role="columnheader" className="sr-only">{t("library.column.actions")}</span>
      </div>
      {items.map((item) => (
        <div
          key={item.key}
          role="row"
          {...dragProps(item)}
          className={cn(
            "group grid grid-cols-[minmax(0,1fr)_64px] items-center gap-3 rounded-lg px-2 py-1.5 md:grid-cols-[minmax(0,1fr)_110px_140px_80px_100px_64px]",
            picked === item.key ? "bg-accent" : "hover:bg-accent/50",
          )}
        >
          <span role="cell" className="min-w-0">
            <button
              type="button"
              onClick={() => onPick(item)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && (e.metaKey || e.ctrlKey || picked === item.key)) {
                  e.preventDefault();
                  actions.open(item);
                }
              }}
              aria-pressed={picked === item.key}
              className="flex w-full min-w-0 items-center gap-2.5 rounded-md text-left outline-none"
            >
              <span className="size-8 shrink-0 overflow-hidden rounded-md border">
                <ItemThumb item={item} small />
              </span>
              <span className="truncate font-medium text-foreground" title={item.name}>
                {titleOf(item)}
              </span>
            </button>
          </span>
          <span role="cell" className="truncate text-muted-foreground max-md:hidden">{typeLabel(typeOf(item))}</span>
          <span role="cell" className="truncate text-muted-foreground max-md:hidden">{item.kind === "file" ? item.agent : ""}</span>
          <span role="cell" className="text-right tabular-nums text-muted-foreground max-md:hidden">{item.kind === "file" ? sizeLabel(item.size) : ""}</span>
          <span role="cell" className="truncate text-muted-foreground max-md:hidden">{formatWhen(item.modifiedAt)}</span>
          <span role="cell" className="flex items-center justify-end">
            <StarButton item={item} onStar={() => actions.star(item)} className={cn(!item.starred && "opacity-0 focus-visible:opacity-100 group-hover:opacity-100 pointer-coarse:opacity-100")} />
            <ItemMenu item={item} data={data} actions={actions} className="opacity-0 focus-visible:opacity-100 group-hover:opacity-100 data-[state=open]:opacity-100 pointer-coarse:opacity-100" />
          </span>
        </div>
      ))}
    </div>
  );
}

// ── details ────────────────────────────────────────────────────────────

function Details({ item, data, actions, onClose, inDialog = false }: { item: LibraryItem; data: LibraryData; actions: ItemActions; onClose: () => void; inDialog?: boolean }) {
  const back = item.kind === "file" ? actions.origin(item) : null;
  const collections = data.collections.filter((c) => item.collections.includes(c.id));
  const facts: Array<[string, string]> = [
    [t("library.column.type"), typeLabel(typeOf(item))],
    ...(item.kind === "file"
      ? ([
          [t("library.column.agent"), item.agent],
          [t("library.column.size"), sizeLabel(item.size)],
          [t("library.inFolder"), item.name],
        ] as Array<[string, string]>)
      : ([[t("library.thingsLabel"), thingsLabel(item.elements)]] as Array<[string, string]>)),
    [t("library.column.modified"), formatDate(item.modifiedAt, { dateStyle: "medium", timeStyle: "short" })],
  ];
  const Title = inDialog ? DialogTitle : "h2";
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-start gap-2 p-4 pb-3">
        <Title className="min-w-0 flex-1 break-words text-lead font-semibold text-foreground">{titleOf(item)}</Title>
        <StarButton item={item} onStar={() => actions.star(item)} />
        {!inDialog && (
          <Tip label={t("library.closeDetails")}>
            <button type="button" onClick={onClose} aria-label={t("library.closeDetails")} className={cn(iconButton, "size-7")}>
              <X size={15} />
            </button>
          </Tip>
        )}
      </div>
      <div className="mx-4 aspect-[16/10] overflow-hidden rounded-xl border">
        <ItemThumb item={item} />
      </div>
      <div className="flex flex-wrap gap-2 p-4">
        <Button size="sm" variant="brand" onClick={() => actions.open(item)}>
          <ArrowUpRight size={14} />
          {t("library.open")}
        </Button>
        {item.kind === "file" && (
          <Button size="sm" variant="secondary" asChild>
            <a href={`${item.href}?download`} download={titleOf(item)}>
              <Download size={14} />
              {t("library.download")}
            </a>
          </Button>
        )}
      </div>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-2 border-t px-4 py-4 text-body">
        {facts.map(([label, value]) => (
          <div key={label} className="contents">
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="min-w-0 break-words text-foreground">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="border-t px-4 py-4">
        <div className="mb-2 text-small text-muted-foreground">{t("library.collections")}</div>
        <div className="flex flex-wrap gap-1.5">
          {collections.map((c) => (
            <span key={c.id} className="inline-flex items-center gap-1 rounded-full border py-0.5 pl-2.5 pr-1 text-small text-foreground">
              {c.name}
              <Tip label={t("library.removeFrom", { name: c.name })}>
                <button type="button" onClick={() => actions.include(c.id, item, false)} aria-label={t("library.removeFrom", { name: c.name })} className="flex size-5 items-center justify-center rounded-full text-muted-foreground hover:bg-accent hover:text-foreground">
                  <X size={12} />
                </button>
              </Tip>
            </span>
          ))}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <button type="button" className="inline-flex items-center gap-1 rounded-full border border-dashed px-2.5 py-0.5 text-small text-muted-foreground hover:text-foreground">
                <Plus size={12} />
                {t("library.addToCollection")}
              </button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start">
              {data.collections.map((c) => (
                <DropdownMenuCheckboxItem key={c.id} checked={item.collections.includes(c.id)} onSelect={(e) => e.preventDefault()} onCheckedChange={(on) => actions.include(c.id, item, on === true)}>
                  {c.name}
                </DropdownMenuCheckboxItem>
              ))}
              {data.collections.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuItem onSelect={() => actions.newCollectionFor(item)}>
                <Plus size={14} />
                {t("library.newCollectionEllipsis")}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </div>
      <div className="mt-auto flex flex-col items-start gap-1 border-t p-3">
        {back && (
          <Button size="sm" variant="ghost" onClick={back}>
            <MessageCircle size={14} />
            {t("library.showConversation")}
          </Button>
        )}
        {item.kind === "canvas" && (
          <Button size="sm" variant="ghost" onClick={() => actions.rename(item)}>
            <Pencil size={14} />
            {t("library.rename")}
          </Button>
        )}
        <Button size="sm" variant="ghost" className="text-destructive hover:text-destructive" onClick={() => actions.remove(item)}>
          <Trash2 size={14} />
          {t("library.deleteEllipsis")}
        </Button>
      </div>
    </div>
  );
}

// ── when there is nothing to show ──────────────────────────────────────

function EmptyLibrary({ onChat }: { onChat: () => void }) {
  return (
    <div className="mx-auto flex max-w-[420px] flex-col items-center gap-3 py-20 text-center">
      <h2 className="text-lead font-semibold text-foreground">{t("library.emptyTitle")}</h2>
      <p className="text-pretty text-body text-muted-foreground">{t("library.emptyBody")}</p>
      <Button variant="brand" className="mt-2" onClick={onChat}>
        <MessageCircle size={15} />
        {t("library.emptyAction")}
      </Button>
    </div>
  );
}

function EmptyShelf({ view, onClear, onCanvas }: { view: View; onClear: () => void; onCanvas: () => void }) {
  if (filtered(view)) {
    return (
      <div className="flex flex-col items-center gap-3 py-16 text-center">
        <p className="text-body text-muted-foreground">{t("library.nothingMatches")}</p>
        <Button variant="secondary" size="sm" onClick={onClear}>
          {t("library.clearFilters")}
        </Button>
      </div>
    );
  }
  const words = view.shelf.kind === "starred" ? t("library.emptyStarred") : view.shelf.kind === "canvases" ? t("library.emptyCanvases") : t("library.emptyCollection");
  return (
    <div className="flex flex-col items-center gap-3 py-16 text-center">
      <p className="max-w-[44ch] text-pretty text-body text-muted-foreground">{words}</p>
      {view.shelf.kind === "canvases" && (
        <Button variant="secondary" size="sm" onClick={onCanvas}>
          <Shapes size={14} />
          {t("library.newCanvas")}
        </Button>
      )}
    </div>
  );
}

// ── naming a collection or a canvas ────────────────────────────────────

function NameDialog({ naming, onClose, onDone }: { naming: Naming; onClose: () => void; onDone: (name: string) => Promise<boolean> }) {
  const [name, setName] = useState(naming.kind === "rename" ? naming.collection.name : naming.kind === "canvas" ? naming.name : "");
  const [busy, setBusy] = useState(false);
  const title = naming.kind === "new" ? t("library.newCollection") : naming.kind === "canvas" ? t("library.renameCanvas") : t("library.renameCollection");
  const submit = async () => {
    if (!name.trim() || busy) return;
    setBusy(true);
    const ok = await onDone(name.trim());
    setBusy(false);
    if (ok) onClose();
  };
  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="w-[calc(100vw-24px)] max-w-[400px]" aria-describedby={undefined}>
        <DialogTitle>{title}</DialogTitle>
        <form
          className="mt-3 flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input autoFocus value={name} maxLength={naming.kind === "canvas" ? 80 : 60} onChange={(e) => setName(e.target.value)} placeholder={naming.kind === "canvas" ? t("canvas.name") : t("library.collectionPlaceholder")} aria-label={naming.kind === "canvas" ? t("canvas.name") : t("library.collectionName")} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="secondary" onClick={onClose}>
              {t("common.cancel")}
            </Button>
            <Button type="submit" disabled={!name.trim() || busy}>
              {naming.kind === "new" ? <Check size={14} /> : null}
              {naming.kind === "new" ? t("library.create") : t("library.save")}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
