// The panels one agent's conversation offers a side dock: its files, what
// the conversation changed, the browser, its terminal, the plan it is on,
// what it has running in the background, its computer, a turn's timeline, a canvas and the
// running extensions' panels.
//
// One list for the two places that show an agent's tools: its own chat
// (ChatView.tsx) and a room's dock on that agent (room/RoomDock.tsx), so a
// tool is the same thing with the same count and dot in both. Where they
// differ is said by whoever asks: where the terminal is drawn (a chat's
// can sit outside the dock), and what only a chat has (meeting notes).
import { useMemo, type ReactNode } from "react";
import { Activity, Bot as BotIcon, FileDiff, Folder, Globe, Hourglass, ListChecks, Monitor, Shapes, SquareTerminal } from "@/components/icons";
import { act as browserAct, DockedBrowser, MiniBrowser, MiniViewport, showPage, useBrowserState, useBrowserWhere, useMiniAspect, useTabScope } from "@/components/browser/BrowserPanel";
import { CanvasPanel } from "@/components/canvas/CanvasPanel";
import { ComputerPanel } from "@/components/ComputerPanel";
import { useExtensionsPane } from "@/components/extensions/ExtensionDock";
import { showTerminalTab, useTerminalTabs } from "@/components/Terminal";
import { TracePanel } from "@/components/trace/TracePanel";
import { tabLabel } from "@/lib/appBrowser";
import { runningCount } from "@/lib/backgroundTasks";
import { dock, shownAnywhere, type DockPlace } from "@/lib/dock";
import { browserStatus, computerStatus, pageOpen, strongest, tabsInScope } from "@/lib/dockActivity";
import { t } from "@/lib/i18n";
import { dockWindowAddress, dockWindowAsk, type DockWindowPanel } from "@/lib/dockWindow";
import { changesRound, changeTotals, totalsLabel } from "@/lib/laneChanges";
import { planCount, planIn } from "@/lib/stepPlan";
import { keysFor, platformOf } from "@/lib/shortcuts";
import type { TraceAsk } from "@/lib/traceView";
import { api, useStore, type Bot, type Message } from "@/state/store";
import { ChangesPanel, useLaneChanges } from "./ChangesPanel";
import { FilesPanel } from "./FilesPanel";
import { PlanPanel } from "./PlanPanel";
import type { DockPane } from "./SideDock";
import { TasksPanel, useBackgroundTasks } from "./TasksPanel";

/** What is running in a panel, beside its name: "running" for one, the
 * number before it for more, nothing for none. */
function runningLabel(n: number): string | undefined {
  if (n <= 0) return undefined;
  return n === 1 ? t("dock.running") : t("dock.tasks.count", { count: n });
}

/** A panel in a window of its own (DockWindow.tsx): the desktop app's, or
 * a popup from a browser tab, as the terminal's is
 * (terminal/TerminalDock.tsx), but not from the web app reaching another
 * computer. */
export function panelWindow(panel: DockWindowPanel, botId: string, laneId: string, ask?: TraceAsk): (() => void) | undefined {
  const target = dockWindowAsk(panel, botId, laneId, ask);
  if (window.bloks?.dockWindow) return () => void window.bloks!.dockWindow!(target);
  if (window.bloks || window.bloksWeb) return undefined;
  const turn = target.turnId ?? target.from;
  return () =>
    void window.open(
      `${location.pathname}?${dockWindowAddress(target)}`,
      // a timeline on one turn is a window beside the one on another
      `bloks-dock-${panel}-${botId}${turn ? `-${turn}` : ""}`,
      "popup,width=760,height=640",
    );
}

export interface AgentTerminal {
  /** Drawn in the dock now, so its shells are tabs there. */
  inDock: boolean;
  render: () => ReactNode;
  popOut?: () => void;
  /** Bring it into the dock and in front, on whichever shell is chosen. */
  show: () => void;
}

export function useAgentPanes({
  bot,
  laneId,
  placeKey,
  place,
  messages,
  working,
  computerBusy = false,
  trace,
  onTraceClosed,
  terminal,
  onOpenJob,
  keys = false,
  meeting = null,
}: {
  bot: Bot;
  /** The conversation whose changes and timeline these are. Null where the
   * agent has none yet, and neither is offered. */
  laneId: string | null;
  placeKey: string;
  place: DockPlace;
  /** What the agent said and did here: its conversation, or its own rows
   * of a room's (rowsOfAgent in src/lib/roomDock.ts). */
  messages: readonly Message[];
  /** A turn of its is going here. */
  working: boolean;
  /** Its computer is being made ready. */
  computerBusy?: boolean;
  trace: TraceAsk;
  onTraceClosed: () => void;
  terminal: AgentTerminal;
  /** Opens the conversation a job is worked on in. */
  onOpenJob: (threadId: string) => void;
  /** The panels' own keys are heard here, so the + menu can name them. */
  keys?: boolean;
  meeting?: DockPane | null;
}): DockPane[] {
  const { state } = useStore();
  const browserState = useBrowserState();
  const browserWhere = useBrowserWhere();
  const [browserScope] = useTabScope();
  const browserHere = browserWhere.home === "own" || browserWhere.home === "server";
  const someoneBrowsing = browserState?.control.by === "agent";
  // the minimized browser's shape (the chosen viewport) and its name (the
  // page in front)
  const browserMiniAspect = useMiniAspect();
  const pageInFront = browserState?.tabs.find((tab) => tab.id === browserState.activeTabId);
  const pages = tabsInScope(browserState?.tabs ?? [], browserScope, bot.id, browserState?.activeTabId ?? null);
  const botNames = useMemo(() => Object.fromEntries(state.bots.map((b) => [b.id, b.name])), [state.bots]);
  // the running extensions' panels, as one more panel of the dock
  const extensionsPane = useExtensionsPane();
  const terminalTabs = useTerminalTabs(bot.id);
  // what the agent has running beside the chat, for Background tasks
  const tasks = useBackgroundTasks(bot.id);
  // what this conversation's turns changed, for the Changes panel and the
  // count beside it in the + menu
  const round = useMemo(() => changesRound(messages), [messages]);
  const changes = useLaneChanges(laneId, round, shownAnywhere(place, "changes"));
  // the steps it last showed; an agent told not to show steps has a plan
  // only if an older one is still here to read
  const plan = useMemo(() => planIn(messages, working), [messages, working]);
  const plans = plan !== null || !bot.withoutComponents?.includes("steps");
  const key = (id: "dockFiles" | "dockChanges" | "dockBrowser" | "dockTerminal") => (keys ? keysFor(id, platformOf(), Boolean(window.bloks))[0] : undefined);
  const browserWindow = laneId ? panelWindow("browser", bot.id, laneId) : undefined;

  return [
    {
      id: "docs",
      label: t("dock.docs.label"),
      icon: <Folder size={15} />,
      count: place.docs.length ? String(place.docs.length) : undefined,
      keys: key("dockFiles"),
      keepAlive: true,
      popOut: laneId ? panelWindow("docs", bot.id, laneId) : undefined,
      render: (shown) => <FilesPanel placeKey={placeKey} place={place} shown={shown} botId={bot.id} />,
    },
    ...(laneId
      ? [
          {
            id: "changes" as const,
            label: t("dock.changes.label"),
            icon: <FileDiff size={15} />,
            count: totalsLabel(changes ?? []),
            delta: changes?.length ? changeTotals(changes) : undefined,
            keys: key("dockChanges"),
            popOut: panelWindow("changes", bot.id, laneId),
            render: (shown: boolean) => <ChangesPanel placeKey={placeKey} threadId={laneId} files={changes} shown={shown} />,
          },
        ]
      : []),
    ...(browserHere
      ? [
          {
            id: "browser" as const,
            label: t("dock.browser.label"),
            detail: browserWhere.home === "server" ? t("dock.browser.onServer") : t("dock.browser.here"),
            icon: <Globe size={15} />,
            keys: key("dockBrowser"),
            // on while it has a page open here or an agent is at it
            count: runningLabel(Math.max(someoneBrowsing ? 1 : 0, pages.filter((tab) => tab.url && tab.url !== "about:blank").length)),
            status: browserStatus(browserState),
            // each page a tab of its own in the dock's strip
            items: pages.map((tab) => ({
              id: tab.id,
              label: tabLabel(tab) || t("browserPanel.newTab"),
              // the page's own icon, read by the browser as data
              icon: tab.favicon ? <img src={tab.favicon} alt="" draggable={false} className="size-[15px] rounded-[3px] object-contain" /> : undefined,
              title: tab.url,
              active: tab.id === browserState?.activeTabId,
              onSelect: () => void browserAct("selectTab", tab.id),
              onClose: () => void browserAct("closeTab", tab.id),
            })),
            onAdd: () => void browserAct("newTab"),
            render: (shown: boolean) => <DockedBrowser shown={shown} botNames={botNames} agent={{ id: bot.id, name: bot.name }} flat />,
            // minimized only with a page in it, as a picture of the page
            minimizable: pageOpen(browserState),
            mini: () => <MiniBrowser />,
            miniActions: () => <MiniViewport />,
            miniAspect: browserMiniAspect,
            miniLabel: pageInFront ? tabLabel(pageInFront) || undefined : undefined,
            // its own window, with its tabs: the panel lets it go, so the
            // pages move to the window (electron/dock-window.mjs)
            popOut: browserWindow
              ? () => {
                  dock.closeTab(placeKey, "browser");
                  browserWindow();
                }
              : undefined,
          },
        ]
      : []),
    {
      id: "terminal",
      label: t("dock.terminal.label"),
      icon: <SquareTerminal size={15} />,
      keys: key("dockTerminal"),
      count: runningLabel(terminalTabs?.tabs.length ?? 0),
      keepAlive: true,
      // each shell a tab of its own in the dock's strip, an agent's own
      // wearing its badge
      items: terminal.inDock
        ? (terminalTabs?.tabs ?? []).map((tab) => ({
            id: tab.id,
            label: tab.title,
            icon: tab.agent ? <BotIcon size={14} className="text-brand-ink" /> : <SquareTerminal size={14} />,
            title: tab.agent ? t("terminal.agentTab", { name: tab.agent.name, command: tab.agent.command }) : tab.cwd,
            active: tab.id === terminalTabs?.current,
            onSelect: () => showTerminalTab(bot.id, tab.id),
            onClose: () => terminalTabs?.close(tab.id),
          }))
        : undefined,
      onAdd: () => {
        if (terminalTabs?.tabs.length) terminalTabs.add();
      },
      popOut: terminal.popOut,
      render: terminal.render,
    },
    ...(plans
      ? [
          {
            id: "plan" as const,
            label: t("dock.plan.label"),
            icon: <ListChecks size={15} />,
            count: planCount(plan),
            render: () => <PlanPanel plan={plan} agentName={bot.name} />,
          },
        ]
      : []),
    {
      id: "tasks",
      label: t("dock.tasks.label"),
      icon: <Hourglass size={15} />,
      count: runningLabel(runningCount(tasks)),
      popOut: laneId ? panelWindow("tasks", bot.id, laneId) : undefined,
      render: () => (
        <TasksPanel
          tasks={tasks}
          agentName={bot.name}
          onShowTab={(id) => {
            showTerminalTab(bot.id, id);
            terminal.show();
          }}
          onStopTab={(id) => void api(`/api/bots/${bot.id}/terminals/${id}`, { method: "DELETE" }).catch(() => {})}
          onOpenUrl={browserHere ? (url) => void showPage(url, browserState?.tabs) : null}
          onOpenJob={onOpenJob}
        />
      ),
    },
    ...(meeting ? [meeting] : []),
    {
      id: "computer",
      label: t("dock.computer.label"),
      icon: <Monitor size={15} />,
      status: strongest(computerStatus(messages, working), computerBusy ? "working" : null),
      keepAlive: true,
      popOut: laneId ? panelWindow("computer", bot.id, laneId) : undefined,
      render: (shown) => <ComputerPanel bot={bot} docked shown={shown} />,
    },
    ...(laneId
      ? [
          {
            id: "trace" as const,
            label: t("dock.trace.label"),
            icon: <Activity size={15} />,
            // on the turn it shows, not on whichever is newest then
            popOut: panelWindow("trace", bot.id, laneId, trace),
            render: () => <TracePanel docked bot={bot} taskId={laneId} ask={trace} working={working} onClose={onTraceClosed} />,
          },
        ]
      : []),
    {
      id: "canvas",
      label: t("dock.canvas.label"),
      icon: <Shapes size={15} />,
      render: (shown: boolean) => <CanvasPanel placeKey={placeKey} place={place} shown={shown} />,
    },
    ...(extensionsPane ? [extensionsPane] : []),
  ];
}
