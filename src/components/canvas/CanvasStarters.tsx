// An empty canvas: three things to start from, each drawn small as what it
// becomes, over a board that can be drawn on straight away. A starter is
// laid out by the server like anything an agent draws (server/canvases.ts),
// in the person's own language, and is theirs from then on.
import { useState } from "react";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import { addToCanvas } from "@/components/library/actions";

type Starter = "flow" | "board" | "map";

function itemsFor(starter: Starter): unknown[] {
  if (starter === "board") {
    return [
      {
        kind: "board",
        columns: [
          { title: t("canvas.starter.boardTodo"), color: "yellow", cards: [t("canvas.starter.boardCard")] },
          { title: t("canvas.starter.boardDoing"), color: "blue", cards: [] },
          { title: t("canvas.starter.boardDone"), color: "green", cards: [] },
        ],
      },
    ];
  }
  if (starter === "map") {
    return [
      {
        kind: "diagram",
        nodes: [
          { id: "idea", text: t("canvas.starter.mapIdea"), shape: "ellipse", color: "yellow" },
          { id: "why", text: t("canvas.starter.mapWhy"), color: "blue" },
          { id: "who", text: t("canvas.starter.mapWho"), color: "green" },
          { id: "how", text: t("canvas.starter.mapHow"), color: "purple" },
          { id: "when", text: t("canvas.starter.mapWhen"), color: "orange" },
        ],
        edges: ["why", "who", "how", "when"].map((to) => ({ from: "idea", to })),
      },
    ];
  }
  return [
    {
      kind: "diagram",
      nodes: [
        { id: "start", text: t("canvas.starter.flowStart"), shape: "ellipse", color: "green" },
        { id: "step", text: t("canvas.starter.flowStep") },
        { id: "choice", text: t("canvas.starter.flowChoice"), shape: "diamond", color: "yellow" },
        { id: "done", text: t("canvas.starter.flowDone"), shape: "ellipse", color: "blue" },
      ],
      edges: [
        { from: "start", to: "step" },
        { from: "step", to: "choice" },
        { from: "choice", to: "done", text: t("canvas.starter.flowYes") },
        { from: "choice", to: "step", text: t("canvas.starter.flowNo") },
      ],
    },
  ];
}

/** Each starter as itself, a few strokes of it. */
function Glyph({ of }: { of: Starter }) {
  const line = { fill: "none", stroke: "currentColor", strokeWidth: 1.5, strokeLinecap: "round" as const, strokeLinejoin: "round" as const };
  return (
    <svg viewBox="0 0 96 56" className="h-14 w-24 text-muted-foreground" aria-hidden>
      {of === "flow" && (
        <>
          <ellipse cx="13" cy="28" rx="9" ry="7" className="fill-success/25" stroke="currentColor" strokeWidth="1.5" />
          <rect x="31" y="21" width="18" height="14" rx="3" {...line} />
          <path d="M66 17 77 28 66 39 55 28Z" className="fill-warning/25" stroke="currentColor" strokeWidth="1.5" strokeLinejoin="round" />
          <path d="M22 28h8M49 28h5M77 28h12m-4-3.500 4 3.500-4 3.500M66 39c0 9-26 9-26-3" {...line} />
        </>
      )}
      {of === "board" && (
        <>
          <path d="M10 10h18M39 10h18M68 10h18" {...line} strokeWidth={2.5} />
          <rect x="9" y="17" width="20" height="13" rx="3" className="fill-warning/25" stroke="currentColor" strokeWidth="1.5" />
          <rect x="9" y="34" width="20" height="13" rx="3" className="fill-warning/25" stroke="currentColor" strokeWidth="1.5" />
          <rect x="38" y="17" width="20" height="13" rx="3" className="fill-brand-soft" stroke="currentColor" strokeWidth="1.5" />
          <rect x="67" y="17" width="20" height="13" rx="3" className="fill-success/25" stroke="currentColor" strokeWidth="1.5" />
        </>
      )}
      {of === "map" && (
        <>
          <ellipse cx="22" cy="28" rx="13" ry="9" className="fill-warning/25" stroke="currentColor" strokeWidth="1.5" />
          <path d="M34 25C46 20 46 9 58 9M35 28C46 26 48 22 58 22M35 29c11 2 13 6 23 6M34 32c12 4 12 15 24 15" {...line} />
          {[5, 18, 31, 43].map((y) => (
            <rect key={y} x="59" y={y} width="24" height="8" rx="2.500" {...line} />
          ))}
        </>
      )}
    </svg>
  );
}

export function CanvasStarters({ canvasId, compact }: { canvasId: string; compact: boolean }) {
  const [busy, setBusy] = useState(false);
  const start = async (starter: Starter) => {
    setBusy(true);
    await addToCanvas(canvasId, itemsFor(starter));
    setBusy(false);
  };
  return (
    <div className="pointer-events-none absolute inset-0 z-[3] flex flex-col items-center justify-center gap-4 px-4 pb-24 pt-20 text-center">
      <p className="text-ui font-medium text-foreground">{t("canvas.startTitle")}</p>
      <div className={cn("flex flex-wrap justify-center gap-2", compact && "max-w-[300px]")}>
        {(["flow", "board", "map"] as const).map((starter) => (
          <button
            key={starter}
            type="button"
            disabled={busy}
            onClick={() => void start(starter)}
            className="pointer-events-auto flex flex-col items-center gap-1.5 rounded-xl border bg-popover px-3 pb-2.5 pt-3 text-body text-foreground outline-none transition-[background-color,border-color,scale] duration-150 ease-out hover:border-brand/50 hover:bg-brand-soft active:scale-[0.98] disabled:opacity-60"
          >
            <Glyph of={starter} />
            {t(`canvas.starter.${starter}`)}
          </button>
        ))}
      </div>
      <p className="max-w-[40ch] text-pretty text-body text-muted-foreground">{t("canvas.startHint")}</p>
    </div>
  );
}
