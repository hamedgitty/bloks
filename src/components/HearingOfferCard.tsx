// An agent's request, on the owner's word, to set up hearing with an
// OpenAI key file (server/hearing-setup.ts). The words are the server's
// own and shown whole, the file on a line of its own exactly as it will be
// read. Approve and Decline are the owner's alone, on a device of theirs
// (server/index.ts, hearing-key); from anywhere else the server refuses
// and says why. The same prompt may also wait in the owner's Telegram
// chat: either answer closes both.
import { useState } from "react";
import { Check, Loader2 } from "@/components/icons";
import { api, type HearingOfferPlan } from "@/state/store";
import { t } from "@/lib/i18n";

const shell = "w-full max-w-[560px] animate-rise-in overflow-hidden rounded-2xl border bg-card shadow-[0_1px_3px_var(--shadow-color)]";
const eyebrow = "text-caption font-semibold uppercase tracking-[0.1em] text-brand-ink";
const primary =
  "flex items-center gap-1.5 rounded-xl bg-brand-ink px-3.5 py-2 text-ui font-medium text-brand-foreground transition-[transform,filter] duration-150 hover:brightness-95 active:scale-[0.98] disabled:opacity-60";
const quiet = "rounded-xl px-3 py-2 text-ui text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground disabled:opacity-60";

export function HearingOfferCard({ plan, messageId }: { plan: HearingOfferPlan; messageId: string }) {
  const [busy, setBusy] = useState<"approve" | "decline" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const answer = (approve: boolean) => {
    setBusy(approve ? "approve" : "decline");
    setError(null);
    // the card's place, so a prompt that ended with a restart can say so
    const where = { lane: plan.laneId, message: messageId };
    api("/api/speech/hearing-key", {
      method: approve ? "PUT" : "DELETE",
      body: JSON.stringify(approve ? { source: "path", id: plan.id, ...where } : { offer: plan.id, ...where }),
    })
      .catch((e: Error) => setError(e.message))
      .finally(() => setBusy(null));
  };
  const heading = plan.state === "approved" ? t("hearingOffer.approved") : plan.state === "pending" || plan.state === "applying" ? t("hearingOffer.eyebrow") : t("hearingOffer.closed");
  return (
    <div className={shell}>
      <div className="px-4 pt-4">
        <div className={eyebrow}>{heading}</div>
        <div className="mt-1 text-lead font-semibold text-foreground">{t("hearingOffer.title")}</div>
      </div>
      <div className="mt-2 flex flex-col gap-2 px-4 pb-3 text-body text-foreground">
        {plan.text.split("\n").map((line, i) =>
          line === plan.path ? (
            <code key={i} className="block break-all rounded-md bg-muted px-2 py-1 font-mono text-small text-foreground">
              {line}
            </code>
          ) : (
            <p key={i} className="whitespace-pre-wrap break-words">
              {line}
            </p>
          ),
        )}
      </div>
      <div className="flex flex-wrap items-center gap-2 border-t bg-muted/30 px-4 py-3">
        {plan.state === "pending" ? (
          <>
            <button onClick={() => answer(true)} disabled={busy !== null} className={primary}>
              {busy === "approve" && <Loader2 size={14} className="animate-spin" />}
              {t("hearingOffer.approve")}
            </button>
            <button onClick={() => answer(false)} disabled={busy !== null} className={quiet}>
              {t("hearingOffer.decline")}
            </button>
          </>
        ) : plan.state === "applying" ? (
          <span className="flex items-center gap-1.5 text-body text-muted-foreground">
            <Loader2 size={14} className="animate-spin" /> {t("hearingOffer.checking")}
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-body text-muted-foreground">
            {plan.state === "approved" && <Check size={14} />} {plan.outcome ?? t("hearingOffer.closed")}
          </span>
        )}
        {error && <div className="w-full text-body text-destructive">{error}</div>}
      </div>
    </div>
  );
}
