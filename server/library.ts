// The Library: every agent's files in one place, and the person's own
// order over them.
//
// The files themselves stay where their agents saved them, each agent's
// folder of deliverables (server/artifacts.ts), and nothing here moves,
// copies or renames one. What the Library adds is kept in one small file
// of its own: which files the person starred, the collections they made
// ("Launch", "Contracts") and what is in each, and, for a file an agent
// put in a conversation as a card, which conversation that was, so the
// Library can take the person back to where it was made.
//
// Everything in it is keyed by what it is about, never by a copy: a file
// by its agent's id and its name in that agent's folder, a canvas by its
// id (server/canvases.ts). A key whose file has gone (deleted, or its
// agent removed) is dropped the next time the Library is read, so the
// index never grows a list of things that are not there.
//
// On disk, in the workspace's data folder:
//   library.json   collections, stars and where files came from, 0600
import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

import { isRecord, readSaved, writeFileAtomic } from "./atomic-write.ts";
import { safeName } from "./artifacts.ts";
import { isCanvasId } from "./canvases.ts";

export interface Collection {
  id: string;
  name: string;
  createdAt: number;
}

/** Where a file was put in a conversation as a card. */
export interface Origin {
  threadId: string;
  messageId: string;
  at: number;
}

interface Entry {
  /** When the person starred it. */
  starred?: number;
  /** The collections it is in, by id. */
  in?: string[];
  origin?: Origin;
}

export type LibraryKey = { kind: "file"; botId: string; name: string } | { kind: "canvas"; id: string };

export const MAX_COLLECTIONS = 200;
export const MAX_COLLECTION_NAME = 60;
/** Entries kept at most. Past it the oldest that only say where a file
 * came from go first; a star or a collection is the person's and stays. */
export const MAX_ENTRIES = 20_000;

const BOT_ID = /^[\w-]+$/;
const COLLECTION_ID = /^col-[a-z0-9]{6,32}$/;

export const fileKey = (botId: string, name: string) => `file:${botId}/${name}`;
export const canvasKey = (id: string) => `canvas:${id}`;

/** A key read back into what it is about, or null for anything that is
 * not a well formed key: an agent id, then a name that is a safe name in
 * that agent's folder, or a canvas id. */
export function parseKey(raw: unknown): LibraryKey | null {
  if (typeof raw !== "string" || raw.length > 1200) return null;
  if (raw.startsWith("canvas:")) {
    const id = raw.slice("canvas:".length);
    return isCanvasId(id) ? { kind: "canvas", id } : null;
  }
  if (!raw.startsWith("file:")) return null;
  const rest = raw.slice("file:".length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return null;
  const botId = rest.slice(0, slash);
  const name = safeName(rest.slice(slash + 1));
  if (!BOT_ID.test(botId) || !name || name !== rest.slice(slash + 1)) return null;
  return { kind: "file", botId, name };
}

/** A collection's name as kept: one line, trimmed, not too long. */
export function collectionName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  // eslint-disable-next-line no-control-regex
  const name = raw.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return name ? name.slice(0, MAX_COLLECTION_NAME) : null;
}

export class LibraryRefused extends Error {
  readonly status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export class LibraryIndex {
  readonly file: string;
  private readonly now: () => number;
  private collections: Collection[] = [];
  private entries = new Map<string, Entry>();

  constructor(file: string, now: () => number = Date.now) {
    this.file = file;
    this.now = now;
    const saved = readSaved<Record<string, unknown>>(file, {}, isRecord);
    const seen = new Set<string>();
    for (const raw of Array.isArray(saved.collections) ? saved.collections : []) {
      if (!isRecord(raw) || typeof raw.id !== "string" || !COLLECTION_ID.test(raw.id) || seen.has(raw.id)) continue;
      const name = collectionName(raw.name);
      if (!name) continue;
      seen.add(raw.id);
      this.collections.push({ id: raw.id, name, createdAt: typeof raw.createdAt === "number" ? raw.createdAt : 0 });
    }
    if (isRecord(saved.entries)) {
      for (const [key, raw] of Object.entries(saved.entries)) {
        if (!parseKey(key) || !isRecord(raw)) continue;
        const entry: Entry = {};
        if (typeof raw.starred === "number") entry.starred = raw.starred;
        if (Array.isArray(raw.in)) {
          const ids = raw.in.filter((id): id is string => typeof id === "string" && seen.has(id));
          if (ids.length) entry.in = [...new Set(ids)];
        }
        if (isRecord(raw.origin) && typeof raw.origin.threadId === "string" && typeof raw.origin.messageId === "string") {
          entry.origin = { threadId: raw.origin.threadId, messageId: raw.origin.messageId, at: Number(raw.origin.at) || 0 };
        }
        if (entry.starred !== undefined || entry.in || entry.origin) this.entries.set(key, entry);
      }
    }
  }

  private save() {
    const entries: Record<string, Entry> = {};
    for (const [key, entry] of this.entries) entries[key] = entry;
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    writeFileAtomic(this.file, JSON.stringify({ version: 1, collections: this.collections, entries }), 0o600);
  }

  /** Changes one entry, drops it if nothing is left in it, and saves. */
  private change(key: string, edit: (entry: Entry) => Entry) {
    const next = edit({ ...(this.entries.get(key) ?? {}) });
    if (next.starred === undefined && !next.in?.length && !next.origin) this.entries.delete(key);
    else this.entries.set(key, { ...next, ...(next.in?.length ? { in: next.in } : { in: undefined }) });
    this.trim();
    this.save();
  }

  private trim() {
    if (this.entries.size <= MAX_ENTRIES) return;
    const onlyOrigin = [...this.entries]
      .filter(([, e]) => e.starred === undefined && !e.in?.length)
      .sort((a, b) => (a[1].origin?.at ?? 0) - (b[1].origin?.at ?? 0));
    for (const [key] of onlyOrigin.slice(0, this.entries.size - MAX_ENTRIES)) this.entries.delete(key);
  }

  listCollections(): Collection[] {
    return [...this.collections];
  }

  collection(id: string): Collection | null {
    return this.collections.find((c) => c.id === id) ?? null;
  }

  starred(key: string): boolean {
    return this.entries.get(key)?.starred !== undefined;
  }

  collectionsOf(key: string): string[] {
    return [...(this.entries.get(key)?.in ?? [])];
  }

  origin(key: string): Origin | null {
    return this.entries.get(key)?.origin ?? null;
  }

  /** Whether the person keeps it: starred, or in a collection of theirs. */
  kept(key: string): boolean {
    const entry = this.entries.get(key);
    return Boolean(entry && (entry.starred !== undefined || entry.in?.length));
  }

  star(key: string, on: boolean) {
    if (!parseKey(key)) throw new LibraryRefused("that is not something in the Library");
    if (this.starred(key) === on) return;
    this.change(key, (e) => ({ ...e, starred: on ? this.now() : undefined }));
  }

  addCollection(raw: unknown): Collection {
    const name = collectionName(raw);
    if (!name) throw new LibraryRefused("a collection needs a name");
    if (this.collections.length >= MAX_COLLECTIONS) throw new LibraryRefused(`the Library holds up to ${MAX_COLLECTIONS} collections`);
    if (this.collections.some((c) => c.name.toLowerCase() === name.toLowerCase())) throw new LibraryRefused(`there is already a collection called ${name}`, 409);
    const made: Collection = { id: `col-${randomBytes(6).toString("hex")}`, name, createdAt: this.now() };
    this.collections = [...this.collections, made];
    this.save();
    return made;
  }

  renameCollection(id: string, raw: unknown): Collection {
    const found = this.collection(id);
    if (!found) throw new LibraryRefused("no such collection", 404);
    const name = collectionName(raw);
    if (!name) throw new LibraryRefused("a collection needs a name");
    if (this.collections.some((c) => c.id !== id && c.name.toLowerCase() === name.toLowerCase())) throw new LibraryRefused(`there is already a collection called ${name}`, 409);
    const renamed = { ...found, name };
    this.collections = this.collections.map((c) => (c.id === id ? renamed : c));
    this.save();
    return renamed;
  }

  /** The collection goes; what was in it stays where it always was. */
  removeCollection(id: string): boolean {
    if (!this.collection(id)) return false;
    this.collections = this.collections.filter((c) => c.id !== id);
    for (const [key, entry] of [...this.entries]) {
      if (!entry.in?.includes(id)) continue;
      const rest = entry.in.filter((c) => c !== id);
      const next = { ...entry, in: rest.length ? rest : undefined };
      if (next.starred === undefined && !next.in && !next.origin) this.entries.delete(key);
      else this.entries.set(key, next);
    }
    this.save();
    return true;
  }

  include(id: string, key: string, on: boolean) {
    if (!this.collection(id)) throw new LibraryRefused("no such collection", 404);
    if (!parseKey(key)) throw new LibraryRefused("that is not something in the Library");
    const now = this.collectionsOf(key);
    if (now.includes(id) === on) return;
    this.change(key, (e) => ({ ...e, in: on ? [...now, id] : now.filter((c) => c !== id) }));
  }

  /** A file put in a conversation as a card: the newest card says where
   * it came from. */
  noteOrigin(botId: string, name: string, origin: Origin) {
    const key = fileKey(botId, name);
    if (!parseKey(key)) return;
    this.change(key, (e) => ({ ...e, origin }));
  }

  /** Everything about one key, for a file deleted from the Library. */
  forget(key: string) {
    if (!this.entries.delete(key)) return;
    this.save();
  }

  /** Drops every entry whose subject is gone. Says how many went. */
  prune(present: (key: LibraryKey) => boolean): number {
    let gone = 0;
    for (const key of [...this.entries.keys()]) {
      const parsed = parseKey(key);
      if (parsed && present(parsed)) continue;
      this.entries.delete(key);
      gone++;
    }
    if (gone) this.save();
    return gone;
  }

  /** Every key the index knows, for a caller checking which still exist. */
  keys(): string[] {
    return [...this.entries.keys()];
  }
}

// ── what a file looks like in the Library ──────────────────────────────

/** Files whose first lines are worth showing as their preview. */
const TEXTUAL = /^(text\/(plain|markdown|csv|tab-separated-values)|application\/json)$/;

export const hasPreview = (mime: string) => TEXTUAL.test(mime);

/** The first few lines of a text, as a preview draws them: whole
 * characters only, blank lines and spaces folded, short. */
export function previewText(head: Buffer, max = 240): string {
  let text = head.toString("utf8");
  // a character cut in half by the read is dropped, not shown as garbage
  text = text.replace(/�+$/, "");
  return text.replace(/\r/g, "").replace(/\n{2,}/g, "\n").replace(/[ \t]+/g, " ").trim().slice(0, max);
}
