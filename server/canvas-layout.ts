// Where things go when an agent draws more than one of them on a canvas
// (server/canvases.ts).
//
// An agent knows what leads to what; it is bad at guessing where forty
// boxes should sit so that no arrow crosses one. So for a diagram it says
// the things and what joins them, and the places are worked out here, the
// way any layered drawing of a graph is: each thing goes one step after
// whatever leads to it, things in one step are ordered to keep arrows from
// crossing, and an arrow that skips a step is given a way round through
// the steps between rather than over what is in them.
//
// Nothing here knows about Excalidraw: sizes in, places out.

export type Direction = "right" | "down";

export interface Sized {
  id: string;
  width: number;
  height: number;
}

export interface Joined {
  from: string;
  to: string;
  /** Whether words sit on it, which wants more room between the steps. */
  labelled?: boolean;
}

export interface Place {
  x: number;
  y: number;
}

export interface Laid {
  places: Map<string, Place>;
  /** For each edge, in the order given, the points it bends at between
   * its two ends; none for one that goes straight there. */
  bends: Place[][];
  width: number;
  height: number;
}

/** Room between two steps, and more of it where arrows carry words. */
const STEP = 90;
const STEP_LABELLED = 170;
/** Room between two things in one step, and beside an arrow passing. */
const BESIDE = 44;
const PASSING = 26;

interface Node {
  id: string;
  /** Along the way the diagram runs, and across it. */
  along: number;
  across: number;
  step: number;
  /** Where its middle sits across the diagram. */
  at: number;
  /** Not a thing but an arrow on its way past. */
  passing: boolean;
}

/**
 * Lays a diagram out from its things and what joins them. An edge naming
 * something that is not there, or joining a thing to itself, gets no place
 * and no bends; the caller has refused those already.
 */
export function layoutDiagram(things: readonly Sized[], edges: readonly Joined[], direction: Direction = "right"): Laid {
  const turned = direction === "down";
  const nodes = new Map<string, Node>();
  for (const t of things) {
    nodes.set(t.id, { id: t.id, along: turned ? t.height : t.width, across: turned ? t.width : t.height, step: 0, at: 0, passing: false });
  }
  const real = edges.map((e) => nodes.has(e.from) && nodes.has(e.to) && e.from !== e.to);

  // A loop has no first step, so the arrow that closes one is turned
  // round while the steps are worked out, and drawn the way it was said.
  const back = closing(things.map((t) => t.id), edges, real);
  const way = edges.map((e, i) => (back.has(i) ? { from: e.to, to: e.from } : { from: e.from, to: e.to }));
  setSteps(nodes, way, real);

  // an arrow that skips steps passes through each one between
  const chains: string[][] = edges.map(() => []);
  const links: Array<{ from: string; to: string }> = [];
  for (const [i, e] of way.entries()) {
    if (!real[i]) continue;
    let from = e.from;
    for (let step = nodes.get(e.from)!.step + 1; step < nodes.get(e.to)!.step; step++) {
      const id = `\u0000${i}:${step}`;
      nodes.set(id, { id, along: 0, across: 0, step, at: 0, passing: true });
      chains[i].push(id);
      links.push({ from, to: id });
      from = id;
    }
    links.push({ from, to: e.to });
  }

  const steps: Node[][] = [];
  for (const node of nodes.values()) (steps[node.step] ??= []).push(node);
  order(steps, links);
  settle(steps, links);

  // each step as deep as the deepest thing in it, with room for words on
  // the arrows that cross into the next
  const starts: number[] = [];
  let along = 0;
  for (const [n, step] of steps.entries()) {
    starts[n] = along;
    const words = edges.some((e, i) => real[i] && e.labelled && nodes.get(way[i].from)!.step <= n && nodes.get(way[i].to)!.step > n);
    along += Math.max(0, ...step.map((s) => s.along)) + (n < steps.length - 1 ? (words && !turned ? STEP_LABELLED : STEP) : 0);
  }
  const depth = steps.map((step) => Math.max(0, ...step.map((s) => s.along)));
  const top = Math.min(...[...nodes.values()].map((n) => n.at - n.across / 2), Infinity);
  const bottom = Math.max(...[...nodes.values()].map((n) => n.at + n.across / 2), -Infinity);
  const middle = (n: Node): Place => {
    const a = starts[n.step] + depth[n.step] / 2;
    const c = n.at - top;
    return turned ? { x: c, y: a } : { x: a, y: c };
  };

  const places = new Map<string, Place>();
  for (const t of things) {
    const m = middle(nodes.get(t.id)!);
    places.set(t.id, { x: Math.round(m.x - t.width / 2), y: Math.round(m.y - t.height / 2) });
  }
  const bends = edges.map((_, i) => {
    const points = chains[i].map((id) => middle(nodes.get(id)!));
    // two arrows between the same two things, one each way, would be
    // drawn on top of each other: the one coming back bows out
    if (back.has(i) && !points.length && edges.some((o, j) => j !== i && real[j] && o.from === edges[i].to && o.to === edges[i].from)) {
      const [a, b] = [middle(nodes.get(edges[i].from)!), middle(nodes.get(edges[i].to)!)];
      const bow = 34;
      points.push(turned ? { x: (a.x + b.x) / 2 + bow, y: (a.y + b.y) / 2 } : { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 + bow });
    }
    return (back.has(i) ? points.reverse() : points).map((p) => ({ x: Math.round(p.x), y: Math.round(p.y) }));
  });
  const across = Number.isFinite(top) ? bottom - top : 0;
  return { places, bends, width: Math.round(turned ? across : along), height: Math.round(turned ? along : across) };
}

/** The edges that close a loop, found by walking from each thing in the
 * order they were said, so the first one named stays first. */
function closing(ids: readonly string[], edges: readonly Joined[], real: readonly boolean[]): Set<number> {
  const out = new Map<string, number[]>();
  for (const [i, e] of edges.entries()) if (real[i]) out.set(e.from, [...(out.get(e.from) ?? []), i]);
  const back = new Set<number>();
  const state = new Map<string, "open" | "done">();
  for (const root of ids) {
    if (state.has(root)) continue;
    // by hand, not by recursion: a long chain is a deep one
    const walk: Array<{ id: string; next: number }> = [{ id: root, next: 0 }];
    state.set(root, "open");
    while (walk.length) {
      const here = walk[walk.length - 1];
      const i = out.get(here.id)?.[here.next++];
      if (i === undefined) {
        state.set(here.id, "done");
        walk.pop();
        continue;
      }
      const to = edges[i].to;
      if (state.get(to) === "open") back.add(i);
      else if (!state.has(to)) {
        state.set(to, "open");
        walk.push({ id: to, next: 0 });
      }
    }
  }
  return back;
}

/** Each thing one step after the last of what leads to it. */
function setSteps(nodes: Map<string, Node>, way: ReadonlyArray<{ from: string; to: string }>, real: readonly boolean[]) {
  const waiting = new Map<string, number>([...nodes.keys()].map((id) => [id, 0]));
  const out = new Map<string, string[]>();
  for (const [i, e] of way.entries()) {
    if (!real[i]) continue;
    waiting.set(e.to, waiting.get(e.to)! + 1);
    out.set(e.from, [...(out.get(e.from) ?? []), e.to]);
  }
  const ready = [...nodes.keys()].filter((id) => !waiting.get(id));
  for (let i = 0; i < ready.length; i++) {
    const from = nodes.get(ready[i])!;
    for (const id of out.get(from.id) ?? []) {
      const to = nodes.get(id)!;
      to.step = Math.max(to.step, from.step + 1);
      waiting.set(id, waiting.get(id)! - 1);
      if (!waiting.get(id)) ready.push(id);
    }
  }
}

/** Things in one step put in the order of what they join in the step
 * before, then in the step after, a few times over: the usual way to keep
 * arrows from crossing, and near enough for a drawing people will move. */
function order(steps: Node[][], links: ReadonlyArray<{ from: string; to: string }>) {
  const before = new Map<string, string[]>();
  const after = new Map<string, string[]>();
  for (const l of links) {
    before.set(l.to, [...(before.get(l.to) ?? []), l.from]);
    after.set(l.from, [...(after.get(l.from) ?? []), l.to]);
  }
  const rank = new Map<string, number>();
  const note = (step: Node[]) => step.forEach((n, i) => rank.set(n.id, i / Math.max(1, step.length - 1 || 1)));
  steps.forEach(note);
  const sweep = (step: Node[], beside: Map<string, string[]>) => {
    const want = new Map(step.map((n, i) => {
      const joined = beside.get(n.id) ?? [];
      return [n.id, joined.length ? joined.reduce((sum, id) => sum + (rank.get(id) ?? 0), 0) / joined.length : i / Math.max(1, step.length - 1)] as const;
    }));
    step.sort((a, b) => want.get(a.id)! - want.get(b.id)!);
    note(step);
  };
  for (let pass = 0; pass < 4; pass++) {
    for (let n = 1; n < steps.length; n++) sweep(steps[n], before);
    for (let n = steps.length - 2; n >= 0; n--) sweep(steps[n], after);
  }
}

/** Where each thing sits across the diagram: as near as it can be to the
 * middle of what it joins, without touching its neighbours. */
function settle(steps: Node[][], links: ReadonlyArray<{ from: string; to: string }>) {
  const byId = new Map(steps.flat().map((n) => [n.id, n] as const));
  const joined = new Map<string, Node[]>();
  for (const l of links) {
    joined.set(l.from, [...(joined.get(l.from) ?? []), byId.get(l.to)!]);
    joined.set(l.to, [...(joined.get(l.to) ?? []), byId.get(l.from)!]);
  }
  const room = (a: Node, b: Node) => a.across / 2 + b.across / 2 + (a.passing || b.passing ? PASSING : BESIDE);
  for (const step of steps) {
    let at = 0;
    step.forEach((n, i) => {
      at = i ? at + room(step[i - 1], n) : 0;
      n.at = at;
    });
    const middle = at / 2;
    for (const n of step) n.at -= middle;
  }
  for (let pass = 0; pass < 6; pass++) {
    const walk = pass % 2 ? [...steps].reverse() : steps;
    for (const step of walk) {
      const want = step.map((n) => {
        const beside = joined.get(n.id) ?? [];
        return beside.length ? beside.reduce((sum, b) => sum + b.at, 0) / beside.length : n.at;
      });
      // pushed apart from the first down, then from the last up, and the
      // middle of the two taken, so neither end is favoured
      const down = [...want];
      for (let i = 1; i < step.length; i++) down[i] = Math.max(down[i], down[i - 1] + room(step[i - 1], step[i]));
      const up = [...want];
      for (let i = step.length - 2; i >= 0; i--) up[i] = Math.min(up[i], up[i + 1] - room(step[i], step[i + 1]));
      step.forEach((n, i) => (n.at = (down[i] + up[i]) / 2));
    }
  }
}

export interface FlowNode {
  id: string;
  text: string;
}

/**
 * A diagram said in a line of words: "Landing page > Email > First reply",
 * several of them with a new line or a semicolon between, and words on an
 * arrow after a colon: "Email > Drop off: no answer". The same words are
 * the same thing wherever they appear. Null when nothing leads anywhere.
 */
export function readFlow(said: string): { nodes: FlowNode[]; edges: Array<{ from: string; to: string; text?: string }> } | null {
  const nodes = new Map<string, FlowNode>();
  const edges: Array<{ from: string; to: string; text?: string }> = [];
  const thing = (words: string): string | null => {
    const text = words.replace(/\s+/g, " ").trim();
    if (!text) return null;
    const key = text.toLowerCase();
    if (!nodes.has(key)) nodes.set(key, { id: `n${nodes.size + 1}`, text });
    return nodes.get(key)!.id;
  };
  for (const line of said.split(/[\n;]+/)) {
    const parts = line.split(/\s*(?:->|=>|→|>)\s*/);
    // the words after the last colon are the arrow's, when there is one
    // to say them on: "https://..." alone keeps its own colon
    let label: string | undefined;
    if (parts.length > 1) {
      const last = parts[parts.length - 1];
      const cut = last.search(/:\s/);
      if (cut > 0) {
        label = last.slice(cut + 1).trim() || undefined;
        parts[parts.length - 1] = last.slice(0, cut);
      }
    }
    const ids = parts.map(thing).filter((id): id is string => id !== null);
    for (let i = 1; i < ids.length; i++) {
      if (ids[i - 1] === ids[i]) continue;
      edges.push({ from: ids[i - 1], to: ids[i], ...(label && i === ids.length - 1 ? { text: label } : {}) });
    }
  }
  return edges.length ? { nodes: [...nodes.values()], edges } : null;
}
