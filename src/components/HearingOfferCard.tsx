// An agent's request, on the owner's word, to set up hearing with an
// OpenAI key (server/hearing-setup.ts): one they gave Bloks already, or a
// key file nobody has read yet. The card says whose key, what it hears,
// where that goes and who pays, before anything is read or sent. The one
// thing the owner may add is the tick, off until they set it: that this
// agent may check and select this same key again later.
//
// Approve is the owner's alone, on a device of theirs (server/index.ts,
// hearing-key). This window on the server's own computer cannot show who
// is at it, so it says where to answer instead of offering a button that
// is refused. The same prompt may also wait in the owner's Telegram chat:
// either answer closes both.
import { useEffect, useId, useState, type ReactNode } from "react";
import { Check, Loader2 } from "@/components/icons";
import { api, type HearingOfferPlan } from "@/state/store";
import { destination } from "@/lib/attachments";
import { cn } from "@/lib/cn";
import { formatDate, t } from "@/lib/i18n";

const shell = "w-full max-w-[560px] animate-rise-in overflow-hidden rounded-2xl border bg-card shadow-[0_1px_3px_var(--shadow-color)]";
const eyebrow = "text-caption font-semibold uppercase tracking-[0.1em] text-brand-ink";
const primary =
  "flex items-center gap-1.5 rounded-xl bg-brand-ink px-3.5 py-2 text-ui font-medium text-brand-foreground transition-[transform,filter] duration-150 hover:brightness-95 active:scale-[0.98] disabled:opacity-60";
const quiet = "rounded-xl px-3 py-2 text-ui text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground disabled:opacity-60";

const when = (at: number) => formatDate(at, { month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" });

/** Whether this window is on the server's own computer, where nobody has
 * signed in. Null until known. */
function useOnServer(ask: boolean): boolean | null {
  const [here, setHere] = useState<boolean | null>(null);
  useEffect(() => {
    if (!ask) return;
    let on = true;
    void destination().then((d) => on && setHere(d.sameComputer));
    return () => {
      on = false;
    };
  }, [ask]);
  return here;
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 px-4 py-2 sm:flex-row sm:gap-3">
      <dt className="shrink-0 text-body text-muted-foreground sm:w-[112px]">{label}</dt>
      <dd className="min-w-0 flex-1 break-words text-body text-foreground">{children}</dd>
    </div>
  );
}

const Path = ({ children }: { children: string }) => <code className="break-all font-mono text-small text-foreground">{children}</code>;

/** The key by where the owner knows it from. */
function KeyWords({ plan }: { plan: HearingOfferPlan }) {
  const { key } = plan;
  if (key.kind === "path") return <Path>{key.path}</Path>;
  if (key.source === "pasted") return <>{t("hearingOffer.keySaved")}</>;
  return (
    <>
      <Path>{key.label ?? ""}</Path>
      <span className="block text-small text-muted-foreground">{t("hearingOffer.keyApproved")}</span>
    </>
  );
}

/** How it ended. What went wrong is the server's to say. */
function outcomeWords(plan: HearingOfferPlan): string {
  switch (plan.state) {
    case "approved":
      return plan.reconnect ? t("hearingOffer.approvedReconnect", { name: plan.agentName }) : t("hearingOffer.approvedSentence");
    case "declined":
      return t("hearingOffer.declinedSentence");
    case "replaced":
      return t("hearingOffer.replacedSentence");
    case "expired":
      return t("hearingOffer.expiredSentence");
    default:
      return plan.outcome ?? t("hearingOffer.closed");
  }
}

export function HearingOfferCard({ plan, messageId }: { plan: HearingOfferPlan; messageId: string }) {
  const [busy, setBusy] = useState<"approve" | "decline" | null>(null);
  const [reconnect, setReconnect] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const tick = useId();
  const open = plan.state === "pending";
  const onServer = useOnServer(open);
  const { key, agentName: name } = plan;
  const answer = (approve: boolean) => {
    setBusy(approve ? "approve" : "decline");
    setError(null);
    api("/api/speech/hearing-key", {
      method: approve ? "PUT" : "DELETE",
      body: JSON.stringify({ offer: plan.id, ...(approve && reconnect ? { reconnect: true } : {}) }),
    })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(null));
  };
  const heading = plan.state === "approved" ? t("hearingOffer.approved") : open || plan.state === "applying" ? t("hearingOffer.eyebrow") : t("hearingOffer.closed");
  return (
    <div className={shell} data-message={messageId}>
      <div className="px-4 pt-4">
        <div className={eyebrow}>{heading}</div>
        <div className="mt-1 text-lead font-semibold text-foreground">{t("hearingOffer.title", { name })}</div>
        {key.kind === "path" && key.changedSince !== undefined && (
          <p className="mt-1.5 text-body text-foreground">{t("hearingOffer.changedSince", { date: formatDate(key.changedSince, { month: "short", day: "numeric", year: "numeric" }) })}</p>
        )}
      </div>
      <dl className="mt-3 flex flex-col divide-y border-t">
        <Row label={key.kind === "path" ? t("hearingOffer.keyFile") : t("hearingOffer.key")}>
          <KeyWords plan={plan} />
        </Row>
        {key.kind === "path" && key.resolved && (
          <Row label={t("hearingOffer.leadsTo")}>
            <Path>{key.resolved}</Path>
          </Row>
        )}
        {key.kind === "path" && <Row label={t("hearingOffer.lastChanged")}>{when(key.changedAt)}</Row>}
        <Row label={t("hearingOffer.hears")}>{t("hearingOffer.hearsWhat")}</Row>
        <Row label={t("hearingOffer.sentTo")}>{plan.sendsTo === "api.openai.com" ? t("hearingOffer.openai") : plan.sendsTo}</Row>
        <Row label={t("hearingOffer.pays")}>{key.kind === "path" ? t("hearingOffer.paysUnknown") : t("hearingOffer.paysOwner")}</Row>
      </dl>
      {(open || plan.state === "applying") && (
        <p className="border-t px-4 py-3 text-body text-muted-foreground">{key.kind === "path" ? t("hearingOffer.whatFile") : t("hearingOffer.whatHeld")}</p>
      )}
      {open && onServer !== true && (
        <div className="flex gap-3 border-t px-4 py-3">
          <input
            id={tick}
            type="checkbox"
            checked={reconnect}
            disabled={busy !== null}
            onChange={(e) => setReconnect(e.target.checked)}
            aria-describedby={`${tick}-more`}
            className="mt-0.5 size-4 shrink-0 accent-(--brand)"
          />
          <div className="min-w-0 flex-1">
            <label htmlFor={tick} className="block cursor-pointer text-body font-medium text-foreground">
              {t("hearingOffer.reconnect", { name })}
            </label>
            <p id={`${tick}-more`} className="mt-0.5 text-small text-muted-foreground">
              {t("hearingOffer.reconnectMore")}
            </p>
          </div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-4 py-3">
        {open ? (
          <>
            {onServer === true ? (
              <p className="w-full text-body text-foreground">{t("hearingOffer.elsewhere")}</p>
            ) : (
              <button onClick={() => answer(true)} disabled={busy !== null || onServer === null} className={primary}>
                {busy === "approve" && <Loader2 size={14} className="animate-spin" />}
                {t("hearingOffer.approve")}
              </button>
            )}
            <button onClick={() => answer(false)} disabled={busy !== null} className={cn(quiet, onServer === true && "-ml-3")}>
              {t("hearingOffer.decline")}
            </button>
            {onServer === false && <span className="text-small text-muted-foreground">{t("hearingOffer.onlyIfYouApprove")}</span>}
          </>
        ) : plan.state === "applying" ? (
          <span className="flex items-center gap-1.5 text-body text-muted-foreground">
            <Loader2 size={14} className="animate-spin" /> {t("hearingOffer.checking")}
          </span>
        ) : (
          <span className="flex min-w-0 items-start gap-1.5 break-words text-body text-muted-foreground">
            {plan.state === "approved" && <Check size={14} className="mt-1 shrink-0" />} {outcomeWords(plan)}
          </span>
        )}
        {error && (
          <div role="alert" className="w-full text-body text-destructive">
            {error}
          </div>
        )}
      </div>
    </div>
  );
}
