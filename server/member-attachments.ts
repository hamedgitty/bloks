// What members of the workspace attach (GitHub 605).
//
// The owner's app names a file by its path, because the owner may name
// any file here. A member may not, and is never told a path. So a member's
// file is always sent, in the same parts and under the same limits as the
// owner's from another device (server/attachments.ts), and what comes back
// is an id. Sending a message, they give the ids, and the server writes
// where each file is into the words itself (server/attachment-tags.ts).
//
// An id means something only from the person it was given to: each person
// has a folder of their own (people/<id>/attachments) with its own record
// of what was issued, and an id is looked for there and nowhere else. An
// id of somebody else's is the same as one made up. The folder is one no
// other member's private turn may read, and it goes with the person when
// they leave. What they say in a team conversation or a room belongs to
// everyone there, and outlives their going, so a file sent to one is
// copied to where everyone's attachments are.
//
// The record is on disk so a restart between attaching and sending loses
// nothing, and it is short: a file never sent is dropped after a day, and
// one that was sent is remembered for that day, so a send whose answer was
// lost can be made again.
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

import { MINTED_NAME } from "./attachment-tags.ts";
import { AttachmentError, AttachmentUploads } from "./attachments.ts";
import { isRecord, readSaved, writeFileAtomic } from "./atomic-write.ts";
import { closeHeld, openInside } from "./open-inside.ts";

/** The most one message carries, and the most one member may have on its
 * way at once: a whole message's worth, all together. */
export const MEMBER_ATTACHMENTS = 10;
/** How many attached and never sent are kept for one member. The oldest
 * goes for the newest, since a chip taken away in the app says nothing. */
const MAX_UNSENT = 20;
/** How long an id is good for. */
const KEEP_MS = 24 * 60 * 60_000;

interface Issued {
  id: string;
  kind: "image" | "file";
  /** Under the person's folder, never absolute: a workspace moves. */
  file: string;
  name: string;
  bytes: number;
  mime?: string;
  at: number;
  /** It is in a conversation. In a private one the words name this very
   * file, so it stays; a shared one has a copy of its own. */
  sent?: "private" | "shared";
}

/** What a member's app is told of a file it sent: never where it is. */
export interface IssuedView {
  id: string;
  kind: "image" | "file";
  name: string;
  bytes: number;
  mime?: string;
}

const PERSON = /^[\w-]{1,64}$/;
const GONE = "That file is not here any more. Attach it again.";

export class MemberAttachments {
  private readonly uploads = new Map<string, AttachmentUploads>();
  private readonly dataDir: string;
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    this.dataDir = dataDir;
    this.now = now;
  }

  private dirOf(personId: string): string {
    // ids are minted here, but one is a folder's name, so it is checked
    if (!PERSON.test(personId)) throw new AttachmentError(GONE, 404);
    return join(this.dataDir, "people", personId, "attachments");
  }

  private uploadsOf(personId: string): AttachmentUploads {
    const dir = this.dirOf(personId);
    let own = this.uploads.get(personId);
    if (!own) this.uploads.set(personId, (own = new AttachmentUploads({ dir, imageDir: dir, maxUploads: MEMBER_ATTACHMENTS, now: this.now })));
    return own;
  }

  private recordFile(personId: string) {
    return join(this.dirOf(personId), ".issued.json");
  }

  private read(personId: string): Issued[] {
    const saved = readSaved<unknown>(this.recordFile(personId), [], Array.isArray) as unknown[];
    return saved.filter((r): r is Issued => isRecord(r) && typeof r.id === "string" && typeof r.file === "string" && (r.kind === "image" || r.kind === "file"));
  }

  private write(personId: string, list: Issued[]) {
    writeFileAtomic(this.recordFile(personId), JSON.stringify(list), 0o600);
  }

  /** A file nothing names, taken off the disk with the folder it was
   * alone in. Only ever something inside the person's own folder. */
  private discard(personId: string, issued: Issued) {
    const dir = this.dirOf(personId);
    const path = join(dir, issued.file);
    if (relative(dir, path).split(sep)[0] === "..") return;
    rmSync(path, { force: true });
    const folder = dirname(path);
    if (folder !== dir) rmSync(folder, { recursive: true, force: true });
  }

  start(personId: string, input: { name?: unknown; size?: unknown; type?: unknown }) {
    this.tidy(personId);
    return this.uploadsOf(personId).start(input);
  }

  put(personId: string, uploadId: string, part: number, bytes: Buffer) {
    return this.uploadsOf(personId).put(uploadId, part, bytes);
  }

  cancel(personId: string, uploadId: string): boolean {
    return this.uploadsOf(personId).cancel(uploadId);
  }

  /** The whole file here: kept, recorded as this person's, and answered
   * with the id a message of theirs names it by. */
  finish(personId: string, uploadId: string): IssuedView {
    const kept = this.uploadsOf(personId).finish(uploadId);
    const file = relative(this.dirOf(personId), kept.path);
    const issued: Issued = {
      id: uploadId,
      kind: kept.kind,
      file,
      name: kept.kind === "file" ? kept.name : file,
      bytes: kept.bytes,
      ...(kept.kind === "image" ? { mime: kept.mime } : {}),
      at: this.now(),
    };
    const list = [...this.read(personId), issued];
    const unsent = list.filter((r) => !r.sent);
    const over = new Set(unsent.slice(0, Math.max(0, unsent.length - MAX_UNSENT)));
    for (const old of over) this.discard(personId, old);
    this.write(personId, list.filter((r) => !over.has(r)));
    return view(issued);
  }

  /**
   * The files these ids name, for a message this person is sending. All
   * of them or none: a message that quietly went without a file would
   * read as if it had one. The same answer for an id of somebody else's
   * and one that never was. Nothing is moved or marked until the message
   * is really being written, which is when `place` is called.
   */
  take(personId: string, ids: unknown): string[] {
    if (ids === undefined || ids === null) return [];
    if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) throw new AttachmentError("attachments is a list of the ids their uploads were given", 400);
    const wanted = [...new Set(ids as string[])];
    if (!wanted.length) return [];
    if (wanted.length > MEMBER_ATTACHMENTS) throw new AttachmentError(`A message carries up to ${MEMBER_ATTACHMENTS} files.`, 400);
    const list = this.read(personId);
    for (const id of wanted) {
      const issued = list.find((r) => r.id === id);
      if (!issued || !this.pathOf(personId, issued)) throw new AttachmentError(GONE, 404);
    }
    return wanted;
  }

  /** Taken ids as the paths a message carries: the person's own file in a
   * conversation only they read, a copy among everyone's in one that is
   * shared. The copy keeps its name, so the same send made twice lands on
   * the same file. */
  place(personId: string, ids: readonly string[], shared: boolean): Array<{ kind: "image" | "file"; path: string }> {
    if (!ids.length) return [];
    const list = this.read(personId);
    const placed = ids.map((id) => {
      const issued = list.find((r) => r.id === id);
      const path = issued ? this.pathOf(personId, issued) : null;
      if (!issued || !path) throw new AttachmentError(GONE, 404);
      if (!shared) {
        issued.sent = "private";
        return { kind: issued.kind, path };
      }
      const copy = join(this.dataDir, "attachments", issued.file);
      mkdirSync(dirname(copy), { recursive: true, mode: 0o700 });
      copyFileSync(path, copy);
      issued.sent ??= "shared";
      return { kind: issued.kind, path: copy };
    });
    this.write(personId, list);
    return placed;
  }

  /** The name one of this person's own pictures is served under, before
   * it is sent: for the chip in their composer. Once it is in a message,
   * it is that message's, and asked for there. */
  waitingImage(personId: string, id: string): { dir: string; name: string } | null {
    const issued = this.read(personId).find((r) => r.id === id && r.kind === "image" && !r.sent);
    return issued && this.pathOf(personId, issued) ? { dir: this.dirOf(personId), name: issued.file } : null;
  }

  /** The folder of one person's that holds this picture. Asked only for
   * the owner, whose app knows a picture by its name alone, and only
   * while they may read members' private conversations. */
  folderWith(name: string, personIds: readonly string[]): string | undefined {
    if (!MINTED_NAME.test(name)) return undefined;
    return personIds.map((id) => this.dirOf(id)).find((dir) => existsSync(join(dir, name)));
  }

  /** Somebody has left: what was arriving from them is not wanted, and
   * their folder goes with the rest of what was theirs. */
  forget(personId: string): void {
    this.uploads.delete(personId);
  }

  /** Where it is, once it is seen to be a plain file inside this person's
   * folder. The record is a file on disk like any other, so what it says
   * is not taken for a path until the file has been opened there. */
  private pathOf(personId: string, issued: Issued): string | null {
    const dir = this.dirOf(personId);
    const held = openInside(dir, issued.file.split(/[\\/]/));
    if (!held) return null;
    closeHeld(held);
    return join(dir, issued.file);
  }

  /** One person's record without what is past its day, and with it the
   * files no private conversation of theirs names. */
  private tidy(personId: string) {
    if (!existsSync(this.recordFile(personId))) return;
    const list = this.read(personId);
    const old = list.filter((r) => this.now() - r.at > KEEP_MS);
    if (!old.length) return;
    for (const r of old) if (r.sent !== "private") this.discard(personId, r);
    this.write(personId, list.filter((r) => !old.includes(r)));
  }

  /** Everybody's, on the server's own clock. */
  sweep(): void {
    let ids: string[];
    try {
      ids = readdirSync(join(this.dataDir, "people")).filter((id) => PERSON.test(id));
    } catch {
      return; // nobody has a folder yet
    }
    for (const id of ids) {
      if (!existsSync(this.dirOf(id))) {
        // gone from the workspace, or never attached anything
        this.uploads.delete(id);
        continue;
      }
      this.tidy(id);
      this.uploadsOf(id).sweep();
    }
  }
}

function view({ id, kind, name, bytes, mime }: Issued): IssuedView {
  return { id, kind, name, bytes, ...(mime ? { mime } : {}) };
}
