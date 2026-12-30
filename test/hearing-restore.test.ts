import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import fs from "node:fs";
import { linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as backup from "../server/backup.ts";
import { keysFileSnapshot } from "../server/keys-file.ts";
import { startHarness } from "./helpers/server.ts";

const key = "restore-fixture-only";
const password = "fixture backup password";

// Simulate Linux without a readable descriptor path only while applying the
// restore. The hearing source itself still requires usable procfs.
function withoutProcfs<T>(run: () => T): T {
  const readlink = fs.readlinkSync;
  try {
    fs.readlinkSync = ((path, options) => {
      if (String(path).startsWith("/proc/self/fd/")) throw Object.assign(new Error("unavailable"), { code: "EACCES" });
      return readlink(path, options as never);
    }) as typeof fs.readlinkSync;
    syncBuiltinESMExports();
    assert.throws(() => fs.readlinkSync("/proc/self/fd/0"), { code: "EACCES" });
    return run();
  } finally {
    fs.readlinkSync = readlink;
    syncBuiltinESMExports();
  }
}

test("plain, sealed and incoming move restores require fresh owner consent", { skip: process.platform !== "linux" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hearing-restore-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const keyPath = join(root, "key.env");
  writeFileSync(keyPath, `OPENAI_API_KEY=${key}\n`, { mode: 0o600 });
  const source = keysFileSnapshot(keyPath)!;
  assert.ok(source);
  const token = randomBytes(24).toString("hex");
  const phone = { id: "owner", name: "Owner", hash: createHash("sha256").update(token).digest("hex"), pairedAt: 1 };
  const hearingKey = { source: "file", id: source.id, label: source.label, at: 1 };
  const auths: string[] = [];
  const fake = createServer((req, res) => {
    auths.push(String(req.headers.authorization ?? ""));
    req.resume();
    req.on("end", () => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ text: "fixture" })); });
  });
  await new Promise<void>(resolve => fake.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => fake.close(() => resolve())));
  const fakeUrl = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;

  for (const mode of ["plain", "plain-no-proc", "sealed", "move"] as const) for (const variant of ["file", "path"] as const) {
    const home = join(root, `${mode}-${variant}`);
    const incoming = join(home, "incoming");
    const data = join(home, ".bloks");
    mkdirSync(incoming, { recursive: true });
    mkdirSync(data);
    const cfg = (binding: unknown) => ({
      brief: { enabled: false }, remote: { enabled: true, devices: [phone] },
      speech: { hearing: "openai", fishKey: "unrelated-key", ...(binding ? { hearingKey: binding } : {}) },
    });
    // A workspace from elsewhere may name exactly this same resolved source.
    const from = mode === "move" ? incoming : data;
    const oldBinding = variant === "file" ? hearingKey : { ...hearingKey, source: "path", path: keyPath, keyHash: createHash("sha256").update(key).digest("hex"), origin: "https://api.openai.com" };
    writeFileSync(join(from, "config.json"), JSON.stringify(cfg(oldBinding)));
    const saved = await backup.createBackup({
      dataDir: from, ...(mode === "sealed" ? { passphrase: password } : {}),
      ...(mode === "move" ? { kind: "move" as const } : {}),
    });
    // The owner revoked it after the archive was made.
    writeFileSync(join(data, "config.json"), JSON.stringify(cfg(null)));
    const pending = await backup.stageRestore(saved.path, { dataDir: data, ...(mode === "sealed" ? { passphrase: password } : {}) });
    assert.equal(JSON.parse(readFileSync(join(pending.staging, "config.json"), "utf8")).speech.hearingKey.id, source.id, "old archive was staged with the old consent");
    const apply = () => backup.applyPendingRestore({ dataDir: data, log: () => {} });
    assert.ok(mode === "plain-no-proc" ? withoutProcfs(apply) : apply());
    const restored = JSON.parse(readFileSync(join(data, "config.json"), "utf8"));
    assert.equal(restored.speech.hearingKey, undefined, mode);
    assert.equal(restored.speech.hearing, "openai");
    assert.equal(restored.speech.fishKey, "unrelated-key");

    let h = await startHarness({ HOME: home, USERPROFILE: home, BLOKS_KEYS_FILE: keyPath, BLOKS_KEYS_FILE_ATOMIC: "", BLOKS_OPENAI_SPEECH_URL: fakeUrl });
    try {
      const audio = () => h.fetch("/api/speech/transcribe", { method: "POST", headers: { "content-type": "audio/ogg" }, body: new Uint8Array([1]) });
      assert.equal((await audio()).status, 409, "unqualified source cannot dispatch");
      await h.stop();
      h = await startHarness({ HOME: home, USERPROFILE: home, BLOKS_KEYS_FILE: keyPath, BLOKS_KEYS_FILE_ATOMIC: "1", BLOKS_OPENAI_SPEECH_URL: fakeUrl });
      assert.equal((await audio()).status, 409, "requalification alone cannot restore consent");
      const status = await h.json("/api/config");
      const offer = status.speech.hearingKeyOffer;
      assert.ok(offer?.id);
      const before = auths.length;
      assert.equal((await h.fetchRemote("/api/speech/hearing-key", { method: "PUT", token, body: JSON.stringify({ source: "file", id: offer.id }) })).status, 200);
      assert.equal((await audio()).status, 200, "fresh authenticated approval enables dispatch");
      assert.deepEqual(auths.slice(before), [`Bearer ${key}`]);
    } finally { await h.stop(); }
  }
  assert.equal(auths.length, 8, "only the post-consent requests reached the fake provider");
});

test("unsafe restored settings refuse the swap and remain retryable", async (t) => {
  // resolved, so the open hook below matches the path the restore opens
  // where the temporary folder sits behind a link (/var on macOS)
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hearing-restore-refusal-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = join(root, "data");
  mkdirSync(data);
  const live = join(data, "config.json");
  const archived = JSON.stringify({ speech: { hearing: "openai", hearingKey: { source: "file", id: "old" } }, profile: { name: "Archive" } });
  writeFileSync(live, archived);
  const saved = await backup.createBackup({ dataDir: data });
  const current = JSON.stringify({ profile: { name: "Current" }, speech: { hearing: "whisper" } });
  writeFileSync(live, current);
  const pending = await backup.stageRestore(saved.path, { dataDir: data });
  const staged = join(pending.staging, "config.json");
  const unchanged = () => {
    assert.equal(readFileSync(live, "utf8"), current);
    assert.ok(backup.pendingRestore(data), "the marker remains retryable");
  };
  const reject = () => assert.throws(
    () => backup.applyPendingRestore({ dataDir: data, log: () => {} }),
    (error: Error) => /could not be checked safely/.test(error.message) && !error.message.includes("sensitive-fixture"),
  );

  writeFileSync(staged, "{ sensitive-fixture");
  reject();
  unchanged();
  unlinkSync(staged);
  symlinkSync(live, staged);
  reject();
  unchanged();
  unlinkSync(staged);
  linkSync(live, staged);
  reject();
  unchanged();
  unlinkSync(staged);
  writeFileSync(staged, archived);
  const duringOpen = (change: () => void, denyProc = true) => {
    const original = fs.openSync;
    let called = false;
    try {
      fs.openSync = ((...args: Parameters<typeof fs.openSync>) => {
        if (!called && String(args[0]) === staged) { called = true; change(); }
        return original(...args);
      }) as typeof fs.openSync;
      syncBuiltinESMExports();
      if (denyProc) withoutProcfs(reject);
      else reject();
      assert.ok(called, "the staged config was changed before open");
    } finally {
      fs.openSync = original;
      syncBuiltinESMExports();
    }
  };
  const held = staged + ".held";
  try {
    duringOpen(() => { renameSync(staged, held); symlinkSync(live, staged); });
    unchanged();
  } finally {
    unlinkSync(staged);
    renameSync(held, staged);
  }
  try {
    duringOpen(() => { renameSync(staged, held); writeFileSync(staged, archived); });
    unchanged();
  } finally {
    unlinkSync(staged);
    renameSync(held, staged);
  }
  try {
    duringOpen(() => writeFileSync(staged, archived + " "));
    unchanged();
  } finally {
    writeFileSync(staged, archived);
  }
  const moved = pending.staging + "-outside";
  try {
    duringOpen(() => { renameSync(pending.staging, moved); symlinkSync(moved, pending.staging); });
    unchanged();
  } finally {
    unlinkSync(pending.staging);
    renameSync(moved, pending.staging);
  }
  if (process.platform === "linux") {
    try {
      duringOpen(() => { renameSync(pending.staging, moved); symlinkSync(moved, pending.staging); }, false);
      unchanged();
    } finally {
      unlinkSync(pending.staging);
      renameSync(moved, pending.staging);
    }
  }
  renameSync(pending.staging, moved);
  symlinkSync(moved, pending.staging);
  reject();
  unchanged();
  unlinkSync(pending.staging);
  renameSync(moved, pending.staging);
  const renameBefore = fs.renameSync;
  try {
    fs.renameSync = ((from, to) => {
      if (String(from).includes(".config-restore-")) throw Object.assign(new Error("sensitive-fixture"), { code: "ENOSPC" });
      return renameBefore(from, to);
    }) as typeof fs.renameSync;
    syncBuiltinESMExports();
    reject();
    unchanged();
  } finally {
    fs.renameSync = renameBefore;
    syncBuiltinESMExports();
  }
  assert.ok(backup.applyPendingRestore({ dataDir: data, log: () => {} }));
  const result = JSON.parse(readFileSync(live, "utf8"));
  assert.equal(result.speech.hearingKey, undefined);
  assert.equal(result.speech.hearing, "openai");
  assert.equal(result.profile.name, "Archive");
});

test("a genuinely absent config or binding is left alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hearing-restore-absent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const absent of [false, true]) {
    const data = join(root, absent ? "absent" : "no-binding");
    mkdirSync(data);
    writeFileSync(join(data, "config.json"), JSON.stringify({ speech: { hearing: "whisper" } }));
    const saved = await backup.createBackup({ dataDir: data });
    const staged = await backup.stageRestore(saved.path, { dataDir: data });
    const config = join(staged.staging, "config.json");
    const bytes = readFileSync(config, "utf8");
    if (absent) unlinkSync(config);
    assert.ok(withoutProcfs(() => backup.applyPendingRestore({ dataDir: data, log: () => {} })));
    if (absent) assert.throws(() => readFileSync(join(data, "config.json")), { code: "ENOENT" });
    else assert.equal(readFileSync(join(data, "config.json"), "utf8"), bytes, "no binding needs no rewrite");
  }
});

test("a backup made while an agent could reconnect hearing does not give that back", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "hearing-restore-grant-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const live = join(root, "config.json");
  const speech = { hearing: "openai", openaiKey: key };
  writeFileSync(live, JSON.stringify({ speech: { ...speech, hearingGrant: { id: "g", botId: "b", agent: "Ada", source: "pasted", keyHash: createHash("sha256").update(key).digest("hex"), at: 1 } } }));
  const saved = await backup.createBackup({ dataDir: root });
  writeFileSync(live, JSON.stringify({ speech }));
  await backup.stageRestore(saved.path, { dataDir: root });
  assert.ok(withoutProcfs(() => backup.applyPendingRestore({ dataDir: root, log: () => {} })));
  assert.deepEqual(JSON.parse(readFileSync(live, "utf8")).speech, speech);
});
