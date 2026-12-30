// A room's side dock (GitHub 522, 523): the room's own panels, and each of
// its agents' tools.
//
// Under the dock's tabs is a row: the room first, then every agent in it
// by its face, each with the dock's own dot, orange while something of its
// waits on the person and blue while it takes a turn here. Choosing one
// shows that agent's tools, the panels its own chat's dock has
// (dock/agentPanes.tsx), on the conversation it works in for this room;
// choosing the room goes back to its topic, documents and canvas.
//
// Only the person changes whose tools show. An agent starting work lights
// its dot and moves nothing, since in a room several start at once. The
// choice is remembered per room, and each agent keeps its own tabs there
// (chooseAgent in src/lib/dock.ts).
//
// Everything here asks the owner's routes for the owner's own agents. A
// member of a shared room has another app (member/MemberApp.tsx), with no
// dock in it, and those routes refuse them (server/member-access.ts).
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type Dispatch, type KeyboardEvent, type ReactNode, type RefObject, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import { AgentAvatar } from "@/components/Avatar";
import { useBrowserState } from "@/components/browser/BrowserPanel";
import { useAgentPanes } from "@/components/dock/agentPanes";
import { MiniDock } from "@/components/dock/MiniDock";
import { SideDock, STATUS, toggleExpand, type DockPane } from "@/components/dock/SideDock";
import { Users } from "@/components/icons";
import { TerminalPanel } from "@/components/Terminal";
import { popOutWay } from "@/components/terminal/TerminalDock";
import { Tip } from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { dock, minimizedIn, placeIn, roomAgentKey, roomKey, shownAnywhere, useDockState } from "@/lib/dock";
import type { DockStatus } from "@/lib/dockActivity";
import { useFadeScroll } from "@/lib/fadeScroll";
import { t } from "@/lib/i18n";
import { agentStatus, laneInRoom, rowsOfAgent, stepInRow } from "@/lib/roomDock";
import { useStore, workingInRoom, type Blok, type Bot } from "@/state/store";

export function RoomDock({
  blok,
  agents,
  chosen,
  panes,
  status,
  headSlot,
  miniSlot,
}: {
  blok: Blok;
  /** Who can answer here, in the order the room lists them. */
  agents: readonly Bot[];
  /** The agent whose tools show (chosenAgent in src/lib/dock.ts), or null
   * for the room. */
  chosen: string | null;
  /** The room's own panels. */
  panes: readonly DockPane[];
  /** What is happening in the room's own panels, for its place in the row
   * while an agent's tools are in front of them. */
  status: DockStatus | null;
  headSlot: HTMLElement | null;
  /** Where minimized panels float: over the conversation. */
  miniSlot: HTMLElement | null;
}) {
  // over the conversation or beside it, whoever's tools are in it
  const expansion = useState(false);
  const browser = useBrowserState();
  const bot = agents.find((a) => a.id === chosen) ?? null;
  // set by a choice made in the row: the dock is drawn afresh for each
  // agent, and the keyboard goes back to the face just chosen
  const refocus = useRef(false);
  const row = (
    <AgentRow
      chosen={bot?.id ?? null}
      refocus={refocus}
      onChoose={(id) => dock.chooseAgent(blok.id, id)}
      choices={[
        { id: null, name: t("roomDock.room"), face: <Users size={16} />, status: bot ? status : null },
        ...agents.map((a) => ({
          id: a.id,
          name: a.name,
          face: <AgentAvatar bot={a} size={22} />,
          status: agentStatus(blok.messages, a, blok.id, browser),
        })),
      ]}
    />
  );
  if (bot) return <AgentDock key={bot.id} blok={blok} bot={bot} row={row} expansion={expansion} headSlot={headSlot} miniSlot={miniSlot} />;
  const key = roomKey(blok.id);
  return (
    <>
      <SideDock canMove={false} placeKey={key} panes={panes} headSlot={headSlot} above={row} expansion={expansion} />
      {miniSlot && createPortal(<MiniDock placeKey={key} panes={panes} />, miniSlot)}
    </>
  );
}

/** One agent's tools in the room's dock. */
function AgentDock({
  blok,
  bot,
  row,
  expansion,
  headSlot,
  miniSlot,
}: {
  blok: Blok;
  bot: Bot;
  row: ReactNode;
  expansion: [boolean, Dispatch<SetStateAction<boolean>>];
  headSlot: HTMLElement | null;
  miniSlot: HTMLElement | null;
}) {
  const { state, dispatch } = useStore();
  const key = roomAgentKey(blok.id, bot.id);
  const place = placeIn(useDockState(), key);
  // its own rows of the room, as its own chat would have them
  const messages = useMemo(() => rowsOfAgent(blok.messages, bot.id), [blok.messages, bot.id]);
  const inRoom = useMemo(() => ({ ...bot, messages }), [bot, messages]);
  const working = workingInRoom(bot, blok.id);
  // the shells are on the server and outlive this: open only says whether
  // their screens are drawn, which they are from when they are asked for
  // until the last one is closed
  const wanted = shownAnywhere(place, "terminal") || minimizedIn(place).some((m) => m.panel === "terminal");
  const [terminalOpen, setTerminalOpen] = useState(wanted);
  // bumped when the person asks for it, to put the keyboard in it
  const [focusNonce, setFocusNonce] = useState(0);
  useEffect(() => {
    if (wanted) setTerminalOpen(true);
  }, [wanted]);
  const closeTerminal = () => {
    setTerminalOpen(false);
    dock.closeTab(key, "terminal");
  };
  const way = popOutWay();
  const panes = useAgentPanes({
    bot: inRoom,
    laneId: laneInRoom(bot, blok),
    placeKey: key,
    place,
    messages,
    working,
    computerBusy: Boolean(state.provisioning[bot.id]),
    trace: NEWEST_TURN,
    onTraceClosed: () => dock.closeTab(key, "trace"),
    terminal: {
      // where a chat's terminal sits is the chat's: here it is always one
      // of the agent's tools
      inDock: true,
      render: () =>
        terminalOpen ? (
          <TerminalPanel
            botId={bot.id}
            botName={bot.name}
            mode="docked"
            flat
            focusNonce={focusNonce}
            onClose={closeTerminal}
            onFill={() => toggleExpand("right")}
          />
        ) : null,
      popOut:
        way && window.bloks
          ? () => {
              way(bot.id);
              closeTerminal();
            }
          : undefined,
      show: () => dock.show(key, "terminal"),
    },
    onOpenJob: (lane) => dispatch({ type: "select", id: bot.id, lane }),
  });
  return (
    <>
      <SideDock
        canMove={false}
        placeKey={key}
        panes={panes}
        onPick={(panel) => {
          if (panel !== "terminal") return;
          setTerminalOpen(true);
          setFocusNonce((n) => n + 1);
        }}
        headSlot={headSlot}
        above={row}
        expansion={expansion}
      />
      {miniSlot && createPortal(<MiniDock placeKey={key} panes={panes} />, miniSlot)}
    </>
  );
}

/** The timeline follows the turn going now, or the last one. */
const NEWEST_TURN = {};

interface Choice {
  /** An agent, or null for the room itself. */
  id: string | null;
  name: string;
  face: ReactNode;
  status: DockStatus | null;
}

/**
 * Whose tools the dock shows. The one chosen has its name beside its face;
 * the others say theirs on hover and to a screen reader. Past its room it
 * scrolls and fades at the edges, as the dock's tabs do. One stop for the
 * Tab key: the arrows move along it, Home and End go to its ends, and
 * Enter or Space chooses. Moving along it chooses nothing, since choosing
 * an agent opens what the person had open for it, a shell included.
 */
function AgentRow({ choices, chosen, onChoose, refocus }: { choices: readonly Choice[]; chosen: string | null; onChoose: (id: string | null) => void; refocus: RefObject<boolean> }) {
  const strip = useRef<HTMLDivElement>(null);
  const fade = useFadeScroll(strip, chosen ?? "room");
  const at = Math.max(0, choices.findIndex((c) => c.id === chosen));
  // where the Tab key comes in: the one chosen, until the arrows move on
  const [stop, setStop] = useState<number | null>(null);
  const here = stop !== null && stop < choices.length ? stop : at;
  useLayoutEffect(() => {
    if (!refocus.current) return;
    refocus.current = false;
    strip.current?.querySelector<HTMLButtonElement>("[aria-selected=true]")?.focus({ preventScroll: true });
  }, [refocus]);
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
    const next = stepInRow(e.key, here, choices.length);
    if (next === null) return;
    e.preventDefault();
    setStop(next);
    // the row alone scrolls to it, and only sideways
    const el = strip.current;
    const face = el?.querySelectorAll<HTMLButtonElement>("[role=tab]")[next];
    if (!el || !face) return;
    face.focus({ preventScroll: true });
    const box = el.getBoundingClientRect();
    const to = face.getBoundingClientRect();
    el.scrollLeft += to.left + to.width / 2 - (box.left + box.width / 2);
  };
  return (
    <div className="flex h-11 shrink-0 items-center border-b px-2 pointer-coarse:h-12">
      <div
        ref={strip}
        style={fade}
        role="tablist"
        aria-label={t("roomDock.whose")}
        onKeyDown={onKeyDown}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget)) setStop(null);
        }}
        className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
      >
        {choices.map((c, i) => {
          const front = c.id === chosen;
          const dot = c.status ? STATUS[c.status] : null;
          const said = c.status === "waiting" ? t("roomDock.waiting", { name: c.name }) : c.status === "working" ? t("roomDock.working", { name: c.name }) : c.name;
          return (
            <Tip key={c.id ?? "room"} label={said}>
              <button
                type="button"
                role="tab"
                aria-selected={front}
                aria-label={said}
                data-room-tools={c.id ?? "room"}
                tabIndex={i === here ? 0 : -1}
                onFocus={() => setStop(i)}
                onClick={() => {
                  if (front) return;
                  refocus.current = true;
                  onChoose(c.id);
                }}
                className={cn(
                  "flex h-8 min-w-8 shrink-0 items-center justify-center gap-1.5 rounded-lg border px-1 text-ui outline-none transition-[background-color,border-color,color] duration-150 pointer-coarse:h-10 pointer-coarse:min-w-10",
                  front ? "border-border bg-accent pr-2.5 text-foreground" : "border-transparent text-muted-foreground hover:bg-accent hover:text-foreground",
                )}
              >
                <span aria-hidden className="relative flex size-[22px] shrink-0 items-center justify-center">
                  {c.face}
                  {dot && (
                    // on a plate of the row's own colour, which stays while
                    // the dot breathes, so no face shows through it
                    <span data-dock-status={c.status} className="absolute -bottom-[3px] -right-[3px] flex size-2.5 items-center justify-center rounded-full bg-card">
                      <span className={cn("size-1.5 rounded-full", dot.dot, dot.pulse && "motion-safe:animate-pulse")} />
                    </span>
                  )}
                </span>
                {front && <span className="max-w-[140px] truncate">{c.name}</span>}
              </button>
            </Tip>
          );
        })}
      </div>
    </div>
  );
}
