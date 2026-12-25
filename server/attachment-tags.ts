// The tags that carry an attachment in a message's words.
//
// A picture or a file rides in the text as a tag naming where it is on
// this computer (composeOutgoing in src/lib/attachments.ts, and
// Telegram's), so every engine receives one shape. From the owner that is
// safe: any path on this computer is theirs to name. From a member it is
// not. A tag is read as more than words (its picture is opened and sent
// to the engine, its file is copied to wherever the turn runs), so a
// member who could write one could name a file of the owner's. Three
// things here keep that shut:
//
//   asWords      what a member typed, with anything shaped like one of
//                these tags made plain words, before the server adds the
//                tags for what that member really uploaded.
//   namesOnly    what a member is shown: the same tags with the folder
//                taken off, so the owner's paths never leave this
//                computer. Kept as tags, since every client already draws
//                one by the last part of its path.
//   attachedTo   what is attached to a message, for its picture to be
//                asked for by the message it is in.
import type { Message } from "./store.ts";

const KINDS = "attached-image|attached-file|voice-message";
const OPENS = new RegExp(`<(?=\\s*/?\\s*(?:attached-[a-z]+|voice-message)\\b)`, "gi");
// cut short too: an excerpt can end in the middle of a path
const PATH = new RegExp(`(<(?:${KINDS})\\b[^>]*?\\bpath=")([^"]*)("|$)`, "gi");
const TAG = new RegExp(`<(${KINDS})\\s+path="([^"]*)"[^>]*>`, "g");

/** A picture or recording this server named itself: what the serving
 * routes look for, and nothing else is ever served. */
export const MINTED_NAME = /^[0-9a-f-]{36}\.(png|jpg|gif|webp|ogg)$/;

function escapeAttr(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\n", "&#10;")
    .replaceAll("\r", "&#13;");
}

function unescapeAttr(raw: string): string {
  return raw
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&#10;", "\n")
    .replaceAll("&#13;", "\r")
    .replaceAll("&amp;", "&");
}

/** The last part of a path, by either slash: it may have been written on
 * another system. */
const lastPart = (path: string) => path.split(/[\\/]/).at(-1) ?? "";

/** A member's words with nothing in them that reads as an attachment. The
 * bracket is escaped rather than the words dropped, so somebody asking
 * about such a tag still says what they meant. */
export function asWords(text: string): string {
  return text.replace(OPENS, "&lt;");
}

/** Words with the tags for these files after them, as the app writes them. */
export function withAttached(text: string, files: ReadonlyArray<{ kind: "image" | "file"; path: string }>): string {
  return [text.trim(), ...files.map(({ kind, path }) => `<attached-${kind} path="${escapeAttr(path)}" />`)].filter(Boolean).join("\n\n");
}

/** Every tag's path cut to the name at its end. */
export function namesOnly(text: string): string {
  return text.replace(PATH, (_whole, before: string, path: string, after: string) => `${before}${escapeAttr(lastPart(unescapeAttr(path)))}${after}`);
}

/** The paths the tags in these words name, as they were written. */
export function attachedPaths(text: string): string[] {
  return [...text.matchAll(TAG)].map(([, , raw]) => unescapeAttr(raw!));
}

/** One attachment as a member's app is told of it. */
export interface ShownAttachment {
  kind: "image" | "file" | "voice";
  name: string;
  /** Where its bytes are, for a picture or a recording. A file is shown
   * by name and never served, as it is to the owner. */
  url?: string;
}

/**
 * What is attached to a message, when its tags can be believed: written by
 * the owner, or by this server for what a member uploaded (`attached`).
 * An agent's reply, another agent's note, a member's typed words and what
 * a webhook or a watcher brought in may all hold the same shape, and none
 * of them decides what a member may open.
 */
export function attachedTo(message: Message, threadId: string | undefined): ShownAttachment[] {
  if (message.role !== "user" || message.kind !== "text" || message.deleted || message.from || message.agent || message.via) return [];
  if (message.author && !message.attached) return [];
  const found: ShownAttachment[] = [];
  for (const [, tag, raw] of (message.text ?? "").matchAll(TAG)) {
    const name = lastPart(unescapeAttr(raw!));
    if (!name) continue;
    const kind = tag === "attached-image" ? "image" : tag === "attached-file" ? "file" : "voice";
    const served = kind !== "file" && threadId && MINTED_NAME.test(name);
    found.push({ kind, name, ...(served ? { url: `/api/member/threads/${threadId}/messages/${message.id}/attachments/${name}` } : {}) });
  }
  return found;
}
