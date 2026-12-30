// One agent on the Agents page: who it is, the teams and skills it has,
// and the two things the owner sets here, what to contact it for and who
// it reports to. The star keeps it among the favorites, which are the
// pinned agents of the sidebar; the menu has everything the card does and
// everything dragging it does.
//
// The two fields stand in a column of their own where there is room, so
// forty of them read down the page as a list, and drop under the name
// where there is not. They look like words until the pointer or the
// keyboard is on them.
import { useEffect, useState } from "react";
import { ArrowRight, Crown, GripVertical, MessageCircle, MoreHorizontal, RotateCcw, Settings, Star, StarFilled } from "@/components/icons";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tip } from "@/components/ui/tooltip";
import { AgentAvatar } from "@/components/Avatar";
import { useModelLabel } from "@/components/NewRoomDialog";
import { SavedMark, SettingsSelect } from "@/components/SettingsLayout";
import type { Bot } from "@/state/store";
import { teamOfPlace, teamPlace, type AgentPlace, type TreeLines } from "@/lib/agentPlaces";
import { leadChoices, teamsOf, teamsToJoin, type OrgAgent, type OrgTeam, type OrgView } from "@/lib/registry";
import { MAX_MEMBERS, mayJoinRoom } from "@/lib/roomEdit";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { cardDrag } from "./drag";

/** Skills shown on a card before the rest fold into a count. */
const SKILLS_SHOWN = 4;

// A card's measures, smaller where the list is narrow: its left edge, its
// face, and how far each level of the reporting lines stands in. The lines
// between the cards are drawn from the same three.
const MEASURES = "[--card-pad:14px] [--card-face:28px] [--card-step:18px] @min-[520px]:[--card-pad:20px] @min-[520px]:[--card-face:32px] @min-[520px]:[--card-step:24px]";
/** A face at that size, over the one the avatar is asked for. */
const FACE = "size-(--card-face)!";

/** What a card asks the page to do. */
export interface CardActions {
  onSave: (path: string, body: Record<string, unknown>) => Promise<boolean>;
  onOpen: (id: string) => void;
  onSettings: (id: string) => void;
  onMakeLead: (team: OrgTeam, agent: OrgAgent) => void;
  onMove: (agent: OrgAgent) => void;
  onFavorite: (id: string, on: boolean) => void;
  onPlace: (place: AgentPlace) => void;
}

/** The star's id, for the page to put the keyboard back on one. */
export const starId = (id: string) => `agent-star-${id}`;

/** The cards of a place, in one box like the rows of a settings group. */
export function CardList({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <ul aria-label={label} className="@container flex flex-col divide-y overflow-hidden rounded-2xl border bg-card">
      {children}
    </ul>
  );
}

/** Who reports to whom, drawn down the side of the cards: a line from
 * under a lead's face, and a turn off it to each one that reports to it. */
function Branches({ tree }: { tree: TreeLines }) {
  const under = (level: number) => `calc(var(--card-pad) + var(--card-step) * ${level} + var(--card-face) / 2)`;
  const middle = "calc(var(--card-top) + var(--card-face) / 2)";
  const line = "absolute w-px bg-foreground";
  // faint as one drawing rather than line by line, so where two meet is no
  // darker than either
  return (
    <span aria-hidden className="pointer-events-none absolute inset-0 opacity-15">
      {tree.carries.map((on, i) => {
        const left = under(i);
        // a level above its own only passes by; at its own the line turns
        // to it, and goes on when another reports to the same lead
        const turns = i + 1 === tree.level;
        return (
          <span key={i} className="contents">
            {on && <span className={cn(line, "-top-px bottom-0")} style={{ left }} />}
            {turns && (
              <span
                className="absolute -top-px rounded-bl-lg border-b border-l border-foreground"
                style={{ left, height: middle, width: "calc(var(--card-step) - var(--card-face) / 2 - 2px)" }}
              />
            )}
          </span>
        );
      })}
      {tree.below && <span className={cn(line, "bottom-0")} style={{ left: under(tree.level), top: "calc(var(--card-top) + var(--card-face) + 4px)" }} />}
    </span>
  );
}

export function AgentCard({
  agent,
  bot,
  view,
  place,
  tree,
  actions,
  onDrag,
  dragged,
}: {
  agent: OrgAgent;
  bot: Bot | undefined;
  view: OrgView;
  place: AgentPlace;
  /** Its place in the reporting lines, where the list is drawn as them. */
  tree?: TreeLines;
  actions: CardActions;
  /** Null where there is nowhere to drag it to. */
  onDrag: ((agent: OrgAgent | null) => void) | null;
  /** This is the card in the air. */
  dragged: boolean;
}) {
  const modelLabel = useModelLabel();
  const teams = teamsOf(view, agent.id);
  // the team on screen is not said again on each of its cards, except on
  // the one that leads it
  const shownTeams = teams.filter((team) => team.id !== teamOfPlace(place) || team.lead === agent.id);
  const skills = bot?.skills ?? [];
  const favorite = Boolean(bot?.pinned);
  return (
    <li
      data-agent-card={agent.id}
      {...cardDrag(agent, onDrag)}
      className={cn(
        MEASURES,
        "group/card relative grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 py-(--card-top) pr-2 transition-[background-color,opacity] duration-150 [--card-top:14px] hover:bg-accent/25 @min-[520px]:pr-3 @min-[700px]:grid-cols-[auto_minmax(0,1fr)_minmax(0,300px)_auto]",
        dragged && "opacity-40",
      )}
      style={{ paddingLeft: `calc(var(--card-pad) + var(--card-step) * ${tree?.level ?? 0})` }}
    >
      {tree && <Branches tree={tree} />}
      {onDrag && (
        <GripVertical
          size={14}
          aria-hidden
          className="pointer-events-none absolute left-0.5 text-muted-foreground opacity-0 transition-opacity duration-150 group-hover/card:opacity-60"
          style={{ top: "calc(var(--card-top) + var(--card-face) / 2 - 7px)" }}
        />
      )}
      <span data-agent-face className="flex shrink-0">
        {bot && <AgentAvatar bot={bot} size={32} className={FACE} />}
      </span>
      <div className="min-w-0">
        <div className="flex min-w-0 items-center gap-2">
          <button type="button" onClick={() => actions.onOpen(agent.id)} title={agent.name} className="min-w-0 truncate rounded text-left text-ui font-medium text-foreground hover:underline">
            {agent.name}
          </button>
          {agent.reports.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 text-small text-muted-foreground">
              <Crown size={13} aria-hidden />
              {t("agentsPage.leads", { count: agent.reports.length })}
            </span>
          )}
        </div>
        <p className="line-clamp-2 break-words text-body text-muted-foreground" title={agent.title || undefined}>
          {agent.title || t("agentsPage.noRole")}
        </p>
        <div className="mt-1.5 flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-1">
          {shownTeams.map((team) => (
            <button
              key={team.id}
              type="button"
              onClick={() => actions.onPlace(teamPlace(team.id))}
              title={team.lead === agent.id ? t("agentsPage.leadsTeam", { team: team.name }) : team.name}
              className="inline-flex max-w-[180px] items-center gap-1 rounded-md border px-1.5 py-px text-caption text-foreground/80 transition-colors duration-150 hover:bg-accent hover:text-foreground"
            >
              {team.lead === agent.id && <Crown size={11} role="img" className="shrink-0" aria-label={t("agentsPage.leadsTeam", { team: team.name })} />}
              <span className="truncate">{team.name}</span>
            </button>
          ))}
          {skills.length > 0 && (
            <span role="group" aria-label={t("agentsPage.skillsOf", { name: agent.name })} className="contents">
              {skills.slice(0, SKILLS_SHOWN).map((skill) => (
                <span key={skill} title={skill} className="max-w-[180px] truncate rounded-md bg-muted px-1.5 py-0.5 text-caption text-muted-foreground">
                  {skill}
                </span>
              ))}
              {skills.length > SKILLS_SHOWN && (
                <span className="text-caption tabular-nums text-muted-foreground" title={skills.slice(SKILLS_SHOWN).join(", ")}>
                  {t("agentsPage.moreSkills", { count: skills.length - SKILLS_SHOWN })}
                </span>
              )}
            </span>
          )}
          {bot && (
            <span className="max-w-[180px] truncate text-caption text-muted-foreground" title={t("agentsPage.model")}>
              {modelLabel(bot)}
            </span>
          )}
        </div>
      </div>
      {/* before the buttons for the keyboard, as it is read; under the
          name and across to the edge where there is no column for it */}
      <CardFields agent={agent} view={view} onSave={actions.onSave} />
      <div className="col-start-3 row-start-1 flex shrink-0 items-center @min-[700px]:col-start-4">
        <Tip label={favorite ? t("agentsPage.unfavorite") : t("agentsPage.favorite")}>
          <Button
            id={starId(agent.id)}
            size="icon"
            variant="ghost"
            aria-label={t("agentsPage.favoriteFor", { name: agent.name })}
            aria-pressed={favorite}
            onClick={() => actions.onFavorite(agent.id, !favorite)}
            className={cn(
              favorite ? "text-warning hover:text-warning" : "opacity-0 focus-visible:opacity-100 group-hover/card:opacity-100 pointer-coarse:opacity-100",
            )}
          >
            {favorite ? <StarFilled size={16} aria-hidden /> : <Star size={16} aria-hidden />}
          </Button>
        </Tip>
        <CardMenu agent={agent} bot={bot} view={view} teams={teams} favorite={favorite} actions={actions} />
      </div>
    </li>
  );
}

/** What the owner sets on the card. A field shows its edge only while it
 * is being pointed at or typed in, and always where there is no pointer
 * to point with. */
function CardFields({ agent, view, onSave }: { agent: OrgAgent; view: OrgView; onSave: CardActions["onSave"] }) {
  const [line, setLine] = useState(agent.contactFor);
  const [saved, setSaved] = useState(false);
  useEffect(() => setLine(agent.contactFor), [agent.contactFor]);
  const choices = leadChoices(view, agent.id);
  const path = `/api/registry/agents/${agent.id}`;
  const saveLine = async () => {
    if (line.trim() === agent.contactFor) return;
    if (await onSave(path, { contactFor: line })) {
      setSaved(true);
      window.setTimeout(() => setSaved(false), 1400);
    }
  };
  const label = "flex min-h-7 items-center text-small text-muted-foreground";
  return (
    <div className="col-span-2 col-start-2 row-start-2 mt-2 grid min-w-0 grid-cols-[auto_minmax(0,1fr)] content-start items-start gap-x-1.5 gap-y-0.5 pr-2 @min-[700px]:col-span-1 @min-[700px]:col-start-3 @min-[700px]:row-start-1 @min-[700px]:-mt-0.5 @min-[700px]:pr-0">
      <span className={label}>{t("agentsPage.contactFor")}</span>
      <span className="relative flex min-w-0">
        <textarea
          rows={1}
          value={line}
          onChange={(e) => setLine(e.target.value.replace(/\n/g, " "))}
          onBlur={() => void saveLine()}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) {
              e.preventDefault();
              e.currentTarget.blur();
            } else if (e.key === "Escape") {
              e.stopPropagation();
              setLine(agent.contactFor);
            }
          }}
          maxLength={200}
          placeholder={t("agentsPage.contactForPlaceholder")}
          aria-label={t("agentsPage.contactForFor", { name: agent.name })}
          className="min-h-7 w-full min-w-0 resize-none rounded-lg border border-transparent bg-transparent px-2 py-1 text-body leading-[18px] text-foreground outline-none transition-[border-color,background-color] duration-150 [field-sizing:content] placeholder:text-muted-foreground hover:border-input focus-visible:border-ring/60 focus-visible:bg-background pointer-coarse:border-input"
        />
        <span className={cn("pointer-events-none absolute right-2 top-1 rounded", saved && "bg-card pl-1.5")}>
          <SavedMark on={saved} />
        </span>
      </span>
      {(choices.length > 0 || agent.lead) && (
        <>
          <span className={label}>{t("agentsPage.reportsTo")}</span>
          <SettingsSelect
            aria-label={t("agentsPage.reportsToFor", { name: agent.name })}
            value={agent.lead ?? ""}
            onChange={(e) => void onSave(path, { lead: e.target.value || null })}
            className="w-full [&_select]:h-7 [&_select]:border-transparent [&_select]:bg-transparent [&_select]:pl-2 hover:[&_select]:border-input focus-within:[&_select]:border-ring/60 pointer-coarse:[&_select]:border-input"
          >
            <option value="">{t("agentsPage.nobody")}</option>
            {choices.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </SettingsSelect>
        </>
      )}
    </div>
  );
}

/** A card's menu: the agent's conversation and settings, the star, then
 * the team actions, which are only offered where they can be done. */
function CardMenu({
  agent,
  bot,
  view,
  teams,
  favorite,
  actions,
}: {
  agent: OrgAgent;
  bot: Bot | undefined;
  view: OrgView;
  teams: OrgTeam[];
  favorite: boolean;
  actions: CardActions;
}) {
  const crownable = teams.filter((team) => team.lead !== agent.id);
  const joinable = Boolean(bot && mayJoinRoom(bot)) && teamsToJoin(view, agent.id, MAX_MEMBERS).length > 0;
  const movable = teams.length > 0 || joinable;
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button size="icon" variant="ghost" className="data-[state=open]:bg-accent" aria-label={t("agentsPage.moreFor", { name: agent.name })}>
          <MoreHorizontal size={16} aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="min-w-[220px] max-w-[320px]">
        <DropdownMenuItem onSelect={() => actions.onOpen(agent.id)}>
          <MessageCircle aria-hidden />
          {t("agentsPage.openChat")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => actions.onSettings(agent.id)}>
          <Settings aria-hidden />
          {t("agentsPage.openSettings")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => actions.onFavorite(agent.id, !favorite)}>
          {favorite ? <StarFilled aria-hidden /> : <Star aria-hidden />}
          {favorite ? t("agentsPage.unfavorite") : t("agentsPage.favorite")}
        </DropdownMenuItem>
        {(crownable.length > 0 || movable) && <DropdownMenuSeparator />}
        {crownable.map((team) => (
          <DropdownMenuItem key={team.id} onSelect={() => actions.onMakeLead(team, agent)}>
            <Crown aria-hidden />
            <span className="truncate">{t("agentsPage.makeLeadOf", { team: team.name })}</span>
          </DropdownMenuItem>
        ))}
        {movable && (
          <DropdownMenuItem onSelect={() => actions.onMove(agent)}>
            <ArrowRight aria-hidden />
            {teams.length ? t("agentsPage.moveToTeam") : t("agentsPage.addToTeam")}
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** An archived agent, with the one thing to do about it. */
export function ArchivedCard({ bot, says, onRestore }: { bot: Bot; says: string; onRestore: () => void }) {
  return (
    <li className="flex items-center gap-3 py-3.5 pl-5 pr-4">
      <AgentAvatar bot={bot} size={32} className="opacity-60 grayscale" />
      <div className="min-w-0 flex-1">
        <p className="truncate text-ui font-medium text-foreground" title={bot.name}>
          {bot.name}
        </p>
        <p className="line-clamp-2 break-words text-body text-muted-foreground">{says}</p>
      </div>
      <Button size="sm" variant="secondary" data-agent-restore={bot.id} aria-label={t("agentsPage.restoreFor", { name: bot.name })} onClick={onRestore}>
        <RotateCcw size={14} aria-hidden />
        {t("sidebar.restore")}
      </Button>
    </li>
  );
}
