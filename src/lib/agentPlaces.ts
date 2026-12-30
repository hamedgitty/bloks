// The Agents page's places (GitHub 525): everyone, the favorites, each
// team, the agents in no team, and the archived. What each lists, how many
// that is, and what letting go of an agent's card on one of them means.
//
// A favorite is a pinned agent, the same pin the sidebar's Favorites
// switch reads (agentFilter.ts); there is no second list. A team is a
// room, so its place lists the room's members, its lead first.
//
// A drop never does more than the card's own menu does: onto a team it is
// Move to team with the choice already made, by the same rules, and where
// those would refuse it the plan says why instead. The page draws what
// this decides while the card is still in the air, so a person knows what
// letting go will do before they do it.
//
// The place is kept for this window (sessionStorage): two windows may sit
// on two teams. No React in the part the tests read; the hook at the end
// is the app's.
import { useEffect, useState } from "react";

import { teamsOf, type OrgAgent, type OrgRow, type OrgTeam, type OrgView } from "./registry.ts";

export type AgentPlace = "all" | "favorites" | "none" | "archived" | `team:${string}`;

export const teamPlace = (id: string): AgentPlace => `team:${id}`;

/** The team a place is, by id, or null for one that is not a team. */
export const teamOfPlace = (place: AgentPlace): string | null => (place.startsWith("team:") ? place.slice(5) : null);

const FIXED: readonly string[] = ["all", "favorites", "none", "archived"];

/** What was kept, as a place; anything else is everyone. */
export function parsePlace(raw: unknown): AgentPlace {
  if (typeof raw !== "string") return "all";
  return FIXED.includes(raw) || /^team:[\w-]{1,80}$/.test(raw) ? (raw as AgentPlace) : "all";
}

/** The place to show: the one chosen, or everyone when it is a team that
 * is gone. */
export function placeNow(place: AgentPlace, view: OrgView): AgentPlace {
  const team = teamOfPlace(place);
  return team && !view.teams.some((t) => t.id === team) ? "all" : place;
}

const byName = (a: OrgAgent, b: OrgAgent) => a.name.localeCompare(b.name);

/** The agents a place lists, in its order: a team's lead first, the
 * favorites as they are held in the sidebar, the rest by name. Archived
 * agents are not in the registry; the page has those from the roster. */
export function agentsIn(view: OrgView, place: AgentPlace, favorites: readonly string[]): OrgAgent[] {
  const teamId = teamOfPlace(place);
  if (teamId) {
    const team = view.teams.find((t) => t.id === teamId);
    const members = view.agents.filter((a) => team?.members.includes(a.id)).sort(byName);
    return [...members.filter((a) => a.id === team?.lead), ...members.filter((a) => a.id !== team?.lead)];
  }
  if (place === "favorites") {
    const byId = new Map(view.agents.map((a) => [a.id, a]));
    return favorites.map((id) => byId.get(id)).filter((a): a is OrgAgent => Boolean(a));
  }
  if (place === "none") return view.agents.filter((a) => !teamsOf(view, a.id).length).sort(byName);
  if (place === "archived") return [];
  return [...view.agents].sort(byName);
}

/** What letting go of a card on a place would do, or why it would not. */
export type DropPlan =
  | { does: "star" }
  | { does: "move"; from: OrgTeam | null; to: OrgTeam | null }
  | { does: "nothing"; why: "favorite" | "teamless" | "solo" }
  | { does: "nothing"; why: "member" | "full" | "small"; team: OrgTeam };

/**
 * What dropping `id` on `onto` means, from the place the person is
 * looking at. A team it is dragged out of is the team it leaves: the one
 * on screen, or its only one. Dragged from a list of everyone while it is
 * in several, it joins and leaves none, since nothing said which. A team
 * of two keeps its agent, as the server insists, so that agent joins the
 * other as well. Null for a place that takes no drops.
 */
export function planDrop(
  view: OrgView,
  id: string,
  onto: AgentPlace,
  ctx: { here: AgentPlace; favorite: boolean; mayJoin: boolean; max: number },
): DropPlan | null {
  if (onto === "favorites") return ctx.favorite ? { does: "nothing", why: "favorite" } : { does: "star" };
  const teams = teamsOf(view, id);
  const onScreen = teams.find((team) => team.id === teamOfPlace(ctx.here)) ?? null;
  const small = (team: OrgTeam) => team.members.length <= 2;
  if (onto === "none") {
    if (!teams.length) return { does: "nothing", why: "teamless" };
    const from = onScreen ?? teams.find((team) => !small(team)) ?? teams[0];
    return small(from) ? { does: "nothing", why: "small", team: from } : { does: "move", from, to: null };
  }
  const to = view.teams.find((team) => team.id === teamOfPlace(onto));
  if (!to) return null;
  if (to.members.includes(id)) return { does: "nothing", why: "member", team: to };
  if (!ctx.mayJoin) return { does: "nothing", why: "solo" };
  if (to.members.length >= ctx.max) return { does: "nothing", why: "full", team: to };
  const from = onScreen ?? (teams.length === 1 ? teams[0] : null);
  return { does: "move", from: from && !small(from) ? from : null, to };
}

/** How one row of the reporting lines joins the rows around it: which of
 * the levels above it carry on past it, whether its own does, and whether
 * someone below reports to it. */
export interface TreeLines {
  level: number;
  /** For each level 1 to `level`, whether another row at it follows. */
  carries: boolean[];
  below: boolean;
}

/** The lines between the rows of a tree already in order, top down, with
 * anything deeper than `deepest` drawn at that level. */
export function treeLines(rows: readonly OrgRow[], deepest: number): TreeLines[] {
  const levels = rows.map((row) => Math.min(row.depth, deepest));
  const lines: TreeLines[] = [];
  const open: boolean[] = [];
  for (let i = levels.length - 1; i >= 0; i--) {
    const level = levels[i];
    lines[i] = {
      level,
      carries: Array.from({ length: level }, (_, l) => Boolean(open[l + 1])),
      below: levels[i + 1] !== undefined && levels[i + 1] > level,
    };
    open.length = Math.min(open.length, level + 1);
    open[level] = true;
  }
  return lines;
}

export const AGENT_PLACE_KEY = "bloks-agents-place";
const EVENT = "bloks:agents-place";

const local = (): Storage | undefined => {
  try {
    return typeof sessionStorage === "undefined" ? undefined : sessionStorage;
  } catch {
    return undefined;
  }
};

/** Puts the page on a place, whether it is open now or opened next. */
export function goToPlace(place: AgentPlace): void {
  try {
    local()?.setItem(AGENT_PLACE_KEY, place);
  } catch {
    // storage refused: the page still moves, for as long as it is open
  }
  if (typeof window !== "undefined") window.dispatchEvent(new CustomEvent(EVENT, { detail: place }));
}

/** Where the page is in this window. Everyone, to begin with. */
export function useAgentPlace(): [AgentPlace, (next: AgentPlace) => void] {
  const [place, setPlace] = useState<AgentPlace>(() => {
    try {
      return parsePlace(local()?.getItem(AGENT_PLACE_KEY));
    } catch {
      return "all";
    }
  });
  useEffect(() => {
    const heard = (e: Event) => setPlace(parsePlace((e as CustomEvent).detail));
    window.addEventListener(EVENT, heard);
    return () => window.removeEventListener(EVENT, heard);
  }, []);
  return [place, goToPlace];
}
