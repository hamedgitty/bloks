// A shell's name being typed, in place of its tab: in the terminal's own
// strip, and in the side dock's (dock/SideDock.tsx).
import { useRef } from "react";
import { t } from "@/lib/i18n";

/** A tab being renamed: Enter or leaving keeps the name, Escape does not. */
export function RenameField({ title, onDone }: { title: string; onDone: (title: string) => void }) {
  const done = useRef(false);
  const finish = (value: string) => {
    if (done.current) return;
    done.current = true;
    onDone(value);
  };
  return (
    <input
      autoFocus
      defaultValue={title}
      aria-label={t("terminal.tabName")}
      maxLength={40}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => finish(e.currentTarget.value)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === "Enter") {
          e.preventDefault();
          finish(e.currentTarget.value);
        } else if (e.key === "Escape") {
          // handled here, so it neither closes the panel nor the window
          e.preventDefault();
          finish(title);
        }
      }}
      className="h-7 w-[150px] shrink-0 rounded-md border bg-background px-2 text-body text-foreground outline-none"
    />
  );
}
