// Moving an agent between teams, from its card's menu or by dropping the
// card on a team: which team it leaves, when it is in more than one, and
// which it joins, or none. A drop opens it with both already chosen and
// the button under the thumb, so Enter finishes it. What happens to the
// agent's reporting line is said before it is done, by the server's own
// rule (moveCarriesLine in src/lib/registry.ts).
import { useState } from "react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SettingsSelect } from "@/components/SettingsLayout";
import { moveCarriesLine, teamsOf, teamsToJoin, type OrgAgent, type OrgTeam, type OrgView } from "@/lib/registry";
import { MAX_MEMBERS } from "@/lib/roomEdit";
import { t } from "@/lib/i18n";

/** What a drop already said. */
export interface MoveStart {
  from: string | null;
  to: string | null;
}

export function MoveTeamDialog({
  agent,
  view,
  start,
  onClose,
  onMove,
}: {
  agent: OrgAgent;
  view: OrgView;
  start?: MoveStart;
  onClose: () => void;
  onMove: (from: OrgTeam | null, to: OrgTeam | null) => Promise<string | null>;
}) {
  const teams = teamsOf(view, agent.id);
  const choices = teamsToJoin(view, agent.id, MAX_MEMBERS);
  const [fromId, setFromId] = useState(start ? (start.from ?? "") : (teams[0]?.id ?? ""));
  const [toId, setToId] = useState(start ? (start.to ?? "") : (choices[0]?.id ?? ""));
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);
  const from = teams.find((team) => team.id === fromId) ?? null;
  const to = choices.find((team) => team.id === toId) ?? null;
  const byId = new Map(view.agents.map((a) => [a.id, a]));
  const carries = moveCarriesLine(view, agent.id, from, to);
  const tooSmall = Boolean(from && from.members.length <= 2);
  const nothing = !from && !to;
  const line = carries
    ? to?.lead
      ? t("agentsPage.moveLineFollows", { name: agent.name, lead: byId.get(to.lead)?.name ?? "" })
      : t("agentsPage.moveLineClears", { name: agent.name })
    : t("agentsPage.moveLineStays", { name: agent.name });
  // an agent in no team is added to one, and is told of no team it leaves
  const adds = teams.length === 0;
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="w-[calc(100vw-24px)] max-w-[460px]">
        <DialogTitle className="break-words pr-6 text-heading">{t(adds ? "agentsPage.addTitle" : "agentsPage.moveTitle", { name: agent.name })}</DialogTitle>
        <DialogDescription>{t(adds ? "agentsPage.addLine" : "agentsPage.moveLine")}</DialogDescription>
        <div className="mt-2 grid gap-3">
          {teams.length > 0 && (
            <label className="grid gap-1.5 text-body font-medium text-muted-foreground">
              {t("agentsPage.moveFrom")}
              <SettingsSelect value={fromId} onChange={(e) => setFromId(e.target.value)} aria-label={t("agentsPage.moveFrom")}>
                {teams.map((team) => (
                  <option key={team.id} value={team.id}>
                    {team.name}
                  </option>
                ))}
                {choices.length > 0 && <option value="">{t("agentsPage.stayInAll")}</option>}
              </SettingsSelect>
            </label>
          )}
          <label className="grid gap-1.5 text-body font-medium text-muted-foreground">
            {t("agentsPage.moveTo")}
            <SettingsSelect value={toId} onChange={(e) => setToId(e.target.value)} aria-label={t("agentsPage.moveTo")}>
              {choices.map((team) => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
              {teams.length > 0 && <option value="">{t("agentsPage.noTeam")}</option>}
            </SettingsSelect>
          </label>
          <p className="text-pretty text-small leading-relaxed text-muted-foreground">
            {tooSmall && from ? t("agentsPage.moveTooSmall", { team: from.name }) : line}
          </p>
          {refused && (
            <p role="alert" className="text-pretty text-small text-destructive">
              {refused}
            </p>
          )}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <Button variant="secondary" onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            autoFocus={Boolean(start)}
            disabled={busy || nothing || tooSmall}
            onClick={async () => {
              setBusy(true);
              setRefused(await onMove(from, to));
              setBusy(false);
            }}
          >
            {adds ? t("common.add") : t("agentsPage.move")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
