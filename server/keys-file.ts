// The operator must arrange complete-file publication by atomic replacement.
// A path alone cannot prove that a writer has finished.
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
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
 * Take one bounded snapshot of the currently configured, qualified source.
 * The source ID is independent of file content and inode, so a complete
 * same-path replacement can rotate the key without changing consent.
 *
 * Fail closed on resolution/open races. A replacement between the metadata
 * checks may be rejected even though it is complete; a later request can retry.
 */
export function keysFileSnapshot(path = keysFilePath(), beforeOpen?: () => void): KeysFileSnapshot | null {
  // Linux gives the actual opened path through procfs, even if a parent was
  // retargeted after realpath(). Without that check a path race can read a
  // different source under the approved identity. Fail closed elsewhere.
  if (!path || process.platform !== "linux") return null;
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
    const buf = Buffer.alloc(KEYS_FILE_MAX_BYTES + 1);
    let got = 0;
    for (;;) {
      const n = readSync(fd, buf, got, buf.length - got, null);
      if (!n) break;
      got += n;
      if (got > KEYS_FILE_MAX_BYTES) return null;
    }
    const key = keyIn(buf.subarray(0, got).toString("utf8"), "OPENAI_API_KEY");
    if (!key) return null;
    return { id: createHash("sha256").update("file\0").update(resolved).digest("hex"), label: keysFileLabel(resolved), key };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
