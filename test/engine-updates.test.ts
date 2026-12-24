// Engines that are out of date (server/engine-updates.ts).
//
// A model that is missing from the list is usually a CLI from before the
// model shipped. What matters: versions compare as numbers, an update
// lands in the folder the engine already lives in (anywhere else is a
// second copy the first one shadows), and nothing from the network may
// start one.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, test } from "node:test";

import { ENGINE_PACKAGES, isNewer, versionOf } from "../server/engine-updates.ts";
import { runSetupScript, updateEngine } from "../server/engine-setup.ts";
import { startHarness, type Harness } from "./helpers/server.ts";

test("versions are read out of what a CLI prints, and compared as numbers", () => {
  assert.equal(versionOf("2.1.252 (Claude Code)"), "2.1.252");
  assert.equal(versionOf("codex-cli 0.48.0"), "0.48.0");
  assert.equal(versionOf("nothing here"), null);
  assert.equal(isNewer("2.1.300", "2.1.252"), true);
  assert.equal(isNewer("2.10.0", "2.9.9"), true, "compared as text, 2.10 would lose to 2.9");
  assert.equal(isNewer("2.1.252", "2.1.252"), false);
  assert.equal(isNewer("1.9.0", "2.0.0"), false);
});

test("an update installs into the prefix the engine already lives in", { skip: process.platform === "win32" }, async () => {
  const root = mkdtempSync(join(tmpdir(), "bloks-update-"));
  const prefix = join(root, "prefix");
  const tools = join(root, "tools");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(tools);
  // the installed engine, and an npm that writes down what it was asked
  writeFileSync(join(prefix, "bin", "codex"), "#!/bin/sh\necho codex-cli 0.1.0\n");
  writeFileSync(join(tools, "npm"), `#!/bin/sh\necho "$@" > "${join(root, "npm-args")}"\n`);
  chmodSync(join(prefix, "bin", "codex"), 0o755);
  chmodSync(join(tools, "npm"), 0o755);
  const script = `export PATH="${join(prefix, "bin")}:${tools}:$PATH"\n${ENGINE_PACKAGES.codex.update}`;
  const result = await runSetupScript(script);
  assert.equal(result.ok, true, result.log);
  const args = readFileSync(join(root, "npm-args"), "utf8");
  assert.match(args, new RegExp(`--prefix ${prefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`));
  assert.match(args, /@openai\/codex@latest/);
});

describe("the routes", () => {
  let h: Harness;
  before(async () => {
    h = await startHarness();
  });
  after(async () => {
    await h?.stop();
  });

  test("no engines here means nothing to update", async () => {
    const { updates } = await h.json("/api/engines/updates");
    assert.deepEqual(updates, {});
  });

  test("nothing from the network may start an update", async () => {
    const remote = await h.fetchRemote("/api/engines/codex/update", { method: "POST", body: "{}" });
    assert.ok(remote.status === 401 || remote.status === 403, `answered ${remote.status}`);
    const unknown = await h.fetch("/api/engines/nonsense/update", { method: "POST", body: "{}" });
    assert.equal(unknown.status, 404);
  });
});

/** A machine whose Codex belongs to somebody else: the npm there may write
 * only under the home folder, as on a server whose image installed it as
 * root. `shell` stands in for the login shell. */
function notOurs(home: string) {
  const system = join(home, "system", "bin");
  const own = join(home, ".local", "bin", "codex");
  mkdirSync(system, { recursive: true });
  const cli = (version: string) => `#!/bin/sh\necho codex-cli ${version}\n`;
  writeFileSync(join(system, "codex"), cli("0.1.0"), { mode: 0o755 });
  writeFileSync(
    join(system, "npm"),
    [
      "#!/bin/sh",
      `echo "$@" >> "${join(home, "npm-args")}"`,
      'while [ $# -gt 0 ]; do [ "$1" = --prefix ] && prefix="$2"; shift; done',
      `if [ "$prefix" != "${join(home, ".local")}" ]; then echo "npm error code EACCES" >&2; exit 243; fi`,
      'mkdir -p "$prefix/bin"',
      `printf '#!/bin/sh\\necho codex-cli 9.9.9\\n' > "$prefix/bin/codex"`,
      'chmod 755 "$prefix/bin/codex"',
    ].join("\n") + "\n",
    { mode: 0o755 },
  );
  const shell = join(home, "login-shell");
  writeFileSync(shell, `#!/bin/sh\nexport HOME="${home}" PATH="${system}:/usr/bin:/bin"\nexec /bin/sh -c "$2"\n`, { mode: 0o755 });
  return { system, own, shell, asked: () => readFileSync(join(home, "npm-args"), "utf8").trim().split("\n") };
}

test("an engine this account may not write is updated as a copy of its own, and says where it is", { skip: process.platform === "win32" }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-update-"));
  const machine = notOurs(home);
  const before = { SHELL: process.env.SHELL, PATH: process.env.PATH };
  process.env.SHELL = machine.shell;
  process.env.PATH = `${machine.system}:/usr/bin:/bin`;
  t.after(() => {
    process.env.SHELL = before.SHELL;
    process.env.PATH = before.PATH;
    rmSync(home, { recursive: true, force: true });
  });
  const done = await updateEngine("codex", { command: "codex", home });
  assert.equal(done.ok, true, done.log);
  assert.equal(done.path, machine.own, "PATH still finds the old one, so the caller has to be told where the new one is");
  assert.equal(machine.asked().length, 2, "in place first, then its own copy");

  // from then on its own copy is the one updated, straight away
  const again = await updateEngine("codex", { command: "codex", home, path: machine.own });
  assert.equal(again.ok, true, again.log);
  assert.equal(again.path, undefined);
  assert.equal(machine.asked().length, 3);

  // a path the person chose themselves is never swapped for another
  const theirs = await updateEngine("codex", { command: "codex", home, path: "/opt/mine/codex" });
  assert.equal(theirs.ok, true, theirs.log);
  assert.equal(theirs.path, undefined);

  // and with ~/.local first on PATH there is nothing to point at
  process.env.PATH = `${join(home, ".local", "bin")}:${process.env.PATH}`;
  assert.equal((await updateEngine("codex", { command: "codex", home })).path, undefined);
});

test("whose the engine is gets asked of its folder, whatever words its updater refuses in", { skip: process.platform === "win32" || process.getuid?.() === 0 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-update-"));
  const machine = notOurs(home);
  const npm = join(machine.system, "npm");
  writeFileSync(npm, readFileSync(npm, "utf8").replace("npm error code EACCES", "this one is looked after by somebody else"), { mode: 0o755 });
  const before = { SHELL: process.env.SHELL, PATH: process.env.PATH };
  process.env.SHELL = machine.shell;
  process.env.PATH = `${machine.system}:/usr/bin:/bin`;
  t.after(() => {
    process.env.SHELL = before.SHELL;
    process.env.PATH = before.PATH;
    chmodSync(machine.system, 0o755);
    rmSync(home, { recursive: true, force: true });
  });
  // a folder that is ours: the failure is the engine's own, and is shown
  const failed = await updateEngine("codex", { command: "codex", home });
  assert.equal(failed.ok, false);
  assert.equal(existsSync(machine.own), false, "a copy was made for a failure that was not about permission");

  chmodSync(machine.system, 0o555);
  const done = await updateEngine("codex", { command: "codex", home });
  assert.equal(done.ok, true, done.log);
  assert.equal(done.path, machine.own);
});

const OWNER = "fixture-owner-device-token";
const MEMBER = "fixture-member-device-token";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");

test("on a hosted machine the owner's own device updates an engine; nobody else's does", { skip: process.platform === "win32", timeout: 120_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-update-"));
  const machine = notOurs(home);
  mkdirSync(join(home, ".bloks"));
  const settings = {
    remote: {
      enabled: true,
      devices: [{ id: "owner-laptop", name: "Owner's laptop", hash: sha(OWNER), pairedAt: 1 }],
      memberDevices: [{ id: "member-phone", name: "Member's phone", hash: sha(MEMBER), pairedAt: 1, personId: "fixture-member" }],
    },
    profile: { name: "Owner" },
  };
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify(settings));
  const hosted = await startHarness({ HOME: home, SHELL: machine.shell, PATH: `${machine.system}:/usr/bin:/bin`, BLOKS_HOSTED: "1" });
  t.after(async () => {
    await hosted.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });

  const setup = await hosted.fetchRemote("/api/engines/setup", { token: OWNER });
  assert.equal(setup.status, 200, "the window is told it can");
  assert.equal(setup.body.here, false, "and that it is not on that machine");
  for (const [method, path] of [["GET", "/api/engines/setup"], ["GET", "/api/engines/codex/job"], ["POST", "/api/engines/codex/update"], ["POST", "/api/engines/codex/install"]] as const) {
    const init = { method, ...(method === "POST" ? { body: "{}" } : {}) };
    assert.ok([401, 403, 404].includes((await hosted.fetchRemote(path, { ...init, token: MEMBER })).status), `a member: ${method} ${path}`);
    assert.equal((await hosted.fetchRemote(path, init)).status, 401, `a stranger: ${method} ${path}`);
  }
  // which program runs is still chosen only on the machine
  assert.equal((await hosted.fetchRemote("/api/engines/codex/path", { method: "PUT", token: OWNER, body: JSON.stringify({ path: "/bin/sh" }) })).status, 403);
  assert.equal(existsSync(machine.own), false);

  // started at once, since the line to the machine does not wait for it
  const started = await hosted.fetchRemote("/api/engines/codex/update", { method: "POST", token: OWNER, body: "{}" });
  assert.equal(started.status, 202);
  let job: any;
  for (const end = Date.now() + 30_000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    job = (await hosted.fetchRemote("/api/engines/codex/job", { token: OWNER })).body;
    if (!job.running) break;
  }
  assert.equal(job.running, false, "it never finished");
  assert.equal(job.result.ok, true, JSON.stringify(job.result));
  assert.equal(existsSync(machine.own), true);
  assert.equal("path" in job.result, false, "where it lives there is not said");
  // PATH there still finds the old one, so the new one is what Bloks starts
  const saved = JSON.parse(readFileSync(join(home, ".bloks", "config.json"), "utf8"));
  assert.equal(saved.enginePaths?.codex, machine.own);
});

test("on a computer of the person's own, a paired device still cannot update one", { timeout: 120_000 }, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "bloks-update-"));
  mkdirSync(join(home, ".bloks"));
  writeFileSync(join(home, ".bloks", "config.json"), JSON.stringify({ remote: { enabled: true, devices: [{ id: "owner-laptop", name: "Laptop", hash: sha(OWNER), pairedAt: 1 }] }, profile: { name: "Owner" } }));
  const h = await startHarness({ HOME: home });
  t.after(async () => {
    await h.stop();
    rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  });
  assert.equal((await h.fetchRemote("/api/engines/setup", { token: OWNER })).status, 403);
  assert.equal((await h.fetchRemote("/api/engines/codex/update", { method: "POST", token: OWNER, body: "{}" })).status, 403);
  assert.equal((await h.json("/api/engines/setup")).here, true);
});
