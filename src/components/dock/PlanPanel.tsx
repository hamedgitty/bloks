// The side dock's Plan panel: the steps the conversation's agent last
// showed, and where each stands (src/lib/stepPlan.ts). The card itself scrolls
// away as the conversation goes on; this keeps the newest one in view,
// and it moves on when the agent shows it again.
import { ListChecks } from "@/components/icons";
import { StepRows } from "@/components/Gallery";
import { fetchedWords } from "@/lib/catalog";
import { t } from "@/lib/i18n";
import type { Plan } from "@/lib/stepPlan";

export function PlanPanel({ plan, agentName }: { plan: Plan | null; agentName: string }) {
  if (!plan) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-1.5 px-6 text-center">
        <div className="mb-1 flex size-9 items-center justify-center rounded-xl bg-muted text-muted-foreground">
          <ListChecks size={18} />
        </div>
        <p className="text-ui font-medium text-foreground">{t("dock.plan.none")}</p>
        <p className="max-w-[38ch] text-pretty text-body text-muted-foreground">{t("dock.plan.noneHint", { name: agentName })}</p>
      </div>
    );
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-3.5">
      <h3 className="break-words text-ui font-medium text-foreground [overflow-wrap:anywhere]">{plan.title ?? t("dock.plan.label")}</h3>
      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 text-small text-muted-foreground">
        <span className="tabular-nums">{t("dock.plan.done", { done: plan.done, total: plan.steps.length })}</span>
        {plan.live ? (
          <span className="flex items-center gap-1.5 text-foreground">
            <span aria-hidden className="size-1.5 rounded-full bg-working motion-safe:animate-pulse" />
            {t("dock.plan.live")}
          </span>
        ) : (
          <span>{t("dock.plan.shown", { when: fetchedWords(plan.at) })}</span>
        )}
      </p>
      <div className="mt-3.5">
        <StepRows steps={plan.steps} live={plan.live} />
      </div>
    </div>
  );
}
