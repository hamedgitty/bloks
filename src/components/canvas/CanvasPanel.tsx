// The side panel's Canvas (src/lib/dock.ts, "canvas"): one of the
// workspace's canvases beside a conversation, so the person and the agent
// they are talking to can draw on it while they talk. Which canvas is
// remembered with the conversation; until one is picked, or after the one
// it showed is deleted, the panel lists them, with a new one a press away.
import { Plus, Shapes } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { useStore } from "@/state/store";
import { dock, type DockPlace } from "@/lib/dock";
import { formatWhen } from "@/state/store";
import { t } from "@/lib/i18n";
import { useLibrary } from "@/components/library/useLibrary";
import { newCanvas } from "@/components/library/actions";
import { CanvasView } from "./CanvasView";

export function CanvasPanel({ placeKey, place, shown }: { placeKey: string; place: DockPlace; shown: boolean }) {
  if (!shown) return null;
  if (place.canvas) {
    return <CanvasView key={place.canvas} canvasId={place.canvas} compact onBack={() => dock.closeCanvas(placeKey)} onGone={() => dock.closeCanvas(placeKey)} />;
  }
  return <CanvasPicker placeKey={placeKey} />;
}

function CanvasPicker({ placeKey }: { placeKey: string }) {
  const { dispatch } = useStore();
  const { data } = useLibrary();
  const start = async () => {
    const id = await newCanvas();
    if (id) dock.openCanvas(placeKey, id);
  };
  const canvases = data?.canvases ?? null;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b px-3">
        <span className="text-ui font-medium text-foreground">{t("canvas.panelTitle")}</span>
        <Button size="sm" variant="secondary" onClick={() => void start()}>
          <Plus size={14} />
          {t("library.newCanvas")}
        </Button>
      </div>
      {canvases === null ? null : canvases.length === 0 ? (
        <div className="flex flex-1 flex-col items-center justify-center gap-3 p-6 text-center">
          <span className="flex size-10 items-center justify-center rounded-xl bg-brand-soft text-brand-ink">
            <Shapes size={20} />
          </span>
          <p className="max-w-[34ch] text-pretty text-body text-muted-foreground">{t("canvas.panelEmpty")}</p>
          <Button size="sm" variant="brand" onClick={() => void start()}>
            {t("library.newCanvas")}
          </Button>
        </div>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto p-2">
          {canvases.map((canvas) => (
            <li key={canvas.id}>
              <button
                type="button"
                onClick={() => dock.openCanvas(placeKey, canvas.id)}
                className="flex w-full items-center gap-3 rounded-lg p-2 text-left outline-none transition-colors duration-150 hover:bg-accent/60 focus-visible:ring-2 focus-visible:ring-ring/50"
              >
                <span className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-brand-soft text-brand-ink">
                  <Shapes size={17} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-body font-medium text-foreground">{canvas.name}</span>
                  <span className="block truncate text-small text-muted-foreground">
                    {t("library.things", { count: canvas.elements })} · {formatWhen(canvas.modifiedAt)}
                  </span>
                </span>
              </button>
            </li>
          ))}
          <li className="px-2 pt-3">
            <button
              type="button"
              onClick={() => dispatch({ type: "openLibrary", canvas: null })}
              className="text-small text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
            >
              {t("canvas.allInLibrary")}
            </button>
          </li>
        </ul>
      )}
    </div>
  );
}
