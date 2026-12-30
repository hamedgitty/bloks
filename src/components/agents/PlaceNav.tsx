// The Agents page's column: everyone, the favorites, each team, the agents
// in no team, and the archived, as the Library's shelves are laid out
// (library/LibraryPage.tsx). On a narrow window the same places are a
// menu beside the search.
//
// While a card is being dragged the column is where it can go. A place
// that would take it is outlined, the one under the pointer fills in, one
// that would not is dimmed, and the line at the foot of the column says
// what letting go there does, or why it does nothing.
import { useEffect, useState } from "react";
import { Archive, ChevronDown, Star, UserMinus, Users } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { AgentAvatar } from "@/components/Avatar";
import type { Bot } from "@/state/store";
import { teamPlace, type AgentPlace, type DropPlan } from "@/lib/agentPlaces";
import type { OrgAgent, OrgTeam } from "@/lib/registry";
import { ShowColumn, SideColumn } from "@/components/SideColumn";
import { useColumnFolded, type SideColumnSize } from "@/lib/sideColumn";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { AGENT_CARD_TYPE, dropWords } from "./drag";

const AGENTS_COLUMN = "agents";
const AGENTS_COLUMN_SIZE: SideColumnSize = { min: 190, max: 360, initial: 232, foldBelow: 150 };

/** A place's name, as the column, the menu and the page's words have it. */
export function placeName(place: AgentPlace, teams: readonly OrgTeam[]): string {
  switch (place) {
    case "all":
      return t("sidebar.agentFilter.all");
    case "favorites":
      return t("sidebar.agentFilter.favorites");
    case "none":
      return t("agentsPage.noTeam");
    case "archived":
      return t("agentsPage.archived");
    default:
      return teams.find((team) => teamPlace(team.id) === place)?.name ?? "";
  }
}

/** A team's mark: its lead's face, and another member's behind it. */
export function TeamFaces({ team, bots }: { team: OrgTeam; bots: ReadonlyMap<string, Bot> }) {
  const ids = team.lead ? [team.lead, ...team.members.filter((id) => id !== team.lead)] : team.members;
  const [front, back] = ids.map((id) => bots.get(id)).filter((b): b is Bot => Boolean(b));
  if (!front) return <Users size={15} />;
  return (
    <span className="relative block size-5">
      {back && <AgentAvatar bot={back} size={13} className="absolute bottom-0 right-0 opacity-80" />}
      <AgentAvatar bot={front} size={back ? 14 : 18} className={cn("absolute", back ? "left-0 top-0" : "left-px top-px")} />
    </span>
  );
}

interface PlacesProps {
  place: AgentPlace;
  onPlace: (place: AgentPlace) => void;
  teams: readonly OrgTeam[];
  bots: ReadonlyMap<string, Bot>;
  counts: ((place: AgentPlace) => number) | null;
}

export function PlaceNav({
  place,
  onPlace,
  teams,
  bots,
  counts,
  dragging,
  plan,
  onDrop,
}: PlacesProps & {
  /** The agent whose card is in the air. */
  dragging: OrgAgent | null;
  plan: (agent: OrgAgent, onto: AgentPlace) => DropPlan | null;
  onDrop: (agent: OrgAgent, onto: AgentPlace) => void;
}) {
  const [over, setOver] = useState<AgentPlace | null>(null);
  // Escape puts the card back wherever it was held
  useEffect(() => {
    if (!dragging) setOver(null);
  }, [dragging]);
  const aimed = dragging && over ? plan(dragging, over) : null;

  const row = (key: AgentPlace, icon: React.ReactNode) => {
    const here = place === key;
    const name = placeName(key, teams);
    const does = dragging ? plan(dragging, key) : null;
    const takes = does !== null && does.does !== "nothing";
    // Taken even where it does nothing, so letting go there can say why
    // rather than being ignored.
    const above = (e: React.DragEvent) => {
      if (!does || !e.dataTransfer.types.includes(AGENT_CARD_TYPE)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      setOver(key);
    };
    return (
      <li key={key}>
        <button
          type="button"
          onClick={() => onPlace(key)}
          aria-current={here ? "page" : undefined}
          title={name}
          data-agent-place={key}
          onDragEnter={above}
          onDragOver={above}
          onDragLeave={() => setOver((now) => (now === key ? null : now))}
          onDrop={(e) => {
            if (!dragging || !does) return;
            e.preventDefault();
            setOver(null);
            onDrop(dragging, key);
          }}
          className={cn(
            "flex h-8 w-full items-center gap-2 rounded-lg px-2 text-left text-body outline-none transition-[background-color,color,opacity,box-shadow] duration-150",
            here ? "bg-accent font-medium text-foreground" : "text-muted-foreground hover:bg-accent/60 hover:text-foreground",
            takes && "text-foreground ring-1 ring-inset ring-brand-ink/45",
            takes && over === key && "bg-brand-soft ring-2 ring-brand-ink",
            dragging && !takes && "opacity-45",
          )}
        >
          <span aria-hidden className="pointer-events-none flex size-5 shrink-0 items-center justify-center">
            {icon}
          </span>
          <span className="pointer-events-none min-w-0 flex-1 truncate">{name}</span>
          {counts && <span className="pointer-events-none text-small tabular-nums text-muted-foreground">{counts(key)}</span>}
        </button>
      </li>
    );
  };

  return (
    <SideColumn id={AGENTS_COLUMN} size={AGENTS_COLUMN_SIZE} as="nav" label={t("agentsPage.places")} className="hidden h-full bg-sidebar md:flex">
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-3 pb-6 pt-9">
        <ul className="flex flex-col gap-0.5">
          {row("all", <Users size={15} />)}
          {row("favorites", <Star size={15} />)}
        </ul>
        <div>
          <h2 className="mb-1 pl-2 text-small font-medium text-muted-foreground">{t("agentsPage.teams")}</h2>
          {counts && teams.length === 0 && <p className="mb-1 px-2 text-pretty text-small text-muted-foreground">{t("agentsPage.noTeams")}</p>}
          <ul className="flex flex-col gap-0.5">
            {teams.map((team) => row(teamPlace(team.id), <TeamFaces team={team} bots={bots} />))}
            {row("none", <UserMinus size={15} />)}
          </ul>
        </div>
        <ul>{row("archived", <Archive size={15} />)}</ul>
      </div>
      {dragging && (
        <p role="status" className="shrink-0 animate-pop-in border-t px-5 py-4 text-pretty text-small text-foreground">
          {aimed ? dropWords(dragging, aimed) : t("agentsPage.dropHint", { name: dragging.name })}
        </p>
      )}
    </SideColumn>
  );
}

/** The same places as a menu, where the window has no room for the column
 * or the column is folded. */
export function PlacePicker({ place, onPlace, teams, counts }: Omit<PlacesProps, "bots">) {
  const folded = useColumnFolded(AGENTS_COLUMN, AGENTS_COLUMN_SIZE);
  const item = (key: AgentPlace) => (
    <DropdownMenuRadioItem key={key} value={key}>
      <span className="flex min-w-0 items-center gap-3">
        <span className="min-w-0 flex-1 truncate">{placeName(key, teams)}</span>
        {counts && <span className="text-small tabular-nums text-muted-foreground">{counts(key)}</span>}
      </span>
    </DropdownMenuRadioItem>
  );
  return (
    <div className={cn("flex min-w-0 max-w-[45%] shrink-0 items-center gap-1", !folded && "md:hidden")}>
      {folded && <ShowColumn id={AGENTS_COLUMN} className="-ml-2" />}
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button variant="outline" className="w-full min-w-0 shrink gap-1.5 px-2.5 font-normal" aria-label={t("agentsPage.placeChosen", { place: placeName(place, teams) })}>
            <span className="truncate">{placeName(place, teams)}</span>
            <ChevronDown size={14} />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="max-h-[min(420px,70vh)] w-[min(280px,calc(100vw-32px))] overflow-y-auto">
          <DropdownMenuRadioGroup value={place} onValueChange={(next) => onPlace(next as AgentPlace)}>
            {item("all")}
            {item("favorites")}
            <DropdownMenuSeparator />
            <DropdownMenuLabel>{t("agentsPage.teams")}</DropdownMenuLabel>
            {teams.map((team) => item(teamPlace(team.id)))}
            {item("none")}
            <DropdownMenuSeparator />
            {item("archived")}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}
