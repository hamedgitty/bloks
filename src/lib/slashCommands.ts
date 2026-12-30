// The composer's `/` list (#51): which skill is being typed, which ones
// match, what inserting one does, and which parts of the text to mark as
// a skill. Kept apart from the component so it can be tested without a DOM.
import { t, type MessageKey } from "./i18n.ts";

export interface Command {
  id: string;
  name: string;
  description: string;
  /** "bloks" is Bloks' own: the server answers it, and no engine hears it. */
  source: "library" | "engine" | "bloks";
  kind?: "skill" | "command";
  prefix?: "$";
}

/** Bloks' own commands, offered in every agent conversation that takes
 * them. A command, so only at the start of a message, which is the only
 * place the server reads one (isGoalCommand in server/goals.ts,
 * readTurnChanges in server/turn-changes.ts). */
export const BLOKS_COMMANDS: Command[] = [
  {
    id: "goal",
    name: "goal",
    // read as the list draws it, so it follows the language
    get description() {
      return t("slashCommands.goal");
    },
    source: "bloks",
    kind: "command",
  },
  {
    id: "turnchanges",
    name: "turnchanges",
    get description() {
      return t("slashCommands.turnchanges");
    },
    source: "bloks",
    kind: "command",
  },
];

/** What the lane says of the commands it takes (clientBot in the server). */
type LaneCommands = { noGoals?: boolean; setsTurnChanges?: boolean };

/**
 * The list for one conversation: Bloks' own first, then what the agent
 * and its engine offer. An engine command or skill of the same name gives
 * way, because typing it reaches Bloks, never the engine. A conversation
 * that takes no goal (a rehearsal, a shared room's, the unlisted mail
 * one) is offered none, and `/turnchanges` is offered only where the
 * server says it works, which an older server never does.
 */
export function withBloksCommands(commands: Command[], lane: LaneCommands | undefined): Command[] {
  const own = BLOKS_COMMANDS.filter((c) => (c.id === "turnchanges" ? lane?.setsTurnChanges : !lane?.noGoals));
  const taken = new Set(own.map((c) => c.id));
  return [...own, ...commands.filter((c) => c.prefix || !taken.has(c.id))];
}

/**
 * The `/word` being typed at the caret, or null. A slash counts anywhere
 * in the message as long as it starts a word, so "please /tl" opens the
 * list and "and/or" or a path like "src/app" do not.
 */
export function slashAt(text: string, caret: number): { start: number; query: string } | null {
  const before = text.slice(0, caret);
  const start = before.lastIndexOf("/");
  if (start === -1) return null;
  if (start > 0 && !/\s/.test(before[start - 1])) return null;
  const query = before.slice(start + 1);
  if (/[\s/]/.test(query)) return null;
  return { start, query };
}

/**
 * How well a command matches what was typed, higher is better, or -1 for
 * no match. An id that starts with the query beats one that contains it,
 * which beats letters found in order (the fuzzy case: "tdr" finds tldr).
 * The name is tried too, so a skill can be found by what it is called.
 */
export function score(command: Command, query: string): number {
  const q = query.toLowerCase();
  if (!q) return 1;
  const fields = [command.id.toLowerCase(), command.name.toLowerCase()];
  let best = -1;
  for (const [i, field] of fields.entries()) {
    // the id is what gets inserted, so it edges out the name
    const weight = i === 0 ? 1 : 0.9;
    if (field.startsWith(q)) best = Math.max(best, 300 * weight - field.length);
    else if (field.includes(q)) best = Math.max(best, 200 * weight - field.indexOf(q));
    else if (inOrder(field, q)) best = Math.max(best, 100 * weight - field.length);
  }
  return best;
}

function inOrder(field: string, q: string): boolean {
  let at = 0;
  for (const ch of field) if (ch === q[at]) at++;
  return at === q.length;
}

/** Matching commands, best first: on a tie Bloks' own lead, then library
 * skills, then the engine's. */
export function matches(commands: Command[], query: string, limit = 8, atStart = true): Command[] {
  const rank = { bloks: 0, library: 1, engine: 2 } as const;
  return commands
    .filter((c) => atStart || c.kind !== "command")
    .map((c) => ({ c, s: score(c, query) }))
    .filter((x) => x.s >= 0)
    .sort((a, b) => b.s - a.s || rank[a.c.source] - rank[b.c.source] || a.c.id.localeCompare(b.c.id))
    .slice(0, limit)
    .map((x) => x.c);
}

/** What each source is called in the list. */
const SOURCE_LABELS: Record<Command["source"], MessageKey> = {
  bloks: "slashCommands.source.bloks",
  library: "slashCommands.source.library",
  engine: "slashCommands.source.engine",
};

/**
 * Matches gathered under where they come from, Bloks' own first, then
 * the agent's skills, then the engine's, each keeping its best-first
 * order. The list reads by source, so the arrow keys walk it in the same
 * order: the flat list for picking is these groups end to end, never the
 * ranking they came in, or ↓ would jump between groups.
 */
export function grouped(commands: Command[]): Array<{ source: Command["source"]; label: string; commands: Command[] }> {
  const order: Array<Command["source"]> = ["bloks", "library", "engine"];
  return order
    .map((source) => ({ source, label: t(SOURCE_LABELS[source]), commands: commands.filter((c) => c.source === source) }))
    .filter((g) => g.commands.length > 0);
}

/** The text with the half-typed `/word` replaced by the chosen command,
 * and where the caret goes after it. */
export function insert(text: string, start: number, caret: number, id: string, prefix = "/"): { text: string; caret: number } {
  const after = text.slice(caret);
  const spaced = after.startsWith(" ") ? "" : " ";
  const next = `${text.slice(0, start)}${prefix}${id}${spaced}${after}`;
  // after the space either way, ready for the next word
  return { text: next, caret: start + id.length + 2 };
}

/**
 * The text cut into plain runs and `/id` runs for known commands, for the
 * composer to mark the skills a message carries. Every character is in
 * exactly one run, in order, so the runs laid over the textarea line up
 * with what is typed.
 */
export function segments(text: string, ids: Set<string>, dollarIds: Set<string> = new Set()): Array<{ text: string; skill: boolean }> {
  const out: Array<{ text: string; skill: boolean }> = [];
  if (!ids.size && !dollarIds.size) return text ? [{ text, skill: false }] : [];
  // Match the actual invocation IDs, including plugin and MCP namespaces.
  const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokens = [...ids].map((id) => "/" + id).concat([...dollarIds].map((id) => "$" + id)).sort((a, b) => b.length - a.length).map(escape);
  const pattern = new RegExp(`(^|[\\s\x22\x27<]|\\p{Ps}|\\p{Pi})(${tokens.join("|")})(?=$|[^A-Za-z0-9_-])`, "gu");
  let last = 0;
  for (const m of text.matchAll(pattern)) {
    const token = m[2];
    const at = (m.index ?? 0) + m[1].length;
    if (!(token.startsWith("$") ? dollarIds : ids).has(token.slice(1))) continue;
    if (token.startsWith("$") && /[A-Za-z0-9_:-]/.test(text[at + token.length] ?? "")) continue;
    if (token.startsWith("/") && m[1] && !/\s/.test(m[1])) continue;
    if (token.startsWith("/") && text[at + token.length] && !/[\s,.;:!?)\]]/.test(text[at + token.length])) continue;
    if (at > last) out.push({ text: text.slice(last, at), skill: false });
    out.push({ text: token, skill: true });
    last = at + token.length;
  }
  if (last < text.length) out.push({ text: text.slice(last), skill: false });
  return out;
}
