// The trace panel with a made-up turn in it (?trace=demo), for looking
// at the waterfall without an engine running. It asks no server: a turn
// from the fixture (src/lib/traceView.ts) is made again once a second,
// and the waterfall runs on in between.
import { useEffect, useMemo, useState } from "react";
import { fixtureScript, fixtureTrace } from "@/lib/traceView";
import { useTheme } from "@/lib/theme";
import { TraceWaterfall } from "./TraceWaterfall";
import { t } from "@/lib/i18n";

export function TraceDemo() {
  const { resolvedTheme, setTheme } = useTheme();
  const [epoch, setEpoch] = useState(() => Date.now());
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const script = useMemo(() => fixtureScript(11, { length: 70_000 }), []);
  const trace = fixtureTrace(script, epoch, now - epoch, "Opus 4.7");
  const groups = [{ id: "demo", botId: "demo-scout", name: "Scout", subtitle: "Opus 4.7", color: "blue", trace }];
  return (
    <div className="flex h-full items-stretch justify-center bg-sidebar p-6">
      {/* as wide as the panel beside a conversation (TracePanel.tsx) */}
      <aside className="flex w-[520px] max-w-full flex-col overflow-hidden rounded-xl border bg-background">
        <div className="flex h-11 shrink-0 items-center justify-between border-b pl-4 pr-2">
          <span className="text-ui font-semibold text-foreground">{t("traceDemo.timeline")}</span>
          <span className="flex gap-1 text-small text-muted-foreground">
            <button className="rounded-md px-2 py-1 hover:bg-accent" onClick={() => setTheme(resolvedTheme === "dark" ? "light" : "dark")}>
              {resolvedTheme === "dark" ? t("traceDemo.light") : t("traceDemo.dark")}
            </button>
            <button
              className="rounded-md px-2 py-1 hover:bg-accent"
              onClick={() => {
                setEpoch(Date.now());
                setNow(Date.now());
              }}
            >
              {t("traceDemo.replay")}
            </button>
          </span>
        </div>
        <TraceWaterfall groups={groups} now={now} className="min-h-0 flex-1" />
      </aside>
    </div>
  );
}
