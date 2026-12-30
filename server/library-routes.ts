// The routes for the Library and its canvases (server/library.ts and
// server/canvases.ts have the rules and what is kept).
//
// Who reaches these is decided before they are asked: the owner, from this
// computer's window or a device of their own, never a member, and an agent
// only on the routes server/agent-cli.ts lists for it. Those are reading
// and adding, never organising or deleting, and every change below the
// reading is refused again here for an agent, so a rule added carelessly
// to that list still opens nothing the person alone decides.
//
// What an agent sees of the Library is narrower than what the person sees:
// its own files, and the files of other agents the person has kept
// (starred, or put in a collection of theirs). Keeping a file is the
// person saying it is worth having around; a file another agent made and
// nobody kept is that agent's business, and a prompt that steered one
// agent should not be able to read everything every other agent made.
// Canvases are the workspace's shared boards, and every agent sees those.
import { createHash } from "node:crypto";

import * as artifacts from "./artifacts.ts";
import {
  AddRefused,
  CanvasStore,
  MAX_ADD,
  MAX_FILE_BYTES,
  canvasName,
  cleanElement,
  isCanvasId,
  isCanvasImage,
  isFileId,
  readEdit,
  readItem,
  summarize,
  type AddItem,
  type Author,
  type CanvasDoc,
  type EditItem,
  type SceneElement,
} from "./canvases.ts";
import { MAX_PICTURE, previewSvg } from "./canvas-preview.ts";
import {
  LibraryIndex,
  LibraryRefused,
  canvasKey,
  fileKey,
  hasPreview,
  parseKey,
  previewText,
  type LibraryKey,
} from "./library.ts";

export interface LibraryDeps {
  index: LibraryIndex;
  canvases: CanvasStore;
  /** The agents whose files the Library shows: the owner's, never a
   * member's own, which are theirs (server/access.ts). */
  agents: () => ReadonlyArray<{ id: string; name: string }>;
  /** The agent asking, or null when it is the person. */
  agent: { botId: string } | null;
  /** Tells the windows something changed: the Library's list, or one
   * canvas, with who changed it and what an agent added. */
  changed: (what: { kind: "library" } | CanvasChanged) => void;
  now?: () => number;
}

export type RouteAnswer = { status: number; body: unknown } | { status: number; bytes: Buffer; headers: Record<string, string> };

/** One canvas changed. An agent's change says which agent, so its face can
 * be shown at work, what it touched, and the change's own id, so it can be
 * taken back; a window's says only that the scene is another one now. */
export interface CanvasChanged {
  kind: "canvas";
  id: string;
  by: string;
  botId?: string;
  added?: string[];
  edited?: string[];
  removed?: number;
  change?: string;
}

/** A scene a window saves: its elements, as many as a canvas holds. */
export const MAX_SCENE_BYTES = 16 * 1024 * 1024;
/** What an agent reads of one file as text. */
export const MAX_READ_BYTES = 256 * 1024;
/** Files whose first lines the Library previews, newest first. */
const MAX_PREVIEWS = 200;
/** How often the index is checked against what is on disk. */
const PRUNE_EVERY_MS = 60_000;
const pruned = new WeakMap<LibraryIndex, number>();

const fail = (status: number, error: string): RouteAnswer => ({ status, body: { error } });

/** A file in the Library, as the person's window draws it. */
export interface LibraryFile {
  kind: "file";
  key: string;
  botId: string;
  agent: string;
  name: string;
  mime: string;
  size: number;
  modifiedAt: number;
  href: string;
  starred: boolean;
  collections: string[];
  origin?: { threadId: string; messageId: string; at: number };
  preview?: string;
}

export interface LibraryCanvas {
  kind: "canvas";
  key: string;
  id: string;
  name: string;
  createdAt: number;
  modifiedAt: number;
  elements: number;
  /** The agents who drew on it, the one with the most first. */
  authors: Author[];
  /** The last thing an agent changed on it, while it can be taken back. */
  undo?: { id: string; by: string; botId: string; at: number };
  starred: boolean;
  collections: string[];
}

/** Whatever a key is about, as it is now: a file still in a shown agent's
 * folder, or a canvas still kept. */
function present(deps: LibraryDeps, key: LibraryKey): boolean {
  if (key.kind === "canvas") return deps.canvases.exists(key.id);
  return deps.agents().some((a) => a.id === key.botId) && artifacts.artifactPath(key.botId, key.name) !== null;
}

function pruneNow(deps: LibraryDeps, now: number) {
  if (now - (pruned.get(deps.index) ?? 0) < PRUNE_EVERY_MS) return;
  pruned.set(deps.index, now);
  deps.index.prune((key) => present(deps, key));
}

/** Every file the Library shows, newest first: each shown agent's folder,
 * as server/artifacts.ts lists it. */
export function libraryFiles(deps: LibraryDeps): LibraryFile[] {
  const files: LibraryFile[] = [];
  for (const agent of deps.agents()) {
    for (const info of artifacts.listArtifactsDated(agent.id)) {
      const key = fileKey(agent.id, info.name);
      const origin = deps.index.origin(key);
      files.push({
        kind: "file",
        key,
        botId: agent.id,
        agent: agent.name,
        name: info.name,
        mime: info.mime,
        size: info.size,
        modifiedAt: Math.round(info.at),
        href: artifacts.artifactHref(agent.id, info.name),
        starred: deps.index.starred(key),
        collections: deps.index.collectionsOf(key),
        ...(origin ? { origin } : {}),
      });
    }
  }
  files.sort((a, b) => b.modifiedAt - a.modifiedAt);
  let previews = 0;
  for (const file of files) {
    if (previews >= MAX_PREVIEWS) break;
    if (!hasPreview(file.mime)) continue;
    previews++;
    const head = artifacts.artifactHead(file.botId, file.name, 1024);
    const text = head ? previewText(head) : "";
    if (text) file.preview = text;
  }
  return files;
}

export function libraryCanvases(deps: LibraryDeps): LibraryCanvas[] {
  return deps.canvases.list().map((c) => {
    const key = canvasKey(c.id);
    return {
      kind: "canvas",
      key,
      id: c.id,
      name: c.name,
      createdAt: c.createdAt,
      modifiedAt: c.updatedAt,
      elements: c.elements,
      authors: c.authors,
      ...(c.undo ? { undo: c.undo } : {}),
      starred: deps.index.starred(key),
      collections: deps.index.collectionsOf(key),
    };
  });
}

/** The Library as an agent reads it: short, with collections by name. */
function agentView(deps: LibraryDeps, botId: string) {
  const names = new Map(deps.index.listCollections().map((c) => [c.id, c.name] as const));
  const files = libraryFiles(deps)
    .filter((f) => f.botId === botId || deps.index.kept(f.key))
    .map((f) => ({
      agentId: f.botId,
      agent: f.agent,
      name: f.name,
      type: f.mime,
      size: f.size,
      modified: new Date(f.modifiedAt).toISOString(),
      ...(f.botId === botId ? { yours: true } : {}),
      ...(f.starred ? { starred: true } : {}),
      ...(f.collections.length ? { collections: f.collections.map((id) => names.get(id) ?? id) } : {}),
    }));
  const canvases = libraryCanvases(deps).map((c) => ({
    id: c.id,
    name: c.name,
    things: c.elements,
    modified: new Date(c.modifiedAt).toISOString(),
    ...(c.collections.length ? { collections: c.collections.map((id) => names.get(id) ?? id) } : {}),
  }));
  return {
    note:
      "Your own files, the files of other agents the person kept (starred or put in a collection), and the canvases. " +
      "Read one with `bloks library read <name> [--agent <agentId>]`; read or draw on a canvas with `bloks canvas`.",
    collections: deps.index.listCollections().map((c) => c.name),
    files,
    canvases,
  };
}

/** Pictures of canvases already drawn, by canvas and shade, each good for
 * as long as the canvas is unchanged. A few, since a page shows a few. */
const drawnPreviews = new Map<string, { at: number; svg: string | null }>();
const MAX_DRAWN_PREVIEWS = 60;

function previewOf(deps: LibraryDeps, doc: CanvasDoc, dark: boolean): string | null {
  const key = `${deps.canvases.root} ${doc.id} ${dark ? "dark" : "light"}`;
  const had = drawnPreviews.get(key);
  if (had && had.at === doc.updatedAt) return had.svg;
  const svg = previewSvg(doc, {
    dark,
    picture: (fileId) => {
      if ((doc.files[fileId]?.size ?? Infinity) > MAX_PICTURE) return null;
      const file = deps.canvases.readFile(doc.id, fileId);
      return file && file.bytes.length <= MAX_PICTURE ? `data:${file.mimeType};base64,${file.bytes.toString("base64")}` : null;
    },
  });
  drawnPreviews.delete(key);
  drawnPreviews.set(key, { at: doc.updatedAt, svg });
  while (drawnPreviews.size > MAX_DRAWN_PREVIEWS) drawnPreviews.delete(drawnPreviews.keys().next().value!);
  return svg;
}

/** A canvas as a window or an agent reads it. */
function canvasView(deps: LibraryDeps, doc: CanvasDoc) {
  return {
    canvas: deps.canvases.meta(doc),
    summary: summarize(doc),
    elements: doc.elements,
    appState: doc.appState,
    files: doc.files,
  };
}

/** How big a picture is, read from its first bytes: PNG, GIF, JPEG and
 * WebP say so in their headers; an SVG in its width and height or its
 * viewBox. Null when it does not say. */
export function imageSize(bytes: Buffer, mime: string): { width: number; height: number } | null {
  try {
    if (mime === "image/png" && bytes.length >= 24 && bytes.readUInt32BE(12) === 0x49484452) {
      return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
    }
    if (mime === "image/gif" && bytes.length >= 10) return { width: bytes.readUInt16LE(6), height: bytes.readUInt16LE(8) };
    if (mime === "image/jpeg") {
      let at = 2;
      while (at + 9 < bytes.length) {
        if (bytes[at] !== 0xff) return null;
        const marker = bytes[at + 1];
        const length = bytes.readUInt16BE(at + 2);
        // a start of frame, of any of the kinds that carry the size
        if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
          return { height: bytes.readUInt16BE(at + 5), width: bytes.readUInt16BE(at + 7) };
        }
        at += 2 + length;
      }
      return null;
    }
    if (mime === "image/webp" && bytes.length >= 30 && bytes.toString("ascii", 0, 4) === "RIFF") {
      const chunk = bytes.toString("ascii", 12, 16);
      if (chunk === "VP8X") return { width: 1 + bytes.readUIntLE(24, 3), height: 1 + bytes.readUIntLE(27, 3) };
      if (chunk === "VP8 ") return { width: bytes.readUInt16LE(26) & 0x3fff, height: bytes.readUInt16LE(28) & 0x3fff };
      if (chunk === "VP8L") {
        const b = bytes.readUInt32LE(21);
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
      }
    }
    if (mime === "image/svg+xml") {
      const head = bytes.toString("utf8", 0, Math.min(bytes.length, 4096));
      const tag = /<svg\b[^>]*>/i.exec(head)?.[0] ?? "";
      const w = Number(/\bwidth="([\d.]+)(px)?"/i.exec(tag)?.[1]);
      const h = Number(/\bheight="([\d.]+)(px)?"/i.exec(tag)?.[1]);
      if (w > 0 && h > 0) return { width: w, height: h };
      const box = /\bviewBox="[\d.-]+[ ,]+[\d.-]+[ ,]+([\d.]+)[ ,]+([\d.]+)"/i.exec(tag);
      if (box) return { width: Number(box[1]), height: Number(box[2]) };
    }
  } catch {}
  return null;
}

function humanSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

/**
 * A file from an agent's folder as something to put on a canvas: the
 * picture itself when it is one the canvas can show and not too big, and
 * otherwise a card with its name that opens it. The bytes come from the
 * file as it was judged (server/artifacts.ts), and are kept beside the
 * canvas, so the picture stays if the file later goes.
 */
function fileItem(deps: LibraryDeps, canvasId: string, botId: string, wanted: { name: string; x?: number; y?: number; ref?: string }): AddItem | { error: string } {
  const opened = artifacts.openArtifact(botId, wanted.name);
  if (!opened) return { error: `${wanted.name} is not in ${deps.agent ? "your files" : "that agent's files"}. \`bloks library\` lists them by name` };
  const place = { ...(wanted.x !== undefined ? { x: wanted.x } : {}), ...(wanted.y !== undefined ? { y: wanted.y } : {}), ...(wanted.ref ? { ref: wanted.ref } : {}) };
  const artifact = { botId, name: opened.name };
  if (isCanvasImage(opened.mime) && opened.size <= MAX_FILE_BYTES) {
    const bytes = opened.read(MAX_FILE_BYTES);
    const size = bytes ? imageSize(bytes, opened.mime) : null;
    if (bytes) {
      const fileId = createHash("sha1").update(bytes).digest("hex");
      if (!deps.canvases.putFile(canvasId, fileId, opened.mime, bytes)) return { error: "that picture could not be put on the canvas" };
      return { kind: "image", fileId, mime: opened.mime, width: size?.width ?? 400, height: size?.height ?? 300, artifact, ...place };
    }
  } else {
    opened.close();
  }
  const ext = opened.name.split(".").pop()?.toUpperCase() ?? "";
  return {
    kind: "file",
    title: opened.name.split("/").pop() ?? opened.name,
    detail: [ext && ext.length <= 5 ? ext : "", humanSize(opened.size)].filter(Boolean).join(" · "),
    link: artifacts.artifactHref(botId, opened.name),
    artifact,
    ...place,
  };
}

/**
 * Answers a request for the Library or a canvas, or null when the path is
 * neither. `readBody` reads JSON up to a size; `readBytes` reads a body
 * as it came.
 */
export async function libraryRoute(
  method: string,
  path: string,
  url: URL,
  readBody: (maxBytes?: number) => Promise<Record<string, unknown>>,
  readBytes: (maxBytes: number) => Promise<Buffer>,
  deps: LibraryDeps,
): Promise<RouteAnswer | null> {
  const library = path === "/api/library" || path.startsWith("/api/library/");
  const canvas = path === "/api/canvases" || path.startsWith("/api/canvases/");
  if (!library && !canvas) return null;
  const now = (deps.now ?? Date.now)();
  const asAgent = deps.agent;
  // the person's alone, whatever the rule list says
  const personOnly = () => (asAgent ? fail(403, "only the person organises the Library and changes canvases by hand; an agent reads the Library and adds to a canvas with `bloks canvas add`") : null);
  const agentName = (botId: string) => deps.agents().find((a) => a.id === botId)?.name ?? botId;
  try {
    if (library) {
      if (path === "/api/library" && method === "GET") {
        pruneNow(deps, now);
        if (asAgent) return { status: 200, body: agentView(deps, asAgent.botId) };
        return {
          status: 200,
          body: {
            agents: deps.agents().map((a) => ({ id: a.id, name: a.name })),
            collections: deps.index.listCollections(),
            files: libraryFiles(deps),
            canvases: libraryCanvases(deps),
          },
        };
      }

      // one file's words, for an agent reading what the person kept
      if (path === "/api/library/read" && method === "GET") {
        const botId = url.searchParams.get("agent") || asAgent?.botId || "";
        const name = url.searchParams.get("name") ?? "";
        const agent = deps.agents().find((a) => a.id === botId);
        const info = agent ? artifacts.artifactInfo(agent.id, name) : null;
        if (!agent || !info) return fail(404, `there is no file called "${name.slice(0, 200)}" in ${asAgent && botId === asAgent.botId ? "your files" : "that agent's files"}. \`bloks library\` lists what you can read`);
        if (asAgent && agent.id !== asAgent.botId && !deps.index.kept(fileKey(agent.id, info.name))) {
          return fail(403, `${info.name} is ${agent.name}'s, and the person has not kept it in the Library. You can read your own files and the ones they starred or put in a collection; ask them, or ask ${agent.name}`);
        }
        const textual = /^text\/|^application\/json$/.test(info.mime) || /\.(md|txt|csv|tsv|json|html?|log|ya?ml|xml|svg)$/i.test(info.name);
        const answer: Record<string, unknown> = { agentId: agent.id, agent: agent.name, name: info.name, type: info.mime, size: info.size, path: artifacts.artifactPath(agent.id, info.name) };
        if (textual) {
          const head = artifacts.artifactHead(agent.id, info.name, MAX_READ_BYTES);
          answer.text = head ? head.toString("utf8").replace(/�+$/, "") : "";
          if (info.size > MAX_READ_BYTES) answer.truncated = true;
        } else {
          answer.note = "not a text file, so its words are not shown here; open it from the path with a tool that reads this kind of file";
        }
        return { status: 200, body: answer };
      }

      // a file out of its agent's folder, for good
      if (path === "/api/library/file" && method === "DELETE") {
        const refused = personOnly();
        if (refused) return refused;
        const botId = url.searchParams.get("agent") ?? "";
        const name = url.searchParams.get("name") ?? "";
        if (!deps.agents().some((a) => a.id === botId)) return fail(404, "no such agent");
        const info = artifacts.artifactInfo(botId, name);
        if (!info && !artifacts.safeName(name)) return fail(400, "that is not a file name");
        if (!artifacts.removeArtifact(botId, info?.name ?? name)) return fail(404, "no such file");
        deps.index.forget(fileKey(botId, info?.name ?? name));
        deps.changed({ kind: "library" });
        return { status: 200, body: { ok: true } };
      }

      if (path === "/api/library/star" && method === "PUT") {
        const refused = personOnly();
        if (refused) return refused;
        const body = await readBody();
        const key = parseKey(body.key);
        if (!key || !present(deps, key)) return fail(404, "that is not in the Library");
        deps.index.star(body.key as string, body.starred === true);
        deps.changed({ kind: "library" });
        return { status: 200, body: { ok: true, starred: deps.index.starred(body.key as string) } };
      }

      if (path === "/api/library/collections" && method === "POST") {
        const refused = personOnly();
        if (refused) return refused;
        const body = await readBody();
        const made = deps.index.addCollection(body.name);
        deps.changed({ kind: "library" });
        return { status: 201, body: { collection: made } };
      }

      const one = path.match(/^\/api\/library\/collections\/([\w-]+)(\/items)?$/);
      if (one) {
        const refused = personOnly();
        if (refused) return refused;
        const id = one[1];
        if (!one[2] && method === "PATCH") {
          const body = await readBody();
          const renamed = deps.index.renameCollection(id, body.name);
          deps.changed({ kind: "library" });
          return { status: 200, body: { collection: renamed } };
        }
        if (!one[2] && method === "DELETE") {
          if (!deps.index.removeCollection(id)) return fail(404, "no such collection");
          deps.changed({ kind: "library" });
          return { status: 200, body: { ok: true } };
        }
        if (one[2] && (method === "POST" || method === "DELETE")) {
          const raw = method === "POST" ? (await readBody()).key : url.searchParams.get("key");
          const key = parseKey(raw);
          if (!key || (method === "POST" && !present(deps, key))) return fail(404, "that is not in the Library");
          deps.index.include(id, raw as string, method === "POST");
          deps.changed({ kind: "library" });
          return { status: 200, body: { ok: true, collections: deps.index.collectionsOf(raw as string) } };
        }
      }
      return fail(404, "no such Library route");
    }

    // ── canvases ──
    if (path === "/api/canvases" && method === "GET") {
      return { status: 200, body: { canvases: deps.canvases.list() } };
    }
    if (path === "/api/canvases" && method === "POST") {
      const body = await readBody();
      const name = canvasName(body.name);
      if (!name && asAgent) return fail(400, "a new canvas needs a name, like `bloks canvas new \"Launch plan\"`");
      const from = body.from;
      if (from !== undefined && (!isCanvasId(from) || !deps.canvases.exists(from))) return fail(404, "no such canvas to copy. `bloks canvas list` lists them");
      const doc = isCanvasId(from) ? deps.canvases.duplicate(from, name ?? deps.canvases.get(from)!.name)! : deps.canvases.create(name ?? "Canvas");
      deps.changed({ kind: "library" });
      return { status: 201, body: { canvas: deps.canvases.meta(doc) } };
    }

    const m = path.match(/^\/api\/canvases\/([\w-]+)(?:\/(elements|preview|undo|files\/([\w-]+)))?$/);
    if (!m) return fail(404, "no such canvas route");
    const id = m[1];
    if (!isCanvasId(id)) return fail(404, "no such canvas");
    const doc = deps.canvases.get(id);
    if (!doc) return fail(404, "no such canvas. `bloks canvas list` lists them");

    if (!m[2]) {
      if (method === "GET") return { status: 200, body: canvasView(deps, doc) };
      if (method === "PUT") {
        const refused = personOnly();
        if (refused) return refused;
        const body = await readBody(MAX_SCENE_BYTES);
        if (!Array.isArray(body.elements)) return fail(400, "a save carries the canvas's elements");
        const elements = body.elements.map(cleanElement).filter((e): e is SceneElement => e !== null);
        const appState = body.appState && typeof body.appState === "object" ? (body.appState as { viewBackgroundColor?: string }) : undefined;
        const saved = deps.canvases.save(id, elements, appState);
        if (!saved) return fail(404, "no such canvas");
        if (saved.changed) deps.changed({ kind: "canvas", id, by: "you" });
        return { status: 200, body: { canvas: deps.canvases.meta(saved.doc), changed: saved.changed } };
      }
      if (method === "PATCH") {
        const refused = personOnly();
        if (refused) return refused;
        const name = canvasName((await readBody()).name);
        if (!name) return fail(400, "a canvas needs a name");
        const renamed = deps.canvases.rename(id, name);
        if (!renamed) return fail(404, "no such canvas");
        deps.changed({ kind: "library" });
        return { status: 200, body: { canvas: deps.canvases.meta(renamed) } };
      }
      if (method === "DELETE") {
        const refused = personOnly();
        if (refused) return refused;
        deps.canvases.remove(id);
        deps.index.forget(canvasKey(id));
        deps.changed({ kind: "library" });
        return { status: 200, body: { ok: true } };
      }
      return fail(405, "GET, PUT, PATCH or DELETE a canvas");
    }

    // the canvas as a picture, for a card: an address that names when the
    // canvas last changed is good for as long as anybody keeps it
    if (m[2] === "preview") {
      if (method !== "GET") return fail(405, "GET a canvas's picture");
      const svg = previewOf(deps, doc, url.searchParams.get("theme") === "dark");
      if (!svg) return fail(404, "there is nothing on this canvas yet");
      return {
        status: 200,
        bytes: Buffer.from(svg),
        headers: {
          "content-type": "image/svg+xml; charset=utf-8",
          "cache-control": url.searchParams.get("v") === String(doc.updatedAt) ? "private, max-age=31536000, immutable" : "private, no-cache",
          "content-security-policy": "default-src 'none'; img-src data:; sandbox",
          "x-content-type-options": "nosniff",
        },
      };
    }

    // the last thing an agent changed, or the one named, taken back
    if (m[2] === "undo") {
      const refused = personOnly();
      if (refused) return refused;
      if (method !== "POST") return fail(405, "POST to take back what an agent changed");
      const body = await readBody();
      const undone = deps.canvases.takeBack(id, typeof body.change === "string" ? body.change : undefined);
      if (!undone) return fail(404, "there is nothing of an agent's to take back");
      deps.changed({ kind: "canvas", id, by: "you" });
      return { status: 200, body: { ok: true, by: undone.change.by, canvas: deps.canvases.meta(undone.doc) } };
    }

    /** Which agent is drawing, for what it draws to carry its name. */
    const author = asAgent ? { id: asAgent.botId, name: agentName(asAgent.botId) } : undefined;
    const drawn = (now: CanvasDoc, what: Pick<CanvasChanged, "added" | "edited" | "removed">) => {
      const change = author ? deps.canvases.meta(now).undo?.id : undefined;
      deps.changed({ kind: "canvas", id, by: author?.name ?? "you", ...(author ? { botId: author.id } : {}), ...what, ...(change ? { change } : {}) });
    };

    // what is there, changed: words, colour, place and size
    if (m[2] === "elements" && method === "PATCH") {
      const body = await readBody();
      const raw = Array.isArray(body.items) ? body.items : body.item !== undefined ? [body.item] : [];
      if (!raw.length) return fail(400, "nothing to change: send items, like [{\"id\":\"...\",\"text\":\"...\"}]");
      if (raw.length > MAX_ADD) return fail(400, `change up to ${MAX_ADD} things at once`);
      const edits: EditItem[] = [];
      for (const [n, entry] of raw.entries()) {
        const read = readEdit(entry);
        if ("error" in read) return fail(400, raw.length > 1 ? `item ${n + 1}: ${read.error}` : read.error);
        edits.push(read);
      }
      const edited = deps.canvases.edit(id, edits, author);
      if (!edited) return fail(404, "no such canvas");
      drawn(edited, { edited: edits.map((e) => e.id) });
      return { status: 200, body: { ok: true, changed: edits.map((e) => e.id), canvas: deps.canvases.meta(edited) } };
    }

    // things an agent drew, taken off again
    if (m[2] === "elements" && method === "DELETE") {
      const ids = (url.searchParams.get("ids") ?? "").split(",").map((x) => x.trim()).filter(Boolean);
      if (!ids.length) return fail(400, "name what to remove by id: ?ids=<id>,<id>");
      if (ids.length > MAX_ADD) return fail(400, `remove up to ${MAX_ADD} things at once`);
      const erased = deps.canvases.erase(id, ids, author);
      if (!erased) return fail(404, "no such canvas");
      drawn(erased, { removed: ids.length });
      return { status: 200, body: { ok: true, removed: ids, canvas: deps.canvases.meta(erased) } };
    }

    if (m[2] === "elements" && method === "POST") {
      const body = await readBody();
      const raw = Array.isArray(body.items) ? body.items : body.item !== undefined ? [body.item] : [];
      if (!raw.length) return fail(400, "nothing to add: send items, like [{\"kind\":\"note\",\"text\":\"...\"}]");
      if (raw.length > MAX_ADD) return fail(400, `add up to ${MAX_ADD} things at once`);
      const items: AddItem[] = [];
      for (const [n, entry] of raw.entries()) {
        const read = readItem(entry);
        if ("error" in read) return fail(400, raw.length > 1 ? `item ${n + 1}: ${read.error}` : read.error);
        if ("item" in read) {
          items.push(read.item);
          continue;
        }
        // a file is the agent's own, or for the person any shown agent's
        const owner = asAgent ? asAgent.botId : typeof (entry as { agent?: unknown }).agent === "string" ? ((entry as { agent: string }).agent) : "";
        if (!deps.agents().some((a) => a.id === owner)) return fail(404, "name the agent whose file it is");
        const made = fileItem(deps, id, owner, read.file);
        if ("error" in made) return fail(404, made.error);
        items.push(made);
      }
      const added = deps.canvases.add(id, items, author);
      if (!added) return fail(404, "no such canvas");
      drawn(added.doc, { added: added.ids.map((i) => i.id) });
      return {
        status: 201,
        body: {
          ok: true,
          added: added.ids,
          canvas: deps.canvases.meta(added.doc),
          note: "Added. Anyone with this canvas open sees it now. Join things with an arrow by their ids; `bloks canvas read` shows the whole canvas.",
        },
      };
    }

    if (m[2]?.startsWith("files/")) {
      const fileId = m[3] ?? "";
      if (!isFileId(fileId)) return fail(404, "no such picture");
      if (method === "GET") {
        const file = deps.canvases.readFile(id, fileId);
        if (!file) return fail(404, "no such picture");
        return {
          status: 200,
          bytes: file.bytes,
          headers: {
            "content-type": file.mimeType,
            "cache-control": "private, max-age=31536000, immutable",
            // an SVG is a document that can run script: never on this origin
            "content-security-policy": "sandbox",
          },
        };
      }
      if (method === "PUT") {
        const refused = personOnly();
        if (refused) return refused;
        const mime = url.searchParams.get("type") ?? "";
        if (!isCanvasImage(mime)) return fail(415, "a canvas takes PNG, JPEG, GIF, WebP and SVG pictures");
        const bytes = await readBytes(MAX_FILE_BYTES);
        const kept = deps.canvases.putFile(id, fileId, mime, bytes);
        if (!kept) return fail(400, "that picture could not be kept");
        return { status: 200, body: { ok: true } };
      }
    }
    return fail(405, "that is not something a canvas does");
  } catch (error) {
    if (error instanceof LibraryRefused) return fail(error.status, error.message);
    if (error instanceof AddRefused) return fail(400, error.message);
    const status = (error as { status?: number }).status;
    if (status === 413) return fail(413, "that is more than a canvas takes at once");
    throw error;
  }
}
