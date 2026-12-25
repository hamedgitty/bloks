// The small question mark that holds the paragraph.
//
// Settings cards had grown explainers three lines deep, read once and
// scrolled past forever after. The explanation still matters the first
// time, so it moves behind a ? that answers on hover: the card keeps
// one line, the paragraph keeps its length, and neither crowds the
// other. Focus shows it too, for keyboards, and so does a tap: a finger
// never hovers, and the tooltip closes itself on a press, so a tap has to
// be answered here or the paragraph could not be read on a phone at all.
import { useRef, useState } from "react";
import { HelpCircle } from "@/components/icons";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";

export function InfoTip({ text, className }: { text: string; className?: string }) {
  const [open, setOpen] = useState(false);
  // what a finger found: whether it was open when it came down, or null
  // for a mouse and a key, which the tooltip answers by itself
  const tapped = useRef<boolean | null>(null);
  return (
    <TooltipProvider delayDuration={150}>
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <button
            type="button"
            aria-label={t("infoTip.moreAboutThis")}
            onPointerDown={(e) => {
              tapped.current = e.pointerType === "mouse" ? null : open;
            }}
            onClick={(e) => {
              if (tapped.current === null) return;
              e.preventDefault();
              setOpen(!tapped.current);
              tapped.current = null;
            }}
            className={cn(
              "relative touch-target rounded-full p-0.5 text-muted-foreground/60 transition-colors hover:text-foreground",
              className,
            )}
          >
            <HelpCircle size={14} />
          </button>
        </TooltipTrigger>
        <TooltipContent className="max-w-[300px] bg-popover px-3 py-2 text-small font-normal leading-relaxed text-popover-foreground shadow-lg [&_svg]:hidden">
          {text}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
