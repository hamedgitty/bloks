// A tab closes with the middle button, as a browser's does (GitHub 593).
// Pressing it would otherwise start the browser's scroll-by-dragging on
// some systems, so the press is taken; the close itself runs on the
// click, once the button comes back up over the same tab, so a press
// dragged away from it closes nothing.
import type { MouseEvent } from "react";

/** Handlers that run `close` on a middle click, or nothing when the tab
 * cannot be closed (no `close`): then the press is left alone too. */
export function middleClickCloses(close: (() => void) | undefined) {
  if (!close) return {};
  return {
    onMouseDown: (e: MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    },
    onAuxClick: (e: MouseEvent) => {
      if (e.button !== 1) return;
      e.preventDefault();
      e.stopPropagation();
      close();
    },
  };
}
