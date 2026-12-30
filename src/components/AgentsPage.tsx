// Agents, a place on the main rail: the workspace's agents and teams as
// the owner arranged them (server/registry.ts).
//
// It is laid out as the Library is. Down the left are the places: everyone,
// the favorites, each team, the agents in no team, and the archived
// (agents/PlaceNav.tsx, src/lib/agentPlaces.ts). Beside them is the search,
// which looks within the place on screen, and the agents as cards
// (agents/AgentCard.tsx).
//
// Who reports to whom is set on the cards, with a line on what to contact
// each agent for. Agents read the same picture with `bloks org` and
// `bloks who`, and nothing about how they talk changes until the switch
// over everyone's list says so: then an agent with a lead asks it before
// writing to an agent outside its team that it shares no room with.
//
// The teams are the rooms, each with its lead; a room is where a hired
// team works. New team makes one here, with its lead and members. A card
// dragged onto a team opens the same question its menu's Move to team
// does, and dragged onto Favorites it is starred, which is the sidebar's
// own pin. The server keeps the reporting lines in step only where they
// already matched the team (server/registry.ts). Archived agents wait in
// their own place, each a click from coming back; deleting one for good
// stays behind the sidebar's archive, where the confirm names what goes.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Archive, MessagesSquare, Plus, Search, Star, Users, X } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { AgentCard, ArchivedCard, CardList, starId, type CardActions } from "./agents/AgentCard";
import { MoveTeamDialog, type MoveStart } from "./agents/MoveTeamDialog";
import { PlaceNav, PlacePicker, placeName } from "./agents/PlaceNav";
import { dropWords } from "./agents/drag";
import { NewTeamDialog } from "./NewTeamDialog";
import { SettingRow, SettingsEmpty, SettingsGroup, SettingsSkeleton } from "./SettingsLayout";
import { api, useStore, type Bot } from "@/state/store";
import { agentsIn, placeNow, planDrop, teamOfPlace, teamPlace, treeLines, useAgentPlace, type AgentPlace } from "@/lib/agentPlaces";
import { agentMatches, reportingRows, unplacedAgents, type OrgAgent, type OrgTeam, type OrgView } from "@/lib/registry";
import { MAX_MEMBERS, mayJoinRoom } from "@/lib/roomEdit";
import { sidebarOrder } from "@/lib/sections";
import { t } from "@/lib/i18n";

/** The deepest level of the reporting lines that still stands in. */
const DEEPEST = 5;

function useOrg() {
  const [view, setView] = useState<OrgView | null>(null);
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    api("/api/registry")
      .then((body: OrgView) => {
        setView(body);
        setFailed(false);
      })
      .catch(() => setFailed(true));
  }, []);
  return { view, setView, failed, load };
}

/** Whether the column of places is beside the list: a card is dragged to
 * it, so without it there is nowhere to drag one. */
function useColumn(): boolean {
  const query = "(min-width: 768px)";
  const [shown, setShown] = useState(() => typeof matchMedia === "function" && matchMedia(query).matches);
  useEffect(() => {
    if (typeof matchMedia !== "function") return;
    const media = matchMedia(query);
    const heard = () => setShown(media.matches);
    media.addEventListener("change", heard);
    return () => media.removeEventListener("change", heard);
  }, []);
  return shown;
}

export function AgentsPage() {
  const { state, dispatch } = useStore();
  const { view, setView, failed, load } = useOrg();
  const [chosen, setPlace] = useAgentPlace();
  const [query, setQuery] = useState("");
  const [newTeam, setNewTeam] = useState(false);
  const [moving, setMoving] = useState<{ agent: OrgAgent; start?: MoveStart } | null>(null);
  const [dragging, setDragging] = useState<OrgAgent | null>(null);
  const column = useColumn();
  const list = useRef<HTMLDivElement>(null);

  // read on opening, and again when the roster or a room changes under the
  // page (an agent hired, archived or renamed, a team joined from its room)
  const roster = [
    ...state.bots.map((b) => `${b.id}:${b.name}:${b.archivedAt ?? ""}`),
    ...state.bloks.map((r) => `${r.id}:${r.name}:${r.leadId ?? ""}:${r.memberIds.join(",")}`),
  ].join("|");
  useEffect(load, [roster, load]);

  const bots = useMemo(() => new Map(state.bots.map((b) => [b.id, b])), [state.bots]);
  const favorites = useMemo(() => sidebarOrder(state.bots.filter((b) => b.pinned && !b.hidden)).map((b) => b.id), [state.bots]);
  const archived = useMemo(() => state.bots.filter((b) => b.hidden), [state.bots]);
  const teams = useMemo(() => [...(view?.teams ?? [])].sort((a, b) => a.name.localeCompare(b.name)), [view]);
  const place = view ? placeNow(chosen, view) : chosen;
  const goTo = (next: AgentPlace) => {
    setPlace(next);
    list.current?.scrollTo({ top: 0 });
  };

  const save = async (path: string, body: Record<string, unknown>) => {
    try {
      setView(await api(path, { method: "PATCH", body: JSON.stringify(body) }));
      return true;
    } catch (e) {
      toast.error((e as Error).message);
      return false;
    }
  };
  // A team action answers with the chart as it now stands, or with the
  // reason it was refused, which the dialog that asked shows itself.
  const act = async (path: string, body: Record<string, unknown>): Promise<string | null> => {
    try {
      const done: { org: OrgView } = await api(path, { method: "POST", body: JSON.stringify(body) });
      setView(done.org);
      return null;
    } catch (e) {
      return (e as Error).message;
    }
  };

  // Starring off a favorite, or restoring an archived agent, takes the card
  // the keyboard was on out of the list. It goes to the same button on the
  // next card, or the one before, or else to the search, once the card has
  // gone, which for a restore is when the server has answered.
  const leaving = useRef<{ id: string; next: string | null } | null>(null);
  const holdFocus = (ids: readonly string[], id: string, button: (id: string) => string) => {
    const at = ids.indexOf(id);
    const next = ids[at + 1] ?? ids[at - 1];
    leaving.current = { id: button(id), next: next ? button(next) : null };
  };
  useEffect(() => {
    const gone = leaving.current;
    if (!gone || document.querySelector(gone.id)) return;
    leaving.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    const to = (gone.next && document.querySelector<HTMLElement>(gone.next)) || document.querySelector<HTMLElement>("[data-agents-search]");
    to?.focus();
  });

  // The same act as Pin in the sidebar's menu: the agent keeps its section
  // and joins the end of the pins there.
  const favorite = (id: string, on: boolean) => {
    const bot = bots.get(id);
    if (!bot || Boolean(bot.pinned) === on) return;
    dispatch({ type: "placeRow", kind: "agent", id, section: bot.section ?? null, pinned: on });
    if (place === "favorites" && !on) holdFocus(shown.map((a) => a.id), id, (next) => `#${CSS.escape(starId(next))}`);
  };

  const planFor = (agent: OrgAgent, onto: AgentPlace) => {
    const bot = bots.get(agent.id);
    if (!view || !bot) return null;
    return planDrop(view, agent.id, onto, { here: place, favorite: Boolean(bot.pinned), mayJoin: mayJoinRoom(bot), max: MAX_MEMBERS });
  };
  const drop = (agent: OrgAgent, onto: AgentPlace) => {
    setDragging(null);
    const plan = planFor(agent, onto);
    if (!plan) return;
    if (plan.does === "star") favorite(agent.id, true);
    else if (plan.does === "move") setMoving({ agent, start: { from: plan.from?.id ?? null, to: plan.to?.id ?? null } });
    else toast.info(dropWords(agent, plan), { id: "agents-drop" });
  };

  const actions: CardActions = {
    onSave: save,
    onOpen: (id) => dispatch({ type: "select", id }),
    onSettings: (id) => {
      dispatch({ type: "select", id });
      dispatch({ type: "toggleSettings", open: true });
    },
    onMakeLead: (team, agent) => void act(`/api/registry/teams/${team.id}/lead`, { agentId: agent.id }).then((refused) => refused && toast.error(refused)),
    onMove: (agent) => setMoving({ agent }),
    onFavorite: favorite,
    onPlace: goTo,
  };

  const needle = query.trim();
  const matches = (a: OrgAgent) => agentMatches(a, bots.get(a.id)?.skills ?? [], needle);
  const inPlace = view ? agentsIn(view, place, favorites) : [];
  const shown = inPlace.filter(matches);
  const shownArchived = place === "archived" ? archived.filter((b) => agentMatches({ name: b.name, title: b.title ?? "", contactFor: "" } as OrgAgent, b.skills ?? [], needle)) : [];
  const elsewhere = Boolean(view && needle && place !== "all" && view.agents.some(matches));
  const team = view?.teams.find((one) => one.id === teamOfPlace(place)) ?? null;
  const counts = view
    ? (of: AgentPlace) => (of === "archived" ? archived.length : agentsIn(view, of, favorites).length)
    : null;
  const nobody = Boolean(view && view.agents.length === 0 && archived.length === 0);
  const empty = place === "archived" ? shownArchived.length === 0 : shown.length === 0;

  const card = (agent: OrgAgent, tree?: ReturnType<typeof treeLines>[number]) => (
    <AgentCard
      key={agent.id}
      agent={agent}
      bot={bots.get(agent.id)}
      view={view!}
      place={place}
      tree={tree}
      actions={actions}
      onDrag={column ? setDragging : null}
      dragged={dragging?.id === agent.id}
    />
  );

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-1 bg-background">
      <PlaceNav place={place} onPlace={goTo} teams={teams} bots={bots} counts={counts} dragging={dragging} plan={planFor} onDrop={drop} />
      <section className="flex min-h-0 min-w-0 flex-1 flex-col">
        {/* the button keeps to the title's line on a phone, and stands at
            the foot of both lines where there is room, as the Library's */}
        <header className="grid w-full max-w-[1280px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-4 px-4 pb-4 pt-9 max-md:pt-16 sm:px-6 lg:px-8">
          <h1 className="text-balance text-display font-semibold text-foreground">{t("agentsPage.title")}</h1>
          {view && view.agents.length >= 2 && (
            <Button variant="brand" className="col-start-2 sm:row-span-2 sm:self-end" onClick={() => setNewTeam(true)}>
              <Plus size={15} aria-hidden />
              {t("agentsPage.newTeam")}
            </Button>
          )}
          <p className="col-start-1 mt-1 max-w-[96ch] text-pretty text-ui text-muted-foreground max-sm:col-span-2">{placeAbout(place, team, bots, column)}</p>
        </header>
        {view && !nobody && (
          <div className="flex w-full max-w-[1280px] items-center gap-2 px-4 pb-4 sm:px-6 lg:px-8">
            <PlacePicker place={place} onPlace={goTo} teams={teams} counts={counts} />
            <div className="relative min-w-0 flex-1 md:max-w-[380px]">
              <Search size={14} aria-hidden className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-muted-foreground" />
              <Input
                data-agents-search
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Escape" || !query) return;
                  e.stopPropagation();
                  setQuery("");
                }}
                placeholder={t("agentsPage.search")}
                aria-label={place === "all" ? t("agentsPage.search") : t("agentsPage.searchIn", { place: placeName(place, teams) })}
                className="h-8 pl-8 pr-8 text-body"
              />
              {query && (
                <button
                  type="button"
                  onClick={() => {
                    setQuery("");
                    document.querySelector<HTMLElement>("[data-agents-search]")?.focus();
                  }}
                  aria-label={t("memoryPlace.clearSearch")}
                  className="absolute right-1 top-1 flex size-6 items-center justify-center rounded-md text-muted-foreground outline-none hover:bg-accent hover:text-foreground"
                >
                  <X size={14} aria-hidden />
                </button>
              )}
            </div>
            {team && (
              <Button variant="outline" className="max-md:size-8 max-md:px-0 md:ml-auto" onClick={() => dispatch({ type: "select", id: team.id })}>
                <MessagesSquare size={15} aria-hidden />
                <span className="max-md:sr-only">{t("agentsPage.openRoom")}</span>
              </Button>
            )}
          </div>
        )}
        <div ref={list} className="min-h-0 flex-1 overflow-y-auto">
          <div className="w-full max-w-[1280px] px-4 pb-16 pt-1 sm:px-6 lg:px-8">
            {!view ? (
              failed ? (
                <div className="flex flex-col items-start gap-3 py-10">
                  <p className="text-body text-muted-foreground">{t("agentsPage.couldNotLoad")}</p>
                  <Button variant="secondary" onClick={load}>
                    {t("common.tryAgain")}
                  </Button>
                </div>
              ) : (
                <SettingsSkeleton rows={5} title={false} />
              )
            ) : empty ? (
              <Nobody
                place={place}
                team={team}
                searching={Boolean(needle)}
                column={column}
                nobody={view.agents.length === 0 && place === "all"}
                onClear={() => setQuery("")}
                onEveryone={elsewhere ? () => goTo("all") : null}
                onNewAgent={() => dispatch({ type: "toggleNewAgent", open: true })}
              />
            ) : place === "archived" ? (
              <CardList label={t("agentsPage.archived")}>
                {shownArchived.map((bot) => (
                  <ArchivedCard
                    key={bot.id}
                    bot={bot}
                    says={archivedWords(bot, bots)}
                    onRestore={() => {
                      dispatch({ type: "restoreBot", botId: bot.id });
                      holdFocus(shownArchived.map((b) => b.id), bot.id, (next) => `[data-agent-restore="${CSS.escape(next)}"]`);
                    }}
                  />
                ))}
              </CardList>
            ) : place === "all" && !needle ? (
              <Everyone view={view} card={card} onRule={(on) => void save("/api/registry", { leadFirst: on })} />
            ) : (
              <CardList label={placeName(place, teams)}>{shown.map((agent) => card(agent))}</CardList>
            )}
          </div>
        </div>
      </section>
      {newTeam && (
        <NewTeamDialog
          onClose={() => setNewTeam(false)}
          onMade={(org, roomId) => {
            setView(org);
            setNewTeam(false);
            setQuery("");
            goTo(teamPlace(roomId));
          }}
        />
      )}
      {moving && view && (
        <MoveTeamDialog
          agent={moving.agent}
          view={view}
          start={moving.start}
          onClose={() => setMoving(null)}
          onMove={async (from, to) => {
            const { agent } = moving;
            const refused = await act(`/api/registry/agents/${agent.id}/team`, { from: from?.id ?? null, to: to?.id ?? null });
            if (refused) return refused;
            setMoving(null);
            const words = to ? t("agentsPage.joined", { name: agent.name, team: to.name }) : t("agentsPage.left", { name: agent.name, team: from?.name ?? "" });
            const away = to && teamPlace(to.id) !== place;
            toast.success(words, { id: "agents-drop", ...(away ? { action: { label: t("agentsPage.showTeam"), onClick: () => goTo(teamPlace(to.id)) } } : {}) });
            return null;
          }}
        />
      )}
    </main>
  );
}

/** The line under the title: what the place on screen holds. It speaks of
 * dragging only where there is a column to drag to. */
function placeAbout(place: AgentPlace, team: OrgTeam | null, bots: ReadonlyMap<string, Bot>, column: boolean): string {
  if (team) {
    const lead = team.lead ? bots.get(team.lead) : undefined;
    return lead ? t("agentsPage.teamAbout", { team: team.name, name: lead.name }) : t("agentsPage.teamAboutNoLead", { team: team.name });
  }
  switch (place) {
    case "favorites":
      return t("agentsPage.favoritesAbout");
    case "none":
      return t(column ? "agentsPage.noTeamAbout" : "agentsPage.noTeamAboutTap");
    case "archived":
      return t("agentsPage.archivedLine");
    default:
      return t("agentsPage.description");
  }
}

function archivedWords(bot: Bot, bots: ReadonlyMap<string, Bot>): string {
  if (!bot.archivedBy) return bot.title || t("agentsPage.noRole");
  return t(bot.archiveNote ? "sidebar.archivedByWithNote" : "sidebar.archivedBy", {
    name: bots.get(bot.archivedBy)?.name ?? t("sidebar.theAgentThatHiredIt"),
    note: bot.archiveNote ?? "",
  });
}

/** Everyone: the rule over how they reach each other, the reporting lines
 * as the tree they are, then whoever has no place in it yet. */
function Everyone({
  view,
  card,
  onRule,
}: {
  view: OrgView;
  card: (agent: OrgAgent, tree?: ReturnType<typeof treeLines>[number]) => React.ReactNode;
  onRule: (on: boolean) => void;
}) {
  const rows = reportingRows(view);
  const lines = treeLines(rows, DEEPEST);
  const loose = unplacedAgents(view);
  return (
    <>
      {/* one agent alone has nobody to reach across to */}
      {(view.agents.length > 1 || view.leadFirst) && (
        <SettingsGroup className="mb-7">
          <SettingRow
            className="py-3"
            label={t("agentsPage.leadFirst")}
            info={t("agentsPage.leadFirstLine")}
            htmlFor="registry-lead-first"
            description={view.leadFirst && !rows.length ? t("agentsPage.leadFirstNobody") : undefined}
            control={<Switch id="registry-lead-first" checked={view.leadFirst} onCheckedChange={onRule} />}
          />
        </SettingsGroup>
      )}
      {rows.length > 0 && (
        <section className="mb-8">
          <h2 className="mb-2.5 px-1 text-body font-medium text-muted-foreground">{t("agentsPage.reportingLines")}</h2>
          <CardList label={t("agentsPage.reportingLines")}>{rows.map(({ agent }, i) => card(agent, lines[i]))}</CardList>
        </section>
      )}
      {loose.length > 0 && (
        <section>
          <h2 className="mb-2.5 px-1 text-body font-medium text-muted-foreground">{rows.length ? t("agentsPage.notPlaced") : t("common.agents")}</h2>
          {!rows.length && loose.length > 1 && <p className="-mt-1 mb-3 max-w-[62ch] px-1 text-pretty text-small text-muted-foreground">{t("agentsPage.notPlacedLine")}</p>}
          <CardList label={rows.length ? t("agentsPage.notPlaced") : t("common.agents")}>{loose.map((agent) => card(agent))}</CardList>
        </section>
      )}
    </>
  );
}

/** A place with nobody to list: nothing there yet, or nothing the search
 * finds, and the one thing to do about it. */
function Nobody({
  place,
  team,
  searching,
  column,
  nobody,
  onClear,
  onEveryone,
  onNewAgent,
}: {
  place: AgentPlace;
  team: OrgTeam | null;
  searching: boolean;
  column: boolean;
  nobody: boolean;
  onClear: () => void;
  /** Given when the search finds someone outside this place. */
  onEveryone: (() => void) | null;
  onNewAgent: () => void;
}) {
  if (nobody) {
    return (
      <SettingsEmpty
        icon={<Users size={16} />}
        title={t("agentsPage.noAgents")}
        body={t("agentsPage.noAgentsLine")}
        action={
          <Button variant="brand" onClick={onNewAgent}>
            <Plus size={15} aria-hidden />
            {t("sidebar.newAgent")}
          </Button>
        }
      />
    );
  }
  if (searching) {
    const title = team
      ? t("agentsPage.noMatchInTeam", { team: team.name })
      : t(place === "favorites" ? "agentsPage.noMatchFavorites" : place === "none" ? "agentsPage.noMatchNoTeam" : place === "archived" ? "agentsPage.noMatchArchived" : "agentsPage.noMatch");
    return (
      <SettingsEmpty
        icon={<Search size={16} />}
        title={title}
        action={
          <span className="flex flex-wrap justify-center gap-2">
            {onEveryone && (
              <Button size="sm" onClick={onEveryone}>
                {t("agentsPage.searchEveryone")}
              </Button>
            )}
            <Button size="sm" variant="secondary" onClick={onClear}>
              {t("memoryPlace.clearSearch")}
            </Button>
          </span>
        }
      />
    );
  }
  if (place === "favorites") return <SettingsEmpty icon={<Star size={16} />} title={t("agentsPage.noFavorites")} body={t(column ? "agentsPage.noFavoritesLine" : "agentsPage.noFavoritesTap")} />;
  if (place === "archived") return <SettingsEmpty icon={<Archive size={16} />} title={t("agentsPage.noArchived")} body={t("agentsPage.noArchivedLine")} />;
  if (place === "none") return <SettingsEmpty icon={<Users size={16} />} title={t("agentsPage.everyoneHasTeam")} />;
  return <SettingsEmpty icon={<Users size={16} />} title={t("agentsPage.teamEmpty")} />;
}
