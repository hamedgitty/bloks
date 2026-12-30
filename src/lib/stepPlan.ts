// The plan a conversation is on (GitHub 522), for the side dock's Plan
// panel: the newest list of steps its agent showed, with where each step
// stands.
//
// It is the card an agent already puts in the conversation (`bloks show
// steps`, server/components.ts), found and kept in view while the
// conversation moves on under it. An agent that gets further shows the
// list again, and the newest one is the plan. Nothing is asked of an
// engine here: the to-do list some engines keep for themselves is not in
// what a driver passes on, so it is not in this panel either.
//
// No React and no page: the tests read it.
import type { Message } from "../state/reducer.ts";

export type StepState = "done" | "doing" | "todo" | "failed";

export interface PlanStep {
  label: string;
  state: StepState;
  detail?: string;
}

export interface Plan {
  /** The message it was shown in. */
  messageId: string;
  title?: string;
  steps: PlanStep[];
  /** When it was shown, epoch milliseconds. */
  at: number;
  done: number;
  /** The turn that showed it is still going. */
  live: boolean;
}

const STATES: readonly string[] = ["done", "doing", "todo", "failed"];

/** The steps in a component as it was stored. Read rather than trusted: a
 * workspace moved from another version can hold a shape this one does not
 * draw, and a step that cannot be read is left out. */
function stepsOf(component: Record<string, unknown>): PlanStep[] {
  if (component.kind !== "steps" || !Array.isArray(component.steps)) return [];
  return component.steps.flatMap((raw: unknown) => {
    const step = (raw ?? {}) as Record<string, unknown>;
    if (typeof step.label !== "string" || !step.label.trim()) return [];
    return [
      {
        label: step.label,
        state: STATES.includes(step.state as string) ? (step.state as StepState) : "todo",
        ...(typeof step.detail === "string" && step.detail ? { detail: step.detail } : {}),
      },
    ];
  });
}

/**
 * The plan to show for a conversation, or for one agent's rows of a
 * room's (rowsOfAgent in roomDock.ts): the last list of steps in it.
 *
 * It is live while the agent works and nobody has said anything since. A
 * plan from an earlier turn stays, since it is still the last one, but a
 * step it left at "doing" is not being done now, and must not look it.
 */
export function planIn(messages: readonly Message[], working: boolean): Plan | null {
  let spokenSince = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === "user") spokenSince = true;
    if (m.kind !== "component" || m.deleted || !m.component) continue;
    const steps = stepsOf(m.component as Record<string, unknown>);
    if (!steps.length) continue;
    const title = (m.component as Record<string, unknown>).title;
    return {
      messageId: m.id,
      ...(typeof title === "string" && title.trim() ? { title } : {}),
      steps,
      at: m.at,
      done: steps.filter((step) => step.state === "done").length,
      live: working && !spokenSince,
    };
  }
  return null;
}

/** How far along it is, beside its name in the dock: "2/5". */
export function planCount(plan: Plan | null): string | undefined {
  return plan ? `${plan.done}/${plan.steps.length}` : undefined;
}
