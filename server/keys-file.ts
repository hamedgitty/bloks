// The operator must arrange complete-file publication by atomic replacement.
// A path alone cannot prove that a writer has finished.
import { createHash } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, relative, sep } from "node:path";

export const KEYS_FILE_MAX_BYTES = 64 * 1024;
const KEY_MAX = 400;

export function keysFilePath(env: NodeJS.ProcessEnv = process.env): string | null {
  const path = env.BLOKS_KEYS_FILE?.trim();
  return env.BLOKS_KEYS_FILE_ATOMIC === "1" && path && isAbsolute(path) ? path : null;
}

export function keysFileLabel(path: string, home = homedir()): string {
  const inside = relative(home, path);
  return inside && !inside.startsWith("..") && !isAbsolute(inside) ? `~${sep}${inside}` : path;
}

/** Only supported complete assignments count; never evaluate a shell. */
export function keyIn(text: string, name: string): string | null {
  let found: string | null = null;
  for (const line of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const assignment = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)(.*)$/);
    if (!assignment || assignment[1] !== name) continue;
    const valuePart = assignment[2].match(/^\s*=(.*)$/);
    if (!valuePart) { found = null; continue; }
    let value = valuePart[1].trim();
    if (value[0] === '"' || value[0] === "'") {
      const quote = value[0];
      const end = value.indexOf(quote, 1);
      if (end < 0 || !/^\s*(?:#.*)?$/.test(value.slice(end + 1))) {
        found = null;
        continue;
      }
      value = value.slice(1, end);
    } else {
      value = value.replace(/\s+#.*$/, "");
    }
    found = value.length <= KEY_MAX && /^[\x21-\x7e]+$/.test(value) ? value : null;
  }
  return found;
}

export interface KeysFileSnapshot { id: string; label: string; key: string }

/**
 * Whether a key file can be read safely on this computer. Linux gives the
 * path a file was really opened at through procfs, even when a folder on
 * the way was swapped after realpath(). macOS and Windows have no such
 * answer that Node can ask for, so nothing is read there, and nobody is
 * asked to approve a file that would then not be read.
 */
export function keyFilesReadable(): boolean {
  return process.platform === "linux" && existsSync("/proc/self/fd");
}

/** One key file as it stands: where the path leads, which file is there,
 * and when it last changed. Nothing in the file is read for it. */
export interface OwnKeyFile { resolved: string; dev: number; ino: number; changedAt: number }

/** A file only this account can have written: it belongs to the account
 * the server runs as, and neither its group nor everybody may write it. */
const writtenByUs = (s: Stats) => s.isFile() && s.size <= KEYS_FILE_MAX_BYTES && s.uid === process.geteuid?.() && (s.mode & 0o022) === 0;

/** The time of the last change of any kind (ctime): the time a program
 * can set to whatever it likes is the other one. */
const asSeen = (resolved: string, s: Stats): OwnKeyFile => ({ resolved, dev: s.dev, ino: s.ino, changedAt: s.ctimeMs });

/** What is at `path`, for a file somebody named rather than the operator:
 * null unless it is there and only this account can have written it. */
export function ownKeyFile(path: string): OwnKeyFile | null {
  if (!keyFilesReadable()) return null;
  try {
    const resolved = realpathSync(path);
    const found = statSync(resolved);
    return writtenByUs(found) ? asSeen(resolved, found) : null;
  } catch {
    return null;
  }
}

export const sameKeyFile = (a: OwnKeyFile, b: OwnKeyFile) =>
  a.resolved === b.resolved && a.dev === b.dev && a.ino === b.ino && a.changedAt === b.changedAt;

/**
 * The key in such a file. Whose it is and who may write it are asked of
 * the file that was opened, never of the path again, so a swap between
 * the two is caught. `shown` is the file as the owner was shown it: any
 * change since, and it is not read.
 */
export function ownKeyFileSnapshot(path: string, shown?: OwnKeyFile, beforeOpen?: () => void): KeysFileSnapshot | null {
  return snapshotOf(path, beforeOpen, (opened, resolved) => writtenByUs(opened) && (!shown || sameKeyFile(asSeen(resolved, opened), shown)));
}

/**
 * Take one bounded snapshot of the currently configured, qualified source.
 * The source ID is independent of file content and inode, so a complete
 * same-path replacement can rotate the key without changing consent.
 */
export function keysFileSnapshot(path = keysFilePath(), beforeOpen?: () => void): KeysFileSnapshot | null {
  return snapshotOf(path, beforeOpen);
}

/**
 * Fail closed on resolution/open races. A replacement between the metadata
 * checks may be rejected even though it is complete; a later request can retry.
 */
function snapshotOf(path: string | null, beforeOpen?: () => void, accept?: (opened: Stats, resolved: string) => boolean): KeysFileSnapshot | null {
  // Without the opened path (keyFilesReadable) a race can read a different
  // source under the approved identity. Fail closed elsewhere.
  if (!path || !keyFilesReadable()) return null;
  let fd: number | undefined;
  try {
    const resolved = realpathSync(path);
    const before = statSync(resolved);
    if (!before.isFile() || before.size > KEYS_FILE_MAX_BYTES) return null;
    beforeOpen?.();
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(fd);
    const after = statSync(resolved);
    if (!opened.isFile() || opened.size > KEYS_FILE_MAX_BYTES ||
        before.dev !== opened.dev || before.ino !== opened.ino ||
        after.dev !== opened.dev || after.ino !== opened.ino ||
        realpathSync(path) !== resolved || realpathSync(resolved) !== resolved ||
        readlinkSync(`/proc/self/fd/${fd}`) !== resolved) return null;
    if (accept && !accept(opened, resolved)) return null;
    const buf = Buffer.alloc(KEYS_FILE_MAX_BYTES + 1);
    let got = 0;
    for (;;) {
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (!n) break;
      got += n;
      if (got > KEYS_FILE_MAX_BYTES) return null;
    }
    // written to while it was read: nobody promised complete files here
    if (accept && fstatSync(fd).ctimeMs !== opened.ctimeMs) return null;
    const key = keyIn(buf.subarray(0, got).toString("utf8"), "OPENAI_API_KEY");
    if (!key) return null;
    return { id: createHash("sha256").update("file\0").update(resolved).digest("hex"), label: keysFileLabel(resolved), key };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
