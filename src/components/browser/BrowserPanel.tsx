// The Bloks browser beside the chat, wherever it lives.
//
// In the desktop app, on a workspace this computer runs, the page itself
// is not drawn here. Each tab is a view the app lays over the window
// (electron/app-browser.mjs), so this panel draws everything around it,
// the tabs, the address bar, who has the wheel, the downloads, and keeps
// one empty box where the page goes, telling the app where that box is
// whenever it moves. A native view sits above the page, so while a
// dialog or a menu is open the box is said to be off screen, and the tab
// hides until it closes.
//
// On a workspace whose server keeps the browser itself (bloks-server, the
// Docker image), the same panel draws the page too, as the pictures the
// server sends (server/server-browser.ts), in the app, at the web door
// and on a phone alike. The person's clicks, scrolls and keys on the
// picture go back to the page; the box tells the server its size, which
// the page lays out at.
//
// Elsewhere (a phone, the web app, on a workspace the desktop app runs)
// there is no browser, only news of the Mac's: a strip in the agent's
// conversation, with a small live picture when the Mac can send one.
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { api, useOptionalStore } from "@/state/store";
import { cn } from "@/lib/cn";
import {
  ArrowLeft,
  ArrowRight,
  Bot,
  Camera,
  Check,
  Copy,
  ExternalLink,
  File as FileIcon,
  FolderOpen,
  Globe,
  Hand,
  History,
  Keyboard,
  Loader2,
  MessageSquare,
  MoreHorizontal,
  Play,
  Plus,
  Puzzle,
  RotateCw,
  Server,
  Trash2,
  ViewportLaptop,
  ViewportMonitor,
  ViewportPhone,
  ViewportResponsive,
  ViewportTablet,
  Settings,
  SquareTerminal,
  X,
} from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { confirm } from "@/components/ui/confirm";
import { Tip } from "@/components/ui/tooltip";
import { MINI_BUTTON } from "@/components/dock/MiniDock";
import { fitIn, setViewport, sizeWords, useViewport, viewportOf, VIEWPORTS, type ViewportPreset } from "@/lib/browserViewport";
import { toast } from "@/components/ui/toast";
import { AgentAvatar } from "@/components/Avatar";
import { HeaderButton } from "@/components/terminal/TerminalMenus";
import { platformOf } from "@/lib/shortcuts";
import {
  browserHome,
  browsingFor,
  closeKey,
  closesPanel,
  controlLine,
  dialogBar,
  downloadSize,
  hostLabel,
  isSecure,
  refreshBrowser,
  revealInDock,
  setBrowserPanel,
  shownAddress,
  tabLabel,
  useAppBrowser,
  useBrowserHome,
  useBrowserPanel,
  type AppBrowserState,
  type BrowserControl,
  type BrowserDialog,
  type BrowserDo,
  type DialogAnswer,
  type BrowserMissing,
  type BrowserTab,
  type ScreenFrame,
} from "@/lib/appBrowser";
import { t } from "@/lib/i18n";
import { sameAddress } from "@/lib/mentions";
import { tabsInScope, type TabScope } from "@/lib/dockActivity";
import { noteRecent, parseRecent, previewsFrom, RECENT_KEY } from "@/lib/previews";
import type { TerminalInfo } from "@/lib/useTerminalStream";
import { screenInput, type InputSender } from "./screenInput";
import { appExtensions, ExtensionsMenu, serverExtensions } from "./ExtensionsMenu";
import type { ExtensionViewState } from "@/lib/browserExtensions";
import { openSurfaces } from "@/lib/useEscape";

/** The server's word on the browser, for a page that does not have the
 * app's own; its "browser.app" frames keep it fresh after this. */
const loadFromServer = () => api("/api/browser");

/** The browser's state asked for again: for a window of its own, which
 * hears no events from a server's browser and asks on a timer instead. */
export const refreshBrowserState = () => refreshBrowser(loadFromServer);

/** The browser's state, wherever this page is. */
export function useBrowserState(): AppBrowserState | null {
  return useAppBrowser(loadFromServer);
}

/** Where the browser is: the app's own, the server's, or elsewhere. */
export function useBrowserWhere() {
  return useBrowserHome(loadFromServer);
}

const said = (answer: { ok?: boolean; error?: string; url?: string } | null) => {
  if (answer?.error) toast.error(answer.error);
  return answer;
};

const failed = (error: unknown) => {
  toast.error(error instanceof Error ? error.message : String(error));
  return null;
};

/** What the person does in the panel: asked of the app for its own
 * browser, of the server for one it keeps. */
/** Something done to the Bloks browser: a page, a tab, the wheel. */
export const act = (action: BrowserDo, arg?: string | DialogAnswer) =>
  browserHome() === "server"
    ? api("/api/browser/do", { method: "POST", body: JSON.stringify({ action, ...(arg === undefined ? {} : { arg }) }) }).then(said, failed)
    : (window.bloks?.browserDo?.(action, arg) ?? Promise.resolve(null)).then(said, failed);

/** A page of the server's browser in the person's own browser: only an
 * address crosses, never a sign-in. */
const openOutside = (url: string | undefined) => {
  if (url && /^https?:\/\//i.test(url)) window.open(url, "_blank", "noopener,noreferrer");
};

/**
 * A page the person asked to see from a chip in the chat: the tab that
 * still shows it, or a new tab at its address once it has closed, with
 * the panel open on it. Where this page has no browser it can drive (a
 * phone looking at the Mac's workspace), the address opens outside.
 */
export async function showPage(url: string, tabs: readonly BrowserTab[] | undefined): Promise<void> {
  const home = browserHome();
  if (home !== "own" && home !== "server") return openOutside(url);
  setBrowserPanel({ open: true });
  const tab = tabs?.find((t) => sameAddress(t.url, url));
  if (tab) {
    await act("selectTab", tab.id);
    return;
  }
  const made = await act("newTab");
  if (made?.ok) await act("navigate", url);
}

/** The app asking for the panel because an agent started browsing: the
 * person watches it happen rather than finding out after. */
export function useBrowserReveal() {
  useEffect(() => {
    if (!window.bloks?.onBrowserReveal) return;
    return window.bloks.onBrowserReveal(() => revealInDock());
  }, []);
}

/** Something drawn over the page (a dialog, a menu, the palette), which a
 * native view would otherwise cover. */
const OVER_THE_PAGE = '[role="dialog"],[role="alertdialog"],[role="menu"],[role="listbox"],[data-radix-popper-content-wrapper]';

function useSomethingOver(panel: HTMLElement | null, watching: boolean): boolean {
  const [over, setOver] = useState(false);
  useEffect(() => {
    if (!watching) return setOver(false);
    let frame = 0;
    const check = () => {
      frame = 0;
      const found = openSurfaces(OVER_THE_PAGE).some((el) => !panel?.contains(el));
      setOver((was) => (was === found ? was : found));
    };
    check();
    // at most once a frame: a streaming reply changes the page constantly
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(check);
    };
    const watch = new MutationObserver(soon);
    watch.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["role", "data-state"] });
    return () => {
      watch.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [panel, watching]);
  return over;
}

/**
 * The browser as a panel of the side dock (dock/SideDock.tsx), drawn where
 * this page can show it: the desktop app's own, or the one the server
 * keeps. `shown` is false while the dock is being resized or another panel
 * is in front, and the app's page view is then put out of sight.
 */
export function DockedBrowser({
  shown,
  botNames,
  agent,
  flat = false,
}: {
  shown: boolean;
  botNames?: Record<string, string>;
  /** The chat's agent, whose tabs the strip can be narrowed to. */
  agent?: { id: string; name: string };
  /** The dock's strip draws each page as a tab of its own: no strip here. */
  flat?: boolean;
}) {
  const { home } = useBrowserWhere();
  // a server's browser may have come to be since the page loaded
  useEffect(() => {
    if (shown) refreshBrowser(loadFromServer);
  }, [shown]);
  if (home !== "own" && home !== "server") return null;
  return <BrowserPanel resizing={!shown} botNames={botNames} onServer={home === "server"} agent={agent} flat={flat} />;
}

// Every tab, or only the chat's agent's (tabsInScope), kept on this device
// like the dock's width: it is about how this screen is used. One value
// for the whole window: the panel's menu sets it and the tab strip over
// the side panel reads it, and before they shared it the menu's tick
// changed nothing that showed.
const SCOPE_KEY = "bloks-browser-scope";
let scopeNow: TabScope = (() => {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem(SCOPE_KEY) === "agent" ? "agent" : "all";
  } catch {
    return "all";
  }
})();
const scopeListeners = new Set<() => void>();
function setTabScope(next: TabScope): void {
  if (next === scopeNow) return;
  scopeNow = next;
  try {
    localStorage.setItem(SCOPE_KEY, next);
  } catch {
    /* kept for this window only */
  }
  for (const listener of scopeListeners) listener();
}
export function useTabScope(): [TabScope, (next: TabScope) => void] {
  const scope = useSyncExternalStore(
    (listener) => {
      scopeListeners.add(listener);
      return () => void scopeListeners.delete(listener);
    },
    () => scopeNow,
    () => "all" as TabScope,
  );
  return [scope, setTabScope];
}

function BrowserPanel({
  resizing,
  botNames,
  onServer,
  agent,
  flat,
}: {
  resizing: boolean;
  botNames?: Record<string, string>;
  onServer: boolean;
  agent?: { id: string; name: string };
  flat: boolean;
}) {
  const state = useBrowserState();
  const { missing } = useBrowserWhere();
  // in a window of its own there is no store: no faces, no settings
  const store = useOptionalStore()?.state;
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  const page = useRef<HTMLDivElement>(null);
  const over = useSomethingOver(root, !onServer);
  const [shelf, setShelf] = useState(false);
  const active = state?.tabs.find((t) => t.id === state.activeTabId) ?? null;
  const line = controlLine(state?.control);
  const absent = onServer && missing !== null;
  // the extensions' own pages, the person's to open (ExtensionsMenu); a
  // server's browser shows the one open over the page (ExtensionView)
  const [extensions] = useState(() => (onServer ? serverExtensions() : appExtensions()));
  const [extensionView, setExtensionView] = useState<ExtensionViewState | null>(null);
  useEffect(() => {
    if (!onServer || absent) return;
    void api("/api/browser/extensions")
      .then((said) => setExtensionView((said as { view?: ExtensionViewState | null }).view ?? null))
      .catch(() => {});
  }, [onServer, absent]);

  // no page, or a new tab with nothing in it yet: what can be previewed
  const blank = !active || !active.url || active.url === "about:blank";
  // the pages shown here lately, for the empty tab to offer again
  useEffect(() => {
    if (!active?.url || active.loading) return;
    try {
      const next = noteRecent(parseRecent(localStorage.getItem(RECENT_KEY)), { url: active.url, title: active.title });
      localStorage.setItem(RECENT_KEY, JSON.stringify(next));
    } catch {
      /* kept for this window only, or not at all */
    }
  }, [active?.url, active?.loading]); // eslint-disable-line react-hooks/exhaustive-deps

  // Where the page goes, said to the app whenever it moves, and "nowhere"
  // while something is drawn over it, while the edge is dragged (the view
  // would lag the drag a frame behind) and once the panel is gone. A
  // server's browser draws its page here instead, and needs none of it.
  // a chosen viewport: the app lays the page out at it and fits it in
  const preset = useViewport();
  const report = useCallback(() => {
    if (onServer) return;
    const box = page.current?.getBoundingClientRect();
    // a blank tab shows what can be previewed instead of an empty page
    const hidden = !box || over || resizing || blank || document.visibilityState === "hidden";
    const chosen = viewportOf(preset);
    void window.bloks?.browserBounds?.(
      hidden ? null : { x: box.left, y: box.top, width: box.width, height: box.height, ...(chosen.size ? { emulate: { ...chosen.size, mobile: Boolean(chosen.mobile) } } : {}) },
    );
  }, [over, resizing, onServer, blank, preset]);
  useLayoutEffect(() => {
    if (onServer) return;
    let frame = 0;
    const soon = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(report);
    };
    soon();
    const watch = new ResizeObserver(soon);
    if (page.current) watch.observe(page.current);
    window.addEventListener("resize", soon);
    document.addEventListener("visibilitychange", soon);
    return () => {
      cancelAnimationFrame(frame);
      watch.disconnect();
      window.removeEventListener("resize", soon);
      document.removeEventListener("visibilitychange", soon);
    };
  }, [report, state?.activeTabId, shelf, line?.text, active?.dialog?.id, onServer]);
  useEffect(() => () => void (onServer ? undefined : window.bloks?.browserBounds?.(null)), [onServer]);

  // a download starting opens the shelf, so it is seen arriving
  const newest = state?.downloads[0]?.id;
  const seenNewest = useRef(newest);
  useEffect(() => {
    if (newest && newest !== seenNewest.current) setShelf(true);
    seenNewest.current = newest;
  }, [newest]);

  const close = () => setBrowserPanel({ open: false });
  // The person's own last tab closed, here or on another screen of theirs:
  // the panel goes with it. An agent's closing it stays open on the empty
  // page (closesPanel). The close it opened already knowing of changes
  // nothing.
  const seenClose = useRef<string | null>(null);
  useEffect(() => {
    if (!state) return;
    const was = seenClose.current;
    seenClose.current = closeKey(state.closed);
    if (was !== null && closesPanel(state.closed, was)) close();
  }, [state?.closed]); // eslint-disable-line react-hooks/exhaustive-deps
  const allTabs = state?.tabs ?? [];
  const [scope, setScope] = useTabScope();
  const tabs = tabsInScope(allTabs, scope, agent?.id, state?.activeTabId ?? null);
  const hiddenTabs = allTabs.length - tabs.length;
  const nameOf = (botId: string, fallback: string) => botNames?.[botId] ?? fallback;

  return (
    <div ref={setRoot} role="region" aria-label={t("browserPanel.bloksBrowser")} className="flex h-full min-h-0 w-full min-w-0 flex-col bg-card">
      <div hidden={flat} className="flex h-[38px] shrink-0 items-center gap-1 px-1.5">
        <Tabs tabs={tabs} activeId={state?.activeTabId ?? null} faces={store?.bots ?? []} nameOf={nameOf} />
        <HeaderButton label={t("browserPanel.newTab")} disabled={absent} onClick={() => void act("newTab")}>
          <Plus size={16} />
        </HeaderButton>
        <div className="min-w-2 flex-1 self-stretch" />
        {agent && (
          <HeaderButton
            label={
              scope === "agent"
                ? t("browserPanel.scope.agentOn", { name: agent.name, count: hiddenTabs })
                : t("browserPanel.scope.agentOff", { name: agent.name })
            }
            pressed={scope === "agent"}
            onClick={() => setScope(scope === "agent" ? "all" : "agent")}
          >
            <Bot size={15} />
          </HeaderButton>
        )}
      </div>

      <div className={cn("flex shrink-0 items-center gap-1 px-2 py-1.5", !flat && "border-t")}>
        <HeaderButton label={t("common.back")} disabled={!active?.canGoBack} onClick={() => void act("back")}>
          <ArrowLeft size={15} />
        </HeaderButton>
        <HeaderButton label={t("browserPanel.forward")} disabled={!active?.canGoForward} onClick={() => void act("forward")}>
          <ArrowRight size={15} />
        </HeaderButton>
        <HeaderButton label={active?.loading ? t("browserPanel.stopLoading") : t("browserPanel.reload")} disabled={!active} onClick={() => void act(active?.loading ? "stop" : "reload")}>
          {active?.loading ? <X size={15} /> : <RotateCw size={15} />}
        </HeaderButton>
        <AddressBar key={active?.id ?? "none"} tab={active} disabled={absent} />
        {/* the extensions, the servers the agent started, and the rest in
            one menu, so the row stays the page's own */}
        {extensions && !absent && <ExtensionsMenu source={extensions} onOpened={(view) => onServer && setExtensionView(view)} />}
        {agent && <ServersMenu agent={agent} tabs={state?.tabs} />}
        <BrowserMore
          url={active?.url}
          onOpenOutside={() => (onServer ? openOutside(active?.url) : void act("openExternal"))}
          shelf={shelf}
          onShelf={() => setShelf((s) => !s)}
          downloading={Boolean(state?.downloads.some((d) => d.state === "progressing"))}
          agent={agent}
          scope={scope}
          onScope={setScope}
          hidden={hiddenTabs}
        />
      </div>

      {line && (
        <div
          role="status"
          className={cn(
            "flex shrink-0 items-center gap-2 border-t px-3 py-1.5 text-small",
            line.tone === "agent" ? "bg-brand-soft text-foreground" : "bg-muted text-foreground",
          )}
        >
          {line.tone === "agent" ? (
            <span aria-hidden className="relative flex size-2 shrink-0">
              <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-60" />
              <span className="relative inline-flex size-2 rounded-full bg-brand" />
            </span>
          ) : (
            <Hand size={13} className="shrink-0 text-muted-foreground" aria-hidden />
          )}
          <span className="min-w-0 flex-1 truncate">{line.text}</span>
          <Button size="sm" variant={line.action === "takeOver" ? "secondary" : "brand"} className="h-6 shrink-0 px-2.5 text-small" onClick={() => void act(line.action)}>
            {line.action === "takeOver" ? t("browserPanel.takeOver") : t("browserPanel.giveBack")}
          </Button>
        </div>
      )}

      {active?.dialog && <DialogBar key={active.dialog.id} dialog={active.dialog} url={active.url} control={state?.control} />}

      {/* where the page goes: the app's view over it, or the server's
          pictures in it; what shows here otherwise is only ever seen when
          there is no page, or something is drawn over it */}
      <div ref={page} className="relative min-h-0 flex-1 overflow-hidden border-t bg-background">
        {absent ? (
          <NoBrowserHere missing={missing!} />
        ) : blank ? (
          <EmptyTab agent={agent} tabs={state?.tabs} />
        ) : onServer ? (
          <Screen tab={active} control={state?.control} />
        ) : over ? (
          <div className="flex h-full items-center justify-center px-6 text-center text-small text-muted-foreground">
            {t("browserPanel.thePageIsHiddenWhile")}
          </div>
        ) : null}
        {/* a server's browser is sized to this box even before a page is
            open, so the first one lays out at the panel's width */}
        {onServer && !absent && <SizeReporter />}
        {onServer && extensionView && (
          <ExtensionView key={`${extensionView.slug}:${extensionView.page}`} view={extensionView} onClose={() => setExtensionView(null)} />
        )}
      </div>

      {shelf && <Shelf downloads={state?.downloads ?? []} onServer={onServer} onClose={() => setShelf(false)} />}
    </div>
  );
}

/** The chat's agent's own terminal tabs, asked again every few seconds
 * while `on`, for the addresses they printed (src/lib/previews.ts). */
function useAgentShells(agentId: string | undefined, on = true): TerminalInfo[] {
  const [shells, setShells] = useState<TerminalInfo[]>([]);
  useEffect(() => {
    if (!agentId || !on) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = () => {
      api(`/api/bots/${agentId}/terminals`)
        .then((r: { terminals?: TerminalInfo[] }) => live && setShells(Array.isArray(r.terminals) ? r.terminals : []))
        // a device that cannot reach this computer's shells has none to offer
        .catch(() => {})
        .finally(() => {
          if (live) timer = setTimeout(ask, 4_000);
        });
    };
    ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [agentId, on]);
  return shells;
}

const MENU_TRIGGER =
  "relative flex size-7 shrink-0 items-center justify-center rounded-md text-muted-foreground outline-none transition-[background-color,color,scale] duration-150 ease-out hover:bg-accent hover:text-foreground active:scale-[0.96] data-[state=open]:bg-accent data-[state=open]:text-foreground";

const VIEWPORT_ICON: Record<ViewportPreset, ReactNode> = {
  responsive: <ViewportResponsive size={15} />,
  mobile: <ViewportPhone size={15} />,
  tablet: <ViewportTablet size={15} />,
  "4:3": <ViewportMonitor size={15} />,
  "16:10": <ViewportLaptop size={15} />,
};

const viewportName = (id: ViewportPreset) => t(viewportOf(id).label);

/** The viewports as choices in a menu, the one in use ticked, each with
 * its size or its shape. */
function ViewportItems() {
  const now = useViewport();
  return (
    <>
      {VIEWPORTS.map((v) => (
        <DropdownMenuItem key={v.id} role="menuitemradio" aria-checked={now === v.id} onSelect={() => setViewport(v.id)} className="gap-3">
          <span className="flex-1">{t(v.label)}</span>
          {now === v.id && <Check size={15} className="shrink-0 text-brand-ink" />}
          {v.size && <span className="shrink-0 text-caption tabular-nums text-muted-foreground">{v.note ?? sizeWords(v.size)}</span>}
        </DropdownMenuItem>
      ))}
    </>
  );
}

/** The viewport, from the minimized browser's header: its icon says which. */
export function MiniViewport() {
  const now = useViewport();
  const label = t("browserViewport.button", { name: viewportName(now) });
  return (
    <DropdownMenu modal={false}>
      <Tip label={label}>
        <DropdownMenuTrigger aria-label={label} className={MINI_BUTTON}>
          {VIEWPORT_ICON[now]}
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="min-w-[230px]">
        <ViewportItems />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The minimized browser's shape: the chosen viewport's, or the page's
 * usual one at the panel's own size. */
export function useMiniAspect(): number {
  const chosen = viewportOf(useViewport());
  return chosen.size ? chosen.size.height / chosen.size.width : 0.62;
}

/** The page in front, saved as a picture: the app's own browser takes it
 * at full size, a server's gives the picture it shows the panel. */
async function saveScreenshot(url?: string) {
  try {
    let data: string | null = null;
    let type = "image/png";
    if (browserHome() === "server") {
      const got = (await api("/api/browser/screen?after=0")) as { jpeg?: string };
      if (got.jpeg) {
        data = got.jpeg;
        type = "image/jpeg";
      }
    } else {
      const got = (await window.bloks?.browserDo?.("screenshot")) as { png?: string } | null | undefined;
      data = got?.png ?? null;
    }
    if (!data) throw new Error(t("browserPanel.screenshotNone"));
    const link = document.createElement("a");
    link.href = `data:${type};base64,${data}`;
    link.download = `${hostLabel(url) || "page"}-${new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-")}.${type === "image/png" ? "png" : "jpg"}`;
    link.click();
    toast.success(t("browserPanel.screenshotSaved"));
  } catch (e) {
    toast.error((e as Error).message || t("browserPanel.screenshotNone"));
  }
}

/** Every site's cookies and stored data forgotten, on a yes: signed out of
 * everything this browser was signed in to. */
async function clearBrowsing() {
  const yes = await confirm({
    title: t("browserPanel.clearTitle"),
    body: t("browserPanel.clearBody"),
    confirmLabel: t("browserPanel.clearData"),
    destructive: true,
  });
  if (!yes) return;
  const said = (await act("forgetSites")) as { error?: string } | null | undefined;
  if (said && "error" in said && said.error) toast.error(said.error);
  else toast.success(t("browserPanel.cleared"));
}

/** The servers the chat's agent started in its terminal tabs, by the
 * addresses they printed, each opened here with a click. */
function ServersMenu({ agent, tabs }: { agent: { id: string; name: string }; tabs?: readonly BrowserTab[] }) {
  const [open, setOpen] = useState(false);
  const shells = useAgentShells(agent.id, open);
  const servers = previewsFrom(shells, []);
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={setOpen}>
      <Tip label={t("browserPanel.servers")}>
        <DropdownMenuTrigger aria-label={t("browserPanel.servers")} className={MENU_TRIGGER}>
          <Server size={15} />
        </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="w-[280px]">
        <DropdownMenuLabel>{t("browserPanel.servers")}</DropdownMenuLabel>
        {servers.length === 0 ? (
          <p className="px-2 pb-2 pt-0.5 text-pretty text-small text-muted-foreground">{t("browserPanel.serversNone", { name: agent.name })}</p>
        ) : (
          servers.map((p) => (
            <DropdownMenuItem key={p.url} onSelect={() => void showPage(p.url, tabs)} aria-label={t("browserPanel.previewOpen", { url: shownAddress(p.url) })}>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono text-small text-foreground">{shownAddress(p.url)}</span>
                {p.from.kind === "terminal" && <span className="truncate text-caption text-muted-foreground">{p.from.title}</span>}
              </span>
              <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-accent text-foreground">
                <Play size={12} />
              </span>
            </DropdownMenuItem>
          ))
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** The browser's other actions, in one menu at the end of its row: the
 * page elsewhere, its address, the downloads, whose tabs show. */
function BrowserMore({
  url,
  onOpenOutside,
  shelf,
  onShelf,
  downloading,
  agent,
  scope,
  onScope,
  hidden,
}: {
  url?: string;
  onOpenOutside: () => void;
  shelf: boolean;
  onShelf: () => void;
  downloading: boolean;
  agent?: { id: string; name: string };
  scope: TabScope;
  onScope: (next: TabScope) => void;
  hidden: number;
}) {
  const dispatch = useOptionalStore()?.dispatch;
  const page = hostLabel(url) ? url : undefined;
  const viewport = useViewport();
  return (
    <DropdownMenu modal={false}>
      <Tip label={t("browserPanel.more")}>
      <DropdownMenuTrigger aria-label={t("browserPanel.more")} className={MENU_TRIGGER}>
        <MoreHorizontal size={16} />
        {downloading && <span aria-hidden className="absolute right-1 top-1 size-1.5 animate-pulse rounded-full bg-brand" />}
      </DropdownMenuTrigger>
      </Tip>
      <DropdownMenuContent align="end" className="min-w-[240px]">
        <DropdownMenuItem disabled={!page} onSelect={onOpenOutside}>
          <ExternalLink />
          {t("browserPanel.openInYourBrowser")}
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={!page}
          onSelect={() =>
            void navigator.clipboard
              .writeText(page!)
              .then(() => toast.success(t("browserPanel.linkCopied")))
              .catch(() => toast.error(t("browserPanel.linkNotCopied")))
          }
        >
          <Copy />
          {t("browserPanel.copyLink")}
        </DropdownMenuItem>
        <DropdownMenuItem disabled={!page} onSelect={() => void saveScreenshot(url)}>
          <Camera />
          {t("browserPanel.saveScreenshot")}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuSub>
          <DropdownMenuSubTrigger icon={VIEWPORT_ICON[viewport]} value={viewportName(viewport)}>
            {t("browserViewport.title")}
          </DropdownMenuSubTrigger>
          <DropdownMenuSubContent className="min-w-[230px]">
            <ViewportItems />
          </DropdownMenuSubContent>
        </DropdownMenuSub>
        <DropdownMenuCheckboxItem checked={shelf} onCheckedChange={onShelf}>
          <span className="flex-1">{t("browserPanel.downloads")}</span>
          {downloading && <span className="text-caption text-muted-foreground">{t("browserPanel.downloading")}</span>}
        </DropdownMenuCheckboxItem>
        {agent && (
          <DropdownMenuCheckboxItem checked={scope === "agent"} onCheckedChange={(on) => onScope(on ? "agent" : "all")}>
            <span className="flex-1">{t("browserPanel.onlyAgentTabs", { name: agent.name })}</span>
            {scope === "agent" && hidden > 0 && <span className="text-caption tabular-nums text-muted-foreground">{t("browserPanel.hiddenCount", { count: hidden })}</span>}
          </DropdownMenuCheckboxItem>
        )}
        <DropdownMenuSeparator />
        {dispatch && (
          <DropdownMenuItem onSelect={() => dispatch({ type: "toggleAppSettings", open: true, page: "browser" })}>
            <Settings />
            {t("browserPanel.browserSettings")}
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onSelect={() => void clearBrowsing()} className="text-destructive focus:text-destructive">
          <Trash2 />
          {t("browserPanel.clearData")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/**
 * A tab with nothing in it: what Bloks knows can be previewed, each with
 * an Open button. The addresses on this computer the chat's agent's own
 * terminal tabs printed (a dev server it started), then the pages shown
 * here lately (src/lib/previews.ts). Asked again every few seconds while
 * shown, since a server says it is ready a moment after it starts.
 */
function EmptyTab({ agent, tabs }: { agent?: { id: string; name: string }; tabs?: readonly BrowserTab[] }) {
  const shells = useAgentShells(agent?.id);
  const recent = (() => {
    try {
      return parseRecent(localStorage.getItem(RECENT_KEY));
    } catch {
      return [];
    }
  })();
  const offered = previewsFrom(shells, recent);
  return (
    <div className="flex h-full flex-col items-center justify-center gap-4 overflow-y-auto px-6 py-8 text-center">
      <div className="flex flex-col items-center gap-1.5">
        <div className="mb-1 flex size-9 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <Globe size={18} />
        </div>
        <p className="text-ui font-medium text-foreground">{t("browserPanel.nothingOpenYet")}</p>
        <p className="max-w-[40ch] text-pretty text-body text-muted-foreground">{t("browserPanel.previewHint")}</p>
      </div>
      {offered.length > 0 && (
        <ul aria-label={t("browserPanel.previews")} className="w-full max-w-[420px] divide-y rounded-xl border bg-card text-left">
          {offered.map((p) => (
            <li key={p.url} className="flex items-center gap-2.5 px-3 py-2">
              <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                {p.from.kind === "terminal" ? <SquareTerminal size={13} /> : <History size={13} />}
              </span>
              <span className="flex min-w-0 flex-1 flex-col">
                <span className="truncate font-mono text-small text-foreground">{shownAddress(p.url)}</span>
                <span className="truncate text-caption text-muted-foreground">
                  {p.from.kind === "terminal"
                    ? t("browserPanel.previewFromTab", { name: p.from.agent, tab: p.from.title })
                    : (p.from.title ?? t("browserPanel.previewRecent"))}
                </span>
              </span>
              <Button size="sm" variant="secondary" className="h-7 shrink-0 gap-1 px-2.5" onClick={() => void showPage(p.url, tabs)} aria-label={t("browserPanel.previewOpen", { url: shownAddress(p.url) })}>
                <Play size={12} />
                {t("browserPanel.open")}
              </Button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Why a server has no browser to show, and what would give it one. */
function NoBrowserHere({ missing }: { missing: BrowserMissing }) {
  return (
    <div role="status" className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
      <div className="mb-1 flex size-9 items-center justify-center rounded-xl bg-muted text-muted-foreground">
        <Globe size={18} />
      </div>
      <p className="text-ui font-medium text-foreground">{missing === "off" ? t("browserPanel.turnedOffOnServer") : t("browserPanel.noChromeOnServer")}</p>
      <p className="max-w-[44ch] text-pretty text-body text-muted-foreground">
        {missing === "off" ? t("browserPanel.turnedOffBody") : missing === "path" ? t("browserPanel.wrongChromeBody") : t("browserPanel.noChromeBody")}
      </p>
    </div>
  );
}

/**
 * A page's alert, confirm, prompt or "leave this page?", over the page
 * rather than on it: in the app the page is a view nothing can be drawn
 * over, and a server's headless Chrome draws no dialog at all. Answered
 * here while the person has the wheel; while an agent drives, it is the
 * agent's to answer, and the bar says it waits. Never takes the focus:
 * it may come up while the person is typing in the chat.
 */
function DialogBar({ dialog, url, control }: { dialog: BrowserDialog; url: string; control: BrowserControl | undefined }) {
  const bar = dialogBar(dialog, url, control);
  const [text, setText] = useState(dialog.defaultPrompt ?? "");
  const [busy, setBusy] = useState(false);
  const id = useId();
  const answer = async (accept: boolean) => {
    if (busy) return;
    setBusy(true);
    const said = await act("answerDialog", { id: dialog.id, accept, ...(bar.field && accept ? { text } : {}) });
    setBusy(false);
    // the app had to stay on the page before anybody was asked: the yes
    // lets the next try through, and the person makes it
    if (accept && dialog.again && said && !said.error) toast(t("browserPanel.dialog.again"));
  };
  return (
    <section
      role="alertdialog"
      aria-modal="false"
      aria-labelledby={`${id}-title`}
      aria-describedby={bar.body ? `${id}-body` : undefined}
      className="shrink-0 border-t bg-muted px-3 py-2"
    >
      <div className="flex items-start gap-2">
        <MessageSquare size={13} className="mt-[3px] shrink-0 text-muted-foreground" aria-hidden />
        <div className="min-w-0 flex-1">
          <p id={`${id}-title`} className="truncate text-small font-medium text-foreground">
            {bar.title}
          </p>
          {bar.body && (
            <p id={`${id}-body`} className="mt-0.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-body text-foreground">
              {bar.body}
            </p>
          )}
          {bar.waiting && <p className="mt-1 text-small text-muted-foreground">{bar.waiting}</p>}
        </div>
      </div>
      {!bar.waiting && (
        <form
          className="mt-2 flex flex-wrap items-center justify-end gap-1.5"
          onSubmit={(e) => {
            e.preventDefault();
            void answer(true);
          }}
        >
          {bar.field && (
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.preventDefault();
                  void answer(false);
                }
              }}
              maxLength={2000}
              spellCheck={false}
              autoComplete="off"
              aria-label={t("browserPanel.dialog.answer")}
              className="h-7 min-w-0 flex-1 basis-40 rounded-md border border-input bg-background px-2 text-body text-foreground outline-none transition-[border-color] duration-150 placeholder:text-muted-foreground focus-visible:border-ring/60"
            />
          )}
          {bar.dismiss && (
            <Button type="button" size="sm" variant="ghost" className="h-6 px-2.5 text-small" disabled={busy} onClick={() => void answer(false)}>
              {bar.dismiss}
            </Button>
          )}
          <Button type="submit" size="sm" variant="brand" className="h-6 px-2.5 text-small" disabled={busy}>
            {bar.accept}
          </Button>
        </form>
      )}
    </section>
  );
}

// ── the server's browser, as pictures ──────────────────────────────────

/** The box's size, said to the server whenever it settles, which every
 * tab there lays out at. Measured on a layer of its own that fills the
 * box, which is there by the time this looks, as the box's own ref is
 * not yet. */
function SizeReporter() {
  const layer = useRef<HTMLDivElement>(null);
  // a chosen viewport is the size the page lays out at, whatever the box
  const preset = useViewport();
  useLayoutEffect(() => {
    const box = layer.current;
    if (!box) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let last = "";
    const say = () => {
      const rect = box.getBoundingClientRect();
      const width = Math.floor(rect.width);
      const height = Math.floor(rect.height);
      const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
      const chosen = viewportOf(preset);
      const key = `${width}x${height}@${scale}:${preset}`;
      if (width < 200 || height < 150 || key === last) return;
      last = key;
      const body = chosen.size ? { ...chosen.size, scale, mobile: Boolean(chosen.mobile) } : { width, height, scale };
      void api("/api/browser/viewport", { method: "POST", body: JSON.stringify(body) }).catch(() => {
        last = "";
      });
    };
    const soon = () => {
      clearTimeout(timer);
      timer = setTimeout(say, 200);
    };
    say();
    const watch = new ResizeObserver(soon);
    watch.observe(box);
    return () => {
      clearTimeout(timer);
      watch.disconnect();
    };
  }, [preset]);
  return <div ref={layer} aria-hidden className="pointer-events-none absolute inset-0" />;
}

/**
 * The shown tab, as the server's latest picture of it, and the person's
 * hands on it. Pictures are asked for one after another while the panel
 * is seen, each answered as soon as the page changes, so a slow line gets
 * fewer of them rather than a queue. A click takes the keyboard too, by a
 * field nobody sees, so typing, pasting and composing all reach the page.
 * On a touch screen a tap is a click, a swipe scrolls, and the keyboard
 * comes up only when asked for, not with every tap on a link.
 */
function Screen({ tab, control }: { tab: BrowserTab; control: BrowserControl | undefined }) {
  return (
    <Surface
      label={tabLabel(tab)}
      screenPath="/api/browser/screen"
      inputPath="/api/browser/input"
      frameFor={tab.id}
      drives={control?.by === "agent"}
    />
  );
}

/**
 * A page of the server's browser as pictures, and the person's hands on
 * it: the shown tab (Screen), or an extension's own page open for them
 * (ExtensionView). `frameFor` is the picture's tab, when it names one;
 * `onClosed` hears that the page is gone.
 */
function Surface({
  label,
  screenPath,
  inputPath,
  frameFor,
  drives: agentDrives,
  onClosed,
}: {
  label: string;
  screenPath: string;
  inputPath: string;
  frameFor?: string;
  drives: boolean;
  onClosed?: () => void;
}) {
  const [frame, setFrame] = useState<ScreenFrame | null>(null);
  const [typing, setTyping] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  const keys = useRef<HTMLTextAreaElement>(null);
  const drives = useRef(false);
  drives.current = agentDrives;
  const closed = useRef(onClosed);
  closed.current = onClosed;
  const touch = useRef<{ id: number; x: number; y: number; lastX: number; lastY: number; moved: boolean } | null>(null);
  const fitNow = useRef({ left: 0, top: 0, scale: 1 });
  const coarse = typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches;

  useEffect(() => {
    let stopped = false;
    let after = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const next = async () => {
      if (stopped) return;
      if (document.visibilityState !== "visible") {
        timer = setTimeout(next, 600);
        return;
      }
      try {
        const got = (await api(`${screenPath}?after=${after}`)) as Partial<ScreenFrame> & { closed?: boolean };
        if (stopped) return;
        if (got.closed) {
          closed.current?.();
          return;
        }
        if (typeof got.jpeg === "string" && typeof got.seq === "number") {
          after = got.seq;
          setFrame(got as ScreenFrame);
        }
        void next();
      } catch {
        if (!stopped) timer = setTimeout(next, 2000);
      }
    };
    void next();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [screenPath]);

  // one queue for everything the person does, sent a batch at a time
  const send = useRef<InputSender | null>(null);
  useEffect(() => {
    const sender = screenInput((events) => api(inputPath, { method: "POST", body: JSON.stringify({ events }) }));
    send.current = sender;
    return () => sender.stop();
  }, [inputPath]);

  // the wheel, which React only hears passively
  useEffect(() => {
    const el = surface.current;
    if (!el) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      if (drives.current) return;
      const lines = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? el.clientHeight : 1;
      send.current?.wheel({ ...pointOn(el, e, fitNow.current), dx: e.deltaX * lines, dy: e.deltaY * lines, mods: modsOf(e) });
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, []);

  const click = (at: { x: number; y: number }, mods: number) => {
    for (const type of ["down", "up"] as const) send.current?.mouse({ type, ...at, button: "left", buttons: type === "down" ? 1 : 0, clicks: 1, mods });
  };

  const shown = frame && (frameFor === undefined || frame.tab === frameFor) ? frame : null;
  // A page at the panel's size fills it; one at a chosen viewport larger
  // than the panel is drawn smaller to fit, in the middle, and the
  // pointer is read back to the page's own scale (pointOn).
  const [box, setBox] = useState({ width: 0, height: 0 });
  useLayoutEffect(() => {
    const el = surface.current;
    if (!el) return;
    const measure = () => setBox({ width: el.clientWidth, height: el.clientHeight });
    measure();
    const watch = new ResizeObserver(measure);
    watch.observe(el);
    return () => watch.disconnect();
  }, []);
  const fit = shown && box.width ? fitIn(box, { width: shown.width, height: shown.height }) : { scale: 1, left: 0, top: 0 };
  fitNow.current = fit;
  return (
    <div
      ref={surface}
      role="application"
      aria-roledescription={t("browserPanel.pageRole")}
      aria-label={label}
      className={cn("absolute inset-0 touch-none select-none overflow-hidden", typing && "shadow-[inset_0_0_0_2px_var(--ring)]")}
      onPointerDown={(e) => {
        if (e.pointerType === "mouse" && e.button > 2) return;
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        const at = pointOn(e.currentTarget, e, fitNow.current);
        if (e.pointerType === "touch") {
          touch.current = { id: e.pointerId, ...at, lastX: at.x, lastY: at.y, moved: false };
          return;
        }
        keys.current?.focus({ preventScroll: true });
        send.current?.mouse({ type: "down", ...at, button: buttonOf(e.button), buttons: e.buttons, clicks: Math.min(3, Math.max(1, e.detail || 1)), mods: modsOf(e) });
      }}
      onPointerMove={(e) => {
        const at = pointOn(e.currentTarget, e, fitNow.current);
        const held = touch.current;
        if (e.pointerType === "touch") {
          if (!held || held.id !== e.pointerId) return;
          if (Math.hypot(at.x - held.x, at.y - held.y) > 8) held.moved = true;
          // a swipe moves the page the way a finger drags it
          if (held.moved && !drives.current) send.current?.wheel({ ...at, dx: held.lastX - at.x, dy: held.lastY - at.y, mods: 0 });
          held.lastX = at.x;
          held.lastY = at.y;
          return;
        }
        // a pointer resting on the page while an agent drives is somebody
        // watching, and is not sent
        if (drives.current && !e.buttons) return;
        send.current?.mouse({ type: "move", ...at, button: e.buttons ? "left" : "none", buttons: e.buttons, clicks: 0, mods: modsOf(e) });
      }}
      onPointerUp={(e) => {
        if (e.pointerType === "touch") {
          const held = touch.current;
          touch.current = null;
          if (held && held.id === e.pointerId && !held.moved) click({ x: held.x, y: held.y }, 0);
          return;
        }
        send.current?.mouse({ type: "up", ...pointOn(e.currentTarget, e, fitNow.current), button: buttonOf(e.button), buttons: e.buttons, clicks: Math.min(3, Math.max(1, e.detail || 1)), mods: modsOf(e) });
      }}
      onPointerCancel={() => {
        touch.current = null;
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {shown ? (
        <img
          src={`data:image/jpeg;base64,${shown.jpeg}`}
          alt=""
          draggable={false}
          className="pointer-events-none absolute left-0 top-0 max-w-none origin-top-left"
          style={{ width: shown.width, height: shown.height, transform: `translate(${fit.left}px, ${fit.top}px) scale(${fit.scale})` }}
        />
      ) : (
        <div className="flex h-full items-center justify-center text-muted-foreground">
          <Loader2 size={18} className="animate-spin" aria-label={t("browserPanel.loadingThePage")} />
        </div>
      )}
      <textarea
        ref={keys}
        aria-label={t("browserPanel.typeIntoThePage")}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        className="absolute bottom-0 left-0 size-px resize-none overflow-hidden border-0 bg-transparent p-0 text-transparent opacity-0"
        onFocus={() => setTyping(true)}
        onBlur={() => setTyping(false)}
        onKeyDown={(e) => {
          const key = keyFrom(e);
          if (!key) return;
          e.preventDefault();
          send.current?.key({ ...key, type: "down" });
        }}
        onKeyUp={(e) => {
          const key = keyFrom(e);
          if (key) send.current?.key({ ...key, type: "up" });
        }}
        onPaste={(e) => {
          e.preventDefault();
          const text = e.clipboardData.getData("text/plain");
          if (text) send.current?.text(text);
        }}
        onInput={(e) => {
          // a phone's keyboard, or a word composed in another script:
          // what it settled on, as text
          const field = e.currentTarget;
          if ((e.nativeEvent as InputEvent).isComposing) return;
          if (field.value) send.current?.text(field.value);
          field.value = "";
        }}
        onCompositionEnd={(e) => {
          const field = e.currentTarget;
          if (field.value) send.current?.text(field.value);
          field.value = "";
        }}
      />
      {coarse && (
        <div className="absolute bottom-2 right-2" onPointerDown={(e) => e.stopPropagation()}>
          <HeaderButton
            label={t("browserPanel.typeIntoThePage")}
            pressed={typing}
            onClick={() => (typing ? keys.current?.blur() : keys.current?.focus({ preventScroll: true }))}
            className="size-9 border bg-card shadow-[0_1px_3px_var(--shadow-color)]"
          >
            <Keyboard size={17} />
          </HeaderButton>
        </div>
      )}
    </div>
  );
}

/**
 * An extension's popup or options page, open for the person in a server's
 * browser: pictures of a page of its own over the panel, the popup under
 * the extensions button, the options page over the whole page. Its
 * routes are the person's (server/browser-extension-routes.ts); no agent
 * sees it.
 */
function ExtensionView({ view, onClose }: { view: ExtensionViewState; onClose: () => void }) {
  const popup = view.page === "popup";
  const title = popup ? view.name : t("browserPanel.extensionOptions", { name: view.name });
  const close = () => {
    onClose();
    void api("/api/browser/extensions/view/close", { method: "POST" }).catch(() => {});
  };
  return (
    <section
      aria-label={title}
      className={cn(
        "absolute z-10 flex flex-col overflow-hidden bg-card",
        popup ? "right-2 top-2 max-h-[calc(100%-16px)] max-w-[calc(100%-16px)] rounded-xl border shadow-lg shadow-(color:--shadow-color)" : "inset-0",
      )}
      style={popup ? { width: view.width } : undefined}
    >
      <div className="flex h-8 shrink-0 items-center gap-2 border-b pl-2.5 pr-1 text-small">
        <Puzzle size={13} className="shrink-0 text-muted-foreground" aria-hidden />
        <span className="min-w-0 flex-1 truncate font-medium text-foreground">{title}</span>
        <span className="shrink-0 text-muted-foreground">{t("browserPanel.extensionViewOnlyYou")}</span>
        <HeaderButton label={t("browserPanel.closeExtensionPage", { name: view.name })} onClick={close} className="size-6">
          <X size={13} />
        </HeaderButton>
      </div>
      {/* a popup is its own height, shrinking to fit a short panel; an
          options page fills what is left under the bar */}
      <div className={cn("relative min-h-0", popup ? "flex-initial" : "flex-1")} style={popup ? { height: view.height } : undefined}>
        <Surface label={title} screenPath="/api/browser/extensions/view/screen" inputPath="/api/browser/extensions/view/input" drives={false} onClosed={onClose} />
      </div>
    </section>
  );
}

/** Where on the page, in its own pixels: the picture is drawn at them. */
/** Where on the page a pointer is: inside the box, less where the page
 * sits in it, back to the page's own scale when it is drawn smaller
 * (a viewport larger than the box, src/lib/browserViewport.ts). */
function pointOn(el: HTMLElement, e: { clientX: number; clientY: number }, fit = { left: 0, top: 0, scale: 1 }) {
  const box = el.getBoundingClientRect();
  return {
    x: Math.max(0, Math.round((e.clientX - box.left - fit.left) / fit.scale)),
    y: Math.max(0, Math.round((e.clientY - box.top - fit.top) / fit.scale)),
  };
}

const buttonOf = (button: number) => (button === 1 ? "middle" : button === 2 ? "right" : "left") as "left" | "middle" | "right";

/** The protocol's modifier bits: Alt 1, Control 2, Meta 4, Shift 8. */
const modsOf = (e: { altKey: boolean; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean }) =>
  (e.altKey ? 1 : 0) | (e.ctrlKey ? 2 : 0) | (e.metaKey ? 4 : 0) | (e.shiftKey ? 8 : 0);

/** Shortcuts that edit what is on the page, sent there; every other one
 * with Command stays the app's (a new window, the palette, quitting). */
const PAGE_SHORTCUTS = new Set(["a", "c", "x", "z", "y"]);

/** A key to send the page, or null for one the field or the app keeps:
 * a paste (which arrives as text), a key mid-composition, the app's own
 * Command shortcuts. */
function keyFrom(e: KeyboardEvent<HTMLTextAreaElement>) {
  const native = e.nativeEvent;
  if (native.isComposing || e.key === "Process" || e.key === "Unidentified" || e.keyCode === 229) return null;
  const lower = e.key.toLowerCase();
  if ((e.metaKey || e.ctrlKey) && lower === "v") return null;
  if (e.metaKey && !PAGE_SHORTCUTS.has(lower)) return null;
  const printable = e.key.length === 1 && !e.ctrlKey && !e.metaKey;
  const text = printable ? e.key : e.key === "Enter" ? "\r" : undefined;
  return { key: e.key, code: e.code, keyCode: e.keyCode, ...(text ? { text } : {}), mods: modsOf(e), repeat: e.repeat };
}

function Tabs({
  tabs,
  activeId,
  faces,
  nameOf,
}: {
  tabs: BrowserTab[];
  activeId: string | null;
  faces: NonNullable<ReturnType<typeof useOptionalStore>>["state"]["bots"];
  nameOf: (botId: string, fallback: string) => string;
}) {
  const ids = tabs.map((t) => t.id);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const at = activeId ? ids.indexOf(activeId) : -1;
    const by = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!by || at < 0 || ids.length < 2) return;
    e.preventDefault();
    const next = ids[(at + by + ids.length) % ids.length];
    void act("selectTab", next);
    document.getElementById(`browser-tab-${next}`)?.focus();
  };
  return (
    <div role="tablist" aria-label={t("browserPanel.browserTabs")} className="flex min-w-0 items-center gap-0.5 overflow-x-auto [scrollbar-width:none]" onKeyDown={onKeyDown}>
      {tabs.map((tab) => {
        const open = tab.id === activeId;
        const label = tabLabel(tab);
        const agent = tab.by.kind === "agent" ? tab.by : null;
        const face = agent ? faces.find((b) => b.id === agent.botId) : null;
        const driver = agent ? nameOf(agent.botId, agent.name) : null;
        return (
          <div key={tab.id} className="group relative flex shrink-0 items-center">
            <button
              type="button"
              role="tab"
              id={`browser-tab-${tab.id}`}
              aria-selected={open}
              tabIndex={open ? 0 : -1}
              onClick={() => void act("selectTab", tab.id)}
              aria-label={driver ? t("browserPanel.tabDrivenBy", { tab: label, name: driver }) : undefined}
              title={[label, ...(driver ? [t("browserPanel.drivenBy", { name: driver })] : []), tab.url].join("\n")}
              className={cn(
                "flex h-7 max-w-[184px] items-center gap-1.5 rounded-md pl-2 pr-7 text-body outline-none transition-colors duration-150",
                open ? "bg-accent text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
              )}
            >
              {/* one fixed slot, so the title does not shift when the
                  spinner gives way to the site's icon */}
              <span className="flex size-[15px] shrink-0 items-center justify-center" aria-hidden>
                {tab.loading ? (
                  <Loader2 size={13} className="animate-spin" />
                ) : face ? (
                  <AgentAvatar bot={face} size={15} />
                ) : tab.favicon ? (
                  <img src={tab.favicon} alt="" draggable={false} className="size-[15px] rounded-[3px] object-contain" />
                ) : (
                  <Globe size={13} />
                )}
              </span>
              <span className="truncate">{label}</span>
            </button>
            <button
              type="button"
              tabIndex={-1}
              aria-label={t("browserPanel.closeTab", { tab: label })}
              title={t("browserPanel.closeTab", { tab: label })}
              onClick={() => void act("closeTab", tab.id)}
              className={cn(
                "absolute right-1 flex size-5 items-center justify-center rounded text-muted-foreground transition-[opacity,background-color,color] duration-150 hover:bg-foreground/10 hover:text-foreground",
                open ? "opacity-100" : "opacity-0 group-hover:opacity-100 pointer-coarse:opacity-100",
              )}
            >
              <X size={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

/** The address bar: the page's address until you type, then yours. */
function AddressBar({ tab, disabled }: { tab: BrowserTab | null; disabled?: boolean }) {
  const [typed, setTyped] = useState<string | null>(null);
  const field = useRef<HTMLInputElement>(null);
  const shown = typed ?? shownAddress(tab?.url);
  // a new, blank tab is somewhere to type
  useEffect(() => {
    if (tab && !shownAddress(tab.url)) field.current?.focus();
  }, [tab?.id]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <form
      className="flex h-8 min-w-0 flex-1 items-center rounded-lg border border-transparent bg-accent px-3 transition-[border-color] duration-150 focus-within:border-ring/60"
      onSubmit={(e) => {
        e.preventDefault();
        const text = (typed ?? "").trim();
        if (!text) return;
        void act("navigate", text).then((answer) => {
          if (answer && !answer.error) {
            setTyped(null);
            field.current?.blur();
          }
        });
      }}
    >
      <input
        ref={field}
        value={shown}
        disabled={disabled}
        onChange={(e) => setTyped(e.target.value)}
        onFocus={(e) => e.currentTarget.select()}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            setTyped(null);
            e.currentTarget.blur();
          }
        }}
        spellCheck={false}
        autoCapitalize="off"
        autoCorrect="off"
        placeholder={t("browserPanel.searchOrTypeAnAddress")}
        aria-label={t("common.address")}
        title={isSecure(tab?.url) ? t("browserPanel.secureConnection") : undefined}
        // the address in the middle while it is read, from the left while
        // it is typed
        className="min-w-0 flex-1 bg-transparent text-center text-body text-foreground outline-none placeholder:text-muted-foreground focus:text-left disabled:cursor-not-allowed"
      />
    </form>
  );
}

function Shelf({ downloads, onServer, onClose }: { downloads: AppBrowserState["downloads"]; onServer: boolean; onClose: () => void }) {
  return (
    <section aria-label={t("browserPanel.downloads")} className="max-h-[40%] shrink-0 overflow-y-auto border-t bg-card px-2 pb-2 pt-1.5">
      <div className="flex items-center gap-1 px-1 pb-1.5">
        <h2 className="flex-1 text-small font-medium text-muted-foreground">{t("browserPanel.downloads")}</h2>
        {!onServer && (
          <Button size="sm" variant="ghost" className="h-6 px-2 text-small" onClick={() => void act("openDownloads")}>
            <FolderOpen size={13} /> {t("browserPanel.folder")}
          </Button>
        )}
        {downloads.some((d) => d.state !== "progressing") && (
          <Button size="sm" variant="ghost" className="h-6 px-2 text-small" onClick={() => void act("clearDownloads")}>
            {t("common.clear")}
          </Button>
        )}
        <HeaderButton label={t("browserPanel.hideDownloads")} onClick={onClose} className="size-6">
          <X size={13} />
        </HeaderButton>
      </div>
      {downloads.length === 0 ? (
        <p className="px-1 pb-1 text-small text-muted-foreground">
          {onServer ? t("browserPanel.filesLandOnServer") : t("browserPanel.filesYouOrAnAgent")}
        </p>
      ) : (
        <ul className="flex flex-col gap-1.5">
          {downloads.map((d) => (
            <li key={d.id} className="flex items-center gap-2.5 rounded-xl border bg-background px-2.5 py-2">
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
                {d.state === "progressing" ? <Loader2 size={15} className="animate-spin" /> : <FileIcon size={15} />}
              </span>
              <div className="min-w-0 flex-1">
                <p className="truncate text-body font-medium text-foreground" title={d.name}>
                  {d.name}
                </p>
                <p className={cn("truncate text-small", d.state === "interrupted" ? "text-destructive" : "text-muted-foreground")}>
                  {downloadSize(d)}
                  {d.by ? ` · ${t("browserPanel.downloadedBy", { name: d.by })}` : ""}
                </p>
              </div>
              {d.state === "completed" &&
                (onServer ? (
                  <Button asChild size="sm" variant="ghost" className="h-6 shrink-0 px-2 text-small">
                    <a href={`/api/browser/downloads/${encodeURIComponent(d.id)}`} download={d.name}>
                      {t("browserPanel.save")}
                    </a>
                  </Button>
                ) : (
                  <div className="flex shrink-0 items-center gap-0.5">
                    <Button size="sm" variant="ghost" className="h-6 px-2 text-small" onClick={() => void act("openDownload", d.id)}>
                      {t("common.open")}
                    </Button>
                    <HeaderButton label={platformOf() === "mac" ? t("browserPanel.showInFinder") : t("browserPanel.showInFolder")} onClick={() => void act("revealDownload", d.id)} className="size-6">
                      <FolderOpen size={13} />
                    </HeaderButton>
                  </div>
                ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ── anywhere the panel is not ──────────────────────────────────────────

/**
 * In an agent's conversation, while it browses where this page has no
 * panel open: on the Mac, seen from a phone or the web app, or on the
 * server, with the panel closed. A small picture of the page while it is
 * looked at, when one can be had; just the words when it cannot. For a
 * server's browser, a way to watch it.
 */
export function BrowsingOnMac({ botId, name }: { botId: string; name: string }) {
  const state = useBrowserState();
  const { home } = useBrowserWhere();
  const { open } = useBrowserPanel();
  const onServer = home === "server";
  const doing = home === "own" || (onServer && open) ? null : browsingFor(state, botId);
  const [frame, setFrame] = useState<string | null>(null);
  const active = state?.tabs.find((t) => t.id === state.activeTabId);

  useEffect(() => {
    if (!doing) {
      setFrame(null);
      return;
    }
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      if (document.visibilityState === "visible") {
        api("/api/browser/frame")
          .then((said: { live?: boolean; jpeg?: string }) => !stopped && setFrame(said?.live && said.jpeg ? said.jpeg : null))
          .catch(() => !stopped && setFrame(null));
      }
      timer = setTimeout(look, 2000);
    };
    look();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [doing]);

  if (!doing) return null;
  const where = active ? tabLabel(active) : null;
  return (
    <div className="mx-auto w-full max-w-[var(--transcript-width,760px)] px-4 pb-2 md:px-6">
      <div role="status" className="flex animate-rise-in items-center gap-3 rounded-2xl border bg-card p-2.5 shadow-[0_1px_3px_var(--shadow-color)]">
        <Thumb jpeg={frame} onServer={onServer} />
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-1.5 text-ui font-medium text-foreground">
            {doing === "driving" && (
              <span aria-hidden className="relative flex size-2 shrink-0">
                <span className="absolute inline-flex size-full animate-ping rounded-full bg-brand opacity-60" />
                <span className="relative inline-flex size-2 rounded-full bg-brand" />
              </span>
            )}
            {onServer ? t("browserPanel.browsing") : t("browserPanel.browsingOnTheMac")}
          </p>
          <p className="truncate text-small text-muted-foreground">
            {doing === "driving"
              ? where
                ? t("browserPanel.agentIsOn", { name, page: where })
                : t("browserPanel.agentUsesBrowser", { name })
              : onServer
                ? t("browserPanel.youTookOver", { name })
                : t("browserPanel.youTookOverOnMac", { name })}
          </p>
        </div>
        {onServer && (
          <Button size="sm" variant="secondary" className="shrink-0" onClick={() => setBrowserPanel({ open: true })}>
            {t("browserPanel.watch")}
          </Button>
        )}
      </div>
    </div>
  );
}

function Thumb({ jpeg, onServer }: { jpeg: string | null; onServer: boolean }): ReactNode {
  if (!jpeg) {
    return (
      <span className="flex size-12 shrink-0 items-center justify-center rounded-lg bg-muted text-muted-foreground">
        <Globe size={18} />
      </span>
    );
  }
  return (
    <img
      src={`data:image/jpeg;base64,${jpeg}`}
      alt={onServer ? t("browserPanel.thePageInTheBrowser") : t("browserPanel.thePageOnTheMac")}
      className="h-12 w-20 shrink-0 rounded-lg border object-cover object-top"
    />
  );
}

/**
 * The browser minimized out of the side panel (dock/MiniDock.tsx): its
 * page is the app's own view, which cannot be drawn small, so this is a
 * picture of the page in front, asked for every second while it is on
 * screen, and the page's name until the first comes.
 */
export function MiniBrowser() {
  const state = useBrowserState();
  const chosen = viewportOf(useViewport());
  // A server's browser is told of a viewport chosen here while the panel,
  // whose box usually says, is not on screen. The panel's own size it
  // cannot know from here, so that one waits for the panel.
  useEffect(() => {
    if (browserHome() !== "server" || !chosen.size) return;
    const scale = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    void api("/api/browser/viewport", { method: "POST", body: JSON.stringify({ ...chosen.size, scale, mobile: Boolean(chosen.mobile) }) }).catch(() => {});
  }, [chosen.id]); // eslint-disable-line react-hooks/exhaustive-deps
  const active = state?.tabs.find((tab) => tab.id === state.activeTabId) ?? null;
  const [frame, setFrame] = useState<string | null>(null);
  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const look = () => {
      if (document.visibilityState === "visible") {
        api("/api/browser/frame")
          .then((said: { live?: boolean; jpeg?: string }) => !stopped && said?.live && said.jpeg && setFrame(said.jpeg))
          .catch(() => {});
      }
      timer = setTimeout(look, 1000);
    };
    look();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, []);
  if (!frame) {
    return (
      <div className="flex size-full flex-col items-center justify-center gap-2 bg-background px-4 text-center text-small text-muted-foreground">
        <Globe size={18} />
        <span className="max-w-full truncate">{active ? tabLabel(active) : t("browserPanel.newTab")}</span>
      </div>
    );
  }
  return (
    <img
      src={`data:image/jpeg;base64,${frame}`}
      alt={active ? t("browserPanel.miniPage", { page: tabLabel(active) }) : t("browserPanel.thePageInTheBrowser")}
      draggable={false}
      // a chosen viewport whole, in the middle; the panel's own size from
      // its top, filling the window
      className={cn("size-full select-none bg-background", chosen.size ? "object-contain" : "object-cover object-top")}
    />
  );
}
