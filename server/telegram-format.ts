// An agent's reply, as messages Telegram will take.
//
// Two things stand between a reply and a phone. Telegram refuses a
// message over 4096 characters, so a long answer has to go as several,
// in order, rather than losing its tail. And agents write Markdown,
// which Telegram shows as asterisks and brackets unless it is turned
// into the HTML its parse_mode reads.
//
// Both are done from one reading of the text. The reply is parsed into
// runs that each have one look (bold, code, a link) before anything is
// cut, so a cut can only fall between runs or split one run into two
// with the same look. Every message closes what it opens, and a link
// cut in half is two links to the same place, never a label in one
// message and its target in the next.
//
// A table is the one thing that HTML cannot carry: it arrived as rows
// of pipes. Telegram's rich messages can show one, so a table goes as a
// rich message of its own, between the messages that carry the words
// around it, with its lines kept as ordinary messages to send instead
// when Telegram will not take it.

/** Under Telegram's 4096, which it counts after the markup is read. Every
 * size here is measured on the plain text with links written out, which
 * is never shorter than what Telegram counts, so either form fits. */
export const MESSAGE_CHARS = 4_000;

/** A run of text with one look. A link is a run with somewhere to go. */
interface Run {
  text: string;
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  url?: string;
}

type Look = Omit<Run, "text">;

type Item =
  | { kind: "line"; runs: Run[] }
  | { kind: "blank" }
  | { kind: "code"; lang: string; lines: string[] };

/** A paragraph or a code block: what is kept together when it can be.
 * `gap` says a blank line stood before it, so one is put back. */
interface Unit {
  items: Item[];
  gap: boolean;
}

export interface Chunk {
  /** For parse_mode HTML. Absent when the text was not Markdown. */
  html?: string;
  /** The same words with no markup and every link's address written out,
   * for when Telegram will not take the HTML. */
  plain: string;
}

const BLANK: Item = { kind: "blank" };

// ── reading Markdown ───────────────────────────────────────────────────

/** What starts a link's address, after its words. */
const LINK_START = /^\]\(\s*((?:https?:\/\/|mailto:|tg:\/\/))/i;
const ESCAPABLE = /[!-/:-@[-`{-~]/;
const WORD = /[\p{L}\p{N}]/u;
const SPACE = /\s/;

/** An address ends at the first closing parenthesis at depth zero.
 * Inner parentheses belong to the address; following words do not. The
 * index is built only after LINK_START finds a possible link destination. */
function parenthesisEnds(source: string): Map<number, number> {
  const ends = new Map<number, number>();
  const open: number[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] === "(") open.push(i);
    else if (source[i] === ")" && open.length) ends.set(open.pop()!, i);
  }
  return ends;
}

/** How many of `char` there are in a row from `at`. */
function runOf(source: string, at: number, char: string): number {
  let n = 0;
  while (source[at + n] === char) n++;
  return n;
}

/**
 * Where an emphasis marker opened at `at` closes, or -1 when it does not.
 *
 * The rules are the ones people expect from chat apps rather than the
 * whole CommonMark algorithm: the words inside may not start or end with
 * a space, and an underscore inside a word is part of the word, so
 * snake_case_names stay as they are.
 *
 * Where the search goes from any one place does not depend on which
 * marker started it, so `known` keeps each answer by the places the
 * search passed through, and a later search stops at the first of those
 * it reaches. Without it a line of markers that never close (`*a *a *a`)
 * was searched to its end once for every marker, and a long one held
 * the server for seconds.
 */
function closes(source: string, at: number, marker: string, known: Map<number, number>): number {
  const char = marker[0]!;
  const start = at + marker.length;
  const first = source[start];
  if (!first || SPACE.test(first)) return -1;
  if (char === "_" && at > 0 && WORD.test(source[at - 1]!)) return -1;
  const passed: number[] = [];
  let found = -1;
  let j = source.indexOf(marker, start + 1);
  while (j >= 0) {
    const answer = known.get(j);
    if (answer !== undefined) {
      found = answer;
      break;
    }
    passed.push(j);
    const run = runOf(source, j, char);
    // A single marker passes over doubled ones, which belong to bold
    // inside it. A double marker closes on the last two of a longer run,
    // so ***both*** reads as bold around italic.
    if (marker.length === 1 && run > 1) {
      j = source.indexOf(marker, j + run);
      continue;
    }
    const end = marker.length === 2 ? j + run - 2 : j;
    const next = source[end + marker.length];
    if (!SPACE.test(source[end - 1]!) && !(char === "_" && next && WORD.test(next))) {
      found = end;
      break;
    }
    j = source.indexOf(marker, end + marker.length);
  }
  for (const place of passed) known.set(place, found);
  return found;
}

/** One line's worth of inline Markdown, as runs. */
function inline(source: string, look: Look = {}): Run[] {
  const out: Run[] = [];
  let text = "";
  const settle = () => {
    if (text) out.push({ ...look, text });
    text = "";
  };
  // what closes() has learned about this line, for each marker
  const known = new Map<string, Map<number, number>>();
  // A link's words run from its "[" to the first "]" after it, so every
  // "[" before the same "]" ends the same way. Each "]" is looked at
  // once, and a line of brackets that are not links costs one pass, not
  // one for each bracket. `bracket` is the line's length when none is left.
  let bracket = -1;
  const ends = new Map<number, { url: string; after: number } | null>();
  let parentheses: Map<number, number> | undefined;
  // The next space only moves forward, even across malformed destinations.
  const spaces = /\s/g;
  let space = -1;
  let i = 0;
  while (i < source.length) {
    const char = source[i]!;
    if (char === "\\" && ESCAPABLE.test(source[i + 1] ?? "")) {
      text += source[i + 1];
      i += 2;
      continue;
    }
    if (char === "`") {
      const fence = runOf(source, i, "`");
      // Closed only by a run of the same length, so ``a ` b`` keeps its
      // single backtick inside.
      let end = -1;
      for (let j = source.indexOf("`", i + fence); j >= 0; ) {
        const run = runOf(source, j, "`");
        if (run === fence) {
          end = j;
          break;
        }
        j = source.indexOf("`", j + run);
      }
      if (end >= 0) {
        let inside = source.slice(i + fence, end);
        if (inside.length > 2 && inside.startsWith(" ") && inside.endsWith(" ")) inside = inside.slice(1, -1);
        settle();
        if (inside) out.push({ ...look, text: inside, code: true });
        i = end + fence;
        continue;
      }
      text += "`".repeat(fence);
      i += fence;
      continue;
    }
    if (char === "[" && !look.url) {
      if (bracket <= i) {
        bracket = source.indexOf("]", i + 1);
        if (bracket < 0) bracket = source.length;
      }
      if (bracket > i + 1 && bracket < source.length) {
        if (!ends.has(bracket)) {
          const start = LINK_START.exec(source.slice(bracket));
          let end: { url: string; after: number } | null = null;
          if (start) {
            const close = (parentheses ??= parenthesisEnds(source)).get(bracket + 1);
            if (close !== undefined) {
              const from = bracket + start[0].length - start[1]!.length;
              let to = close;
              while (to > from && SPACE.test(source[to - 1]!)) to--;
              if (space < from) {
                spaces.lastIndex = from;
                space = spaces.exec(source)?.index ?? source.length;
              }
              if (to - from > start[1]!.length && space >= to) end = { url: source.slice(from, to), after: close + 1 };
            }
          }
          ends.set(bracket, end);
        }
        const end = ends.get(bracket);
        if (end) {
          settle();
          out.push(...inline(source.slice(i + 1, bracket), { ...look, url: end.url }));
          i = end.after;
          continue;
        }
      }
    }
    const marker =
      source.startsWith("**", i) || source.startsWith("__", i)
        ? source.slice(i, i + 2)
        : source.startsWith("~~", i)
          ? "~~"
          : char === "*" || char === "_"
            ? char
            : "";
    if (marker) {
      if (!known.has(marker)) known.set(marker, new Map());
      const end = closes(source, i, marker, known.get(marker)!);
      if (end >= 0) {
        settle();
        const style: Look =
          marker === "~~" ? { strike: true } : marker.length === 2 ? { bold: true } : { italic: true };
        out.push(...inline(source.slice(i + marker.length, end), { ...look, ...style }));
        i = end + marker.length;
        continue;
      }
      // Not emphasis after all: the whole run is ordinary text, so the
      // second star of ** is not tried again as an opening of its own.
      const run = runOf(source, i, char);
      text += source.slice(i, i + run);
      i += run;
      continue;
    }
    text += char;
    i++;
  }
  settle();
  return out;
}

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/;
const HEADING = /^ {0,3}#{1,6}\s+(.*?)\s*#*\s*$/;
const BULLET = /^(\s*)[-*+]\s+(.*)$/;

/** A line of prose, with headings and bullets put the way a chat shows
 * them: Telegram has neither, so a heading is bold and a bullet is a dot. */
function line(source: string): Item {
  const heading = HEADING.exec(source);
  if (heading) return { kind: "line", runs: inline(heading[1]!, { bold: true }) };
  const bullet = BULLET.exec(source);
  if (bullet) return { kind: "line", runs: [{ text: `${bullet[1]}• ` }, ...inline(bullet[2]!)] };
  return { kind: "line", runs: inline(source) };
}

/** One line of Markdown as its words and where each goes, every other look
 * dropped, for a caller that shows the words as data of its own and keeps
 * only the links (server/telegram-openui.ts). Read the way a reply's line is. */
export function lineLinks(source: string): Array<{ text: string; url?: string }> {
  const read = line(source);
  return read.kind === "line" ? read.runs.map((run) => (run.url ? { text: run.text, url: run.url } : { text: run.text })) : [];
}

/** The text, read into paragraphs and code blocks. Text that is not
 * Markdown is read as lines and nothing else. */
function units(text: string, markdown: boolean): Unit[] {
  const out: Unit[] = [];
  let paragraph: Item[] = [];
  let paragraphGap = false;
  let blank = false;
  const end = () => {
    if (paragraph.length) out.push({ items: paragraph, gap: paragraphGap });
    paragraph = [];
  };
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const source = lines[i]!;
    if (!source.trim()) {
      end();
      blank = true;
      continue;
    }
    const fence = markdown ? FENCE.exec(source) : null;
    if (fence) {
      end();
      const marker = fence[1]!;
      const lang = /^[\w#+.-]{1,32}$/.test(fence[2]!) ? fence[2]! : "";
      const code: string[] = [];
      // An unclosed fence runs to the end, which is how every renderer
      // reads it, and better than showing the rest as prose.
      for (i++; i < lines.length; i++) {
        const closing = lines[i]!.trim();
        if (closing.startsWith(marker) && runOf(closing, 0, marker[0]!) === closing.length) break;
        code.push(lines[i]!);
      }
      if (code.join("").trim()) out.push({ items: [{ kind: "code", lang, lines: code }], gap: blank });
      blank = false;
      continue;
    }
    if (!paragraph.length) {
      paragraphGap = blank;
      blank = false;
    }
    paragraph.push(markdown ? line(source) : { kind: "line", runs: [{ text: source }] });
  }
  end();
  return out;
}

// ── sizes and cuts ─────────────────────────────────────────────────────

/** A link written out in plain text: its words, then where it goes. */
function plainRun(run: Run): string {
  return run.url && run.url !== run.text ? `${run.text} (${run.url})` : run.text;
}

function width(item: Item): number {
  if (item.kind === "blank") return 0;
  if (item.kind === "code") return item.lines.join("\n").length;
  return item.runs.reduce((sum, run) => sum + plainRun(run).length, 0);
}

/** A cut at `at` that does not part the two halves of an emoji or any
 * other character that takes two units to write. */
function safe(text: string, at: number): number {
  const code = text.charCodeAt(at - 1);
  return at > 1 && code >= 0xd800 && code <= 0xdbff ? at - 1 : at;
}

/** The last space at or before `upto`, or -1. */
function lastSpace(text: string, upto: number): number {
  for (let i = Math.min(upto, text.length - 1); i >= 0; i--) if (SPACE.test(text[i]!)) return i;
  return -1;
}

/** Split run `index` at `at`, dropping the space there when `drop`. */
function splitRuns(runs: Run[], index: number, at: number, drop: boolean): [Run[], Run[]] {
  const run = runs[index]!;
  const head = run.text.slice(0, at);
  const tail = run.text.slice(at + (drop ? 1 : 0));
  return [
    [...runs.slice(0, index), ...(head ? [{ ...run, text: head }] : [])],
    [...(tail ? [{ ...run, text: tail }] : []), ...runs.slice(index + 1)],
  ];
}

/**
 * A line too long for the room left, cut to fit: at the last space that
 * fits if there is one, else between runs, else through a word.
 */
function cutLine(runs: Run[], room: number): [Run[], Run[]] {
  let used = 0;
  let best: [index: number, at: number] | null = null;
  for (let index = 0; index < runs.length; index++) {
    const run = runs[index]!;
    const extra = plainRun(run).length - run.text.length;
    const fits = room - used - extra;
    if (fits >= run.text.length) {
      const space = lastSpace(run.text, run.text.length - 1);
      if (space > 0 || (space === 0 && index > 0)) best = [index, space];
      used += plainRun(run).length;
      continue;
    }
    if (fits > 0) {
      const space = lastSpace(run.text, fits);
      if (space > 0 || (space === 0 && index > 0)) best = [index, space];
    }
    if (best) return splitRuns(runs, best[0], best[1], true);
    if (index > 0) return [runs.slice(0, index), runs.slice(index)];
    return splitRuns(runs, 0, safe(run.text, Math.max(1, fits)), false);
  }
  return [runs, []];
}

/** As much of a code block as fits, as a block of its own, and the rest.
 * A line longer than a whole message goes on in the next one's block. */
function cutCode(item: Extract<Item, { kind: "code" }>, room: number): [Item, Item] {
  let size = 0;
  let n = 0;
  for (const text of item.lines) {
    const next = text.length + (n ? 1 : 0);
    if (size + next > room) break;
    size += next;
    n++;
  }
  if (n > 0) return [{ ...item, lines: item.lines.slice(0, n) }, { ...item, lines: item.lines.slice(n) }];
  const first = item.lines[0]!;
  const at = safe(first, room);
  return [
    { ...item, lines: [first.slice(0, at)] },
    { ...item, lines: [first.slice(at), ...item.lines.slice(1)] },
  ];
}

function cut(item: Item, room: number): [Item, Item] {
  if (item.kind === "code") return cutCode(item, room);
  if (item.kind === "blank") return [item, item];
  const [head, tail] = cutLine(item.runs, room);
  return [
    { kind: "line", runs: head },
    { kind: "line", runs: tail },
  ];
}

/**
 * Units into messages, in order, none over `limit`.
 *
 * A paragraph that would straddle two messages starts the next one when
 * it fits there whole, so a break falls between paragraphs where it can.
 * One too long for any message is laid in line by line, and a line too
 * long for one is cut where a space allows.
 */
function pack(all: Unit[], limit: number): Item[][] {
  const out: Item[][] = [];
  let current: Item[] = [];
  let used = 0;
  const room = () => limit - used - (current.length ? 1 : 0);
  const add = (item: Item) => {
    used += (current.length ? 1 : 0) + width(item);
    current.push(item);
  };
  const flush = () => {
    while (current.at(-1)?.kind === "blank") current.pop();
    if (current.length) out.push(current);
    current = [];
    used = 0;
  };
  // Less room than this at the end of a message is not worth starting a
  // long line in; it reads better from the top of the next.
  const worth = Math.floor(limit / 4);
  const place = (item: Item) => {
    if (width(item) <= room()) return add(item);
    if (width(item) <= limit) {
      flush();
      return add(item);
    }
    let rest = item;
    for (;;) {
      if (room() < worth) flush();
      if (width(rest) <= room()) return add(rest);
      const [head, tail] = cut(rest, room());
      add(head);
      flush();
      rest = tail;
    }
  };
  for (const unit of all) {
    const size = unit.items.reduce((sum, item, i) => sum + width(item) + (i ? 1 : 0), 0);
    const gap = current.length > 0 && unit.gap;
    if (size + (gap ? 1 : 0) <= room()) {
      if (gap) add(BLANK);
      unit.items.forEach(add);
      continue;
    }
    if (size <= limit) {
      flush();
      unit.items.forEach(add);
      continue;
    }
    if (gap && room() > 0) add(BLANK);
    unit.items.forEach(place);
  }
  flush();
  return out;
}

// ── writing it out ─────────────────────────────────────────────────────

function escape(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

/** One run as Telegram HTML. Each run opens and closes its own tags, so
 * no run can leave anything open for the next message to inherit. */
function htmlRun(run: Run): string {
  let out = escape(run.text);
  if (run.code) out = `<code>${out}</code>`;
  if (run.italic) out = `<i>${out}</i>`;
  if (run.bold) out = `<b>${out}</b>`;
  if (run.strike) out = `<s>${out}</s>`;
  if (run.url) out = `<a href="${escape(run.url).replaceAll('"', "&quot;")}">${out}</a>`;
  return out;
}

function htmlItem(item: Item): string {
  if (item.kind === "blank") return "";
  if (item.kind === "line") return item.runs.map(htmlRun).join("");
  const code = escape(item.lines.join("\n"));
  return item.lang ? `<pre><code class="language-${item.lang}">${code}</code></pre>` : `<pre>${code}</pre>`;
}

function plainItem(item: Item): string {
  if (item.kind === "blank") return "";
  if (item.kind === "line") return item.runs.map(plainRun).join("");
  return item.lines.join("\n");
}

/**
 * A link whose address takes more than half a message, written out as
 * text. Each piece of a cut link carries its address, so the words of
 * one like that were cut a few characters at a time, and one whose
 * address was longer than a message went as a message for every
 * character of its words. As text, it is cut like any other.
 */
function spellOutLongLinks(unit: Unit, limit: number): Unit {
  const items = unit.items.map((item): Item => {
    if (item.kind !== "line" || !item.runs.some((run) => run.url && run.url.length > limit / 2)) return item;
    return {
      kind: "line",
      runs: item.runs.map((run) => {
        if (!run.url || run.url.length <= limit / 2) return run;
        const { url: _url, ...look } = run;
        return { ...look, text: plainRun(run) };
      }),
    };
  });
  return { ...unit, items };
}

/**
 * A reply as the messages that carry it, in order.
 *
 * With `markdown`, each message comes as Telegram HTML and as plain text
 * to fall back on. Without, it is the text as written, only split.
 */
export function messages(text: string, markdown: boolean, limit = MESSAGE_CHARS): Chunk[] {
  return pack(units(text, markdown).map((unit) => spellOutLongLinks(unit, limit)), limit)
    .map((items) => ({
      plain: items.map(plainItem).join("\n"),
      ...(markdown ? { html: items.map(htmlItem).join("\n") } : {}),
    }))
    .filter((chunk) => chunk.plain.trim());
}

/** One step of a reply, in order. Words are `chunks`, sent as they
 * always were. A table is `richHtml` too, and its `chunks` are its own
 * lines, sent the ordinary way only when Telegram refuses the table. */
export interface Delivery {
  chunks: Chunk[];
  richHtml?: string;
}

// A rich message holds at most 32768 characters of text, and the HTML
// that writes them is never fewer bytes. It holds at most 500 blocks,
// the table and each of its rows being one, and 20 columns.
const RICH_TABLE_BYTES = 30_000;
const RICH_TABLE_ROWS = 400;
const TABLE_COLUMNS = 20;
// A list marker is a block boundary, not a short table row or heading.
const ORDERED_LIST = /^ {0,3}[0-9]{1,9}[.)](?:[ \t]+|$)/;
const QUOTE = /^ {0,3}>/;
const RULE = /^ {0,3}(?:(?:\*[ \t]*){3,}|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})$/;
const INDENTED = /^(?: {4}| *\t)/;

/** A line that begins a heading, a list item or a quotation, which no
 * table row can be. */
function startsBlock(line: string): boolean {
  return HEADING.test(line) || BULLET.test(line) || ORDERED_LIST.test(line) || QUOTE.test(line);
}

/** Split only unescaped pipes, including inside code spans as GFM does.
 * Keep empty cells: dropping one would shift every later cell left. */
function tableCells(line: string): string[] | null {
  if (INDENTED.test(line)) return null;
  const source = line.trim();
  const cells = [""];
  let pipes = 0;
  let lastPipe = -1;
  for (let i = 0; i < source.length; i++) {
    const char = source[i]!;
    if (char === "\\" && i + 1 < source.length) {
      cells[cells.length - 1] += source.slice(i, i + 2);
      i++;
    } else if (char === "|") {
      pipes++;
      lastPipe = i;
      cells.push("");
    } else cells[cells.length - 1] += char;
  }
  if (!pipes) return null;
  if (source.startsWith("|")) cells.shift();
  if (lastPipe === source.length - 1) cells.pop();
  return cells.map((cell) => cell.trim());
}

/** A cell is read as the same inline Markdown as any other line and
 * escaped the same way, so HTML an agent writes in one, an image or a
 * block of Telegram's own, shows as the text it is and nothing more. */
function tableRow(cells: string[], columns: number, aligns: string[], heading: boolean): string {
  const tag = heading ? "th" : "td";
  return "<tr>" + Array.from({ length: columns }, (_, i) => {
    const text = (cells[i] ?? "").replaceAll("\\|", "|");
    return `<${tag} align="${aligns[i]}">${inline(text).map(htmlRun).join("")}</${tag}>`;
  }).join("") + "</tr>";
}

/** A table as rich messages, cut between rows with its heading on each.
 * One Telegram could not show, too wide, with a row longer than its
 * heading or a row too big for a message, goes the way tables always
 * went, whole, rather than losing a cell. */
function tableDeliveries(lines: string[], cells: string[][], aligns: string[]): Delivery[] {
  const legacy = () => [{ chunks: messages(lines.join("\n"), true) }];
  const columns = aligns.length;
  if (columns > TABLE_COLUMNS || cells.some((row) => row.length > columns)) return legacy();
  const header = tableRow(cells[0]!, columns, aligns, true);
  const rows = cells.slice(1).map((row) => tableRow(row, columns, aligns, false));
  const baseBytes = Buffer.byteLength(`<table>${header}</table>`, "utf8");
  if (baseBytes > RICH_TABLE_BYTES || rows.some((row) => baseBytes + Buffer.byteLength(row, "utf8") > RICH_TABLE_BYTES)) return legacy();
  const out: Delivery[] = [];
  let batch: string[] = [];
  let raw = lines.slice(0, 2);
  let bytes = baseBytes;
  const flush = () => {
    out.push({ richHtml: `<table>${header}${batch.join("")}</table>`, chunks: messages(raw.join("\n"), true) });
    batch = [];
    raw = lines.slice(0, 2);
    bytes = baseBytes;
  };
  rows.forEach((row, i) => {
    const size = Buffer.byteLength(row, "utf8");
    if (batch.length && (bytes + size > RICH_TABLE_BYTES || batch.length + 1 >= RICH_TABLE_ROWS)) flush();
    batch.push(row);
    raw.push(lines[i + 2]!);
    bytes += size;
  });
  flush();
  return out;
}

/** A reply as the steps that carry it, in order. Only a table at the top
 * level becomes a rich message. One in a list, a quotation or a code
 * block, and every other line, is sent exactly as it was before. */
export function deliveries(text: string, markdown: boolean): Delivery[] {
  if (!markdown) return [{ chunks: messages(text, false) }];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const out: Delivery[] = [];
  let from = 0;
  let fence: string | undefined;
  for (let i = 0; i < lines.length - 1; i++) {
    const source = lines[i]!;
    if (fence) {
      const close = source.trim();
      if (close.startsWith(fence) && runOf(close, 0, fence[0]!) === close.length) fence = undefined;
      continue;
    }
    const opened = FENCE.exec(source);
    if (opened) { fence = opened[1]!; continue; }
    if (/^\s/.test(source) || /^\s/.test(lines[i + 1]!) || startsBlock(source)) continue;
    const pipeHeader = tableCells(source);
    const pipeDelimiter = tableCells(lines[i + 1]!);
    // At least one structural pipe distinguishes a one-column table
    // from a setext heading. Body rows may have just one short cell.
    if (!pipeHeader && !pipeDelimiter) continue;
    const header = pipeHeader ?? [source.trim()];
    const delimiter = pipeDelimiter ?? [lines[i + 1]!.trim()];
    if (!header.length || delimiter.length !== header.length || !delimiter.every((cell) => /^:?-+:?$/.test(cell))) continue;
    const aligns = delimiter.map((cell) => cell.endsWith(":") ? cell.startsWith(":") ? "center" : "right" : "left");
    let end = i + 2;
    const cells = [header];
    while (end < lines.length) {
      const row = lines[end]!;
      if (!row.trim() || INDENTED.test(row) || FENCE.test(row) || startsBlock(row) || RULE.test(row)) break;
      const next = tableCells(row) ?? [row.trim()];
      cells.push(next);
      end++;
    }
    if (i > from) out.push({ chunks: messages(lines.slice(from, i).join("\n"), true) });
    out.push(...tableDeliveries(lines.slice(i, end), cells, aligns));
    from = end;
    i = end - 1;
  }
  if (from < lines.length) out.push({ chunks: messages(lines.slice(from).join("\n"), true) });
  return out;
}
