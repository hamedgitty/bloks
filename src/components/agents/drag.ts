// An agent's card in the hand: what is dragged, the face and name that
// follow the pointer, and the words for what letting go would do. What it
// means is decided in src/lib/agentPlaces.ts; the drop itself is the
// page's (AgentsPage.tsx), where the same thing asked for from the menu
// also ends up.
//
// The browser's own drag does the rest: it waits for the pointer to travel
// before it starts, so a click is still a click, and Escape puts the card
// back with nothing changed.
import type { OrgAgent } from "@/lib/registry";
import type { DropPlan } from "@/lib/agentPlaces";
import { MAX_MEMBERS } from "@/lib/roomEdit";
import { t } from "@/lib/i18n";

export const AGENT_CARD_TYPE = "application/x-bloks-agent-card";

/** Where a person types or picks inside a card. Dragging across one of
 * these selects its words, as it does anywhere else. */
const FIELD = "input, textarea, select";
/** What the pointer came down on, which the drag itself does not say. */
let pressed: Element | null = null;

/** The face and the name on a small tag, drawn off the edge of the page
 * for the moment the browser takes its picture of it. */
function preview(card: HTMLElement, name: string): HTMLElement {
  const tag = document.createElement("div");
  tag.className =
    "pointer-events-none fixed -left-[9999px] top-0 flex max-w-[260px] items-center gap-2 rounded-xl border bg-popover py-1.5 pl-1.5 pr-3 text-body font-medium text-popover-foreground";
  // drawn, or a photo of their own: either is the first thing in its box
  const face = card.querySelector("[data-agent-face]")?.firstElementChild?.cloneNode(true);
  tag.style.setProperty("--card-face", "24px");
  if (face) tag.append(face);
  const words = document.createElement("span");
  words.className = "truncate";
  words.textContent = name;
  tag.append(words);
  document.body.append(tag);
  return tag;
}

/** What lets a card be dragged to a place in the column. */
export function cardDrag(agent: OrgAgent, onDrag: ((agent: OrgAgent | null) => void) | null) {
  if (!onDrag) return {};
  return {
    draggable: true,
    onPointerDown: (e: React.PointerEvent<HTMLElement>) => {
      pressed = e.target as Element;
    },
    onDragStart: (e: React.DragEvent<HTMLElement>) => {
      if (pressed?.closest(FIELD)) {
        e.preventDefault();
        return;
      }
      e.dataTransfer.setData(AGENT_CARD_TYPE, agent.id);
      e.dataTransfer.effectAllowed = "move";
      const tag = preview(e.currentTarget, agent.name);
      e.dataTransfer.setDragImage(tag, 18, 18);
      window.setTimeout(() => tag.remove());
      onDrag(agent);
      // Heard on the card itself rather than through React: a drop can
      // take the card off this place, and then it is out of the page and
      // passes nothing up.
      e.currentTarget.addEventListener("dragend", () => onDrag(null), { once: true });
    },
  };
}

/** What letting go here does, or why it does nothing. */
export function dropWords(agent: OrgAgent, plan: DropPlan): string {
  const { name } = agent;
  if (plan.does === "star") return t("agentsPage.dropStars", { name });
  if (plan.does === "move") {
    if (plan.from && plan.to) return t("agentsPage.dropMoves", { name, from: plan.from.name, to: plan.to.name });
    return plan.to ? t("agentsPage.dropAdds", { name, team: plan.to.name }) : t("agentsPage.dropLeaves", { name, team: plan.from?.name ?? "" });
  }
  switch (plan.why) {
    case "favorite":
      return t("agentsPage.alreadyFavorite", { name });
    case "teamless":
      return t("agentsPage.alreadyTeamless", { name });
    case "solo":
      return t("agentsPage.joinsNoTeam", { name });
    case "member":
      return t("agentsPage.alreadyMember", { name, team: plan.team.name });
    case "full":
      return t("agentsPage.teamFull", { team: plan.team.name, count: MAX_MEMBERS });
    case "small":
      return t("agentsPage.moveTooSmall", { team: plan.team.name });
  }
}
