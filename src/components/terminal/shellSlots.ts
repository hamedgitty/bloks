// Where each shell's screen is on the page, so one of them can sit on a
// side of its own while the rest stay in the terminal (src/lib/dock.ts,
// moveShell).
//
// The terminal panel draws every shell's screen, each into an element of
// its own, and that element is what moves: into the panel's box, or into
// the pane of the side dock the shell was moved to. It is the trick the
// whole panel uses to change sides (TerminalDock.tsx), for the same
// reason. A screen built again on every move would be replayed from the
// server, and one on a stream of its own would hold a second connection
// where a browser keeps six.
import { useState } from "react";

export interface ShellSlots {
  /** The element that shell's screen is drawn into. */
  holder(id: string): HTMLDivElement;
  /** The ref of the box the screen should be in now. */
  attach(id: string): (node: HTMLDivElement | null) => void;
}

export function shellSlots(create: () => HTMLDivElement = () => document.createElement("div")): ShellSlots {
  const holders = new Map<string, HTMLDivElement>();
  const refs = new Map<string, (node: HTMLDivElement | null) => void>();
  const holder = (id: string) => {
    let element = holders.get(id);
    if (!element) {
      element = create();
      // no box of its own: the screen fills whatever box it is put in
      element.className = "contents";
      element.dataset.shell = id;
      holders.set(id, element);
    }
    return element;
  };
  return {
    holder,
    attach(id) {
      let ref = refs.get(id);
      if (!ref) {
        ref = (node) => {
          if (node && holder(id).parentNode !== node) node.appendChild(holder(id));
        };
        refs.set(id, ref);
      }
      return ref;
    },
  };
}

export function useShellSlots(): ShellSlots {
  return useState(() => shellSlots())[0];
}
