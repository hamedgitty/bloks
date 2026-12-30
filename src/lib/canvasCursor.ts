// An agent's cursor on a canvas, in the agent's own colour.
//
// Excalidraw does not ask what colour a visitor is: it works one out from
// the visitor's id, one of 37 hues, all of them equally pale. So the id is
// chosen for the hue: the agent's own, with whatever ending makes it come
// out nearest the colour the agent wears everywhere else.

/** Excalidraw's own sum over an id (its clients.ts), which this has to
 * agree with to be any use. */
function hueOf(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i++) hash = (hash << 5) - hash + id.charCodeAt(i);
  return (Math.abs(hash) % 37) * 10;
}

/** The hue of a #rrggbb, or null for a grey or something else. */
export function hueOfHex(colour: string): number | null {
  const hex = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(colour);
  if (!hex) return null;
  const [r, g, b] = hex.slice(1).map((part) => parseInt(part, 16) / 255);
  const most = Math.max(r, g, b);
  const range = most - Math.min(r, g, b);
  if (range < 0.05) return null;
  const sixth = most === r ? ((g - b) / range + 6) % 6 : most === g ? (b - r) / range + 2 : (r - g) / range + 4;
  return sixth * 60;
}

const apart = (a: number, b: number) => Math.min(Math.abs(a - b), 360 - Math.abs(a - b));

/** An id for this agent that Excalidraw will draw in about this colour. */
export function cursorId(agentId: string, colour: string | undefined): string {
  const wanted = colour ? hueOfHex(colour) : null;
  if (wanted === null) return agentId;
  let best = agentId;
  for (let n = 0; n < 400 && apart(hueOf(best), wanted) > 5; n++) {
    const id = `${agentId}:${n}`;
    if (apart(hueOf(id), wanted) < apart(hueOf(best), wanted)) best = id;
  }
  return best;
}

/** What Excalidraw makes of an id, for the tests to hold it to. */
export const drawnHue = hueOf;
