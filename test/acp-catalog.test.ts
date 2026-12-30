// before anything loads server/config.ts, so nothing lands in ~/.bloks
import "./helpers/own-data.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";

import { instanceConfigs } from "../server/config.ts";
import { ACP_SPECS, acpDriver } from "../server/drivers/acp.ts";
import { BUILT_IN_DRIVERS } from "../server/drivers/builtIn.ts";
import { onPath, widenPath } from "../server/path.ts";
import { CLI_PROVIDERS } from "../server/providers.ts";
import { startHarness } from "./helpers/server.ts";

test("Pi is a catalogued ACP engine", () => {
    const spec = ACP_SPECS.find((s) => s.kind === "pi");
    assert.ok(spec, "kind pi belongs in ACP_SPECS");
    assert.equal(spec?.command, "pi-acp");
    assert.deepEqual(spec?.args, []);
    assert.equal(spec?.probePath, true, "pi-acp --version starts a session");
    assert.equal(spec?.probeModels, true, "pi's catalog follows its own settings, so it is probed");
    assert.ok(CLI_PROVIDERS.some((p) => p.kind === "pi"), "kind pi belongs in CLI_PROVIDERS");
    assert.ok(
        BUILT_IN_DRIVERS.some((d) => d.driverKind === "pi"),
        "kind pi is registered via acpDriver",
    );
});

test("the default fleet creates a Pi instance, even if config already has others", () => {
    assert.ok(Object.values(instanceConfigs({})).some((e) => e.driver === "pi"));
    const saved = instanceConfigs({ instances: { claude: { driver: "claudeAgent" } } });
    assert.ok(
        Object.values(saved).some((e) => e.driver === "pi"),
        "a saved instances map written before Pi existed must still probe it",
    );
});

test("widenPath puts a well-known global bin on PATH when PATH is empty", () => {
    const home = mkdtempSync(join(tmpdir(), "bloks-pi-path-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pi-acp"), "#!/bin/sh\n", { mode: 0o755 });

    const prevHome = process.env.HOME;
    const prevPath = process.env.PATH;
    const prevProfile = process.env.USERPROFILE;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PATH = "/nonexistent";
    try {
        widenPath();
        assert.ok(process.env.PATH?.split(delimiter).includes(bin));
        assert.equal(onPath("pi-acp"), true);
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        process.env.PATH = prevPath;
    }
});

async function withPiHome(script: string, fn: (home: string) => Promise<void>) {
    const home = mkdtempSync(join(tmpdir(), "bloks-pi-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pi-acp"), script.endsWith("\n") ? script : script + "\n", { mode: 0o755 });

    const prevHome = process.env.HOME;
    const prevPath = process.env.PATH;
    const prevProfile = process.env.USERPROFILE;
    const prevPiDir = process.env.PI_CODING_AGENT_DIR;
    const prevPiCommand = process.env.PI_ACP_PI_COMMAND;
    const versionCli = join(bin, "pi");
    writeFileSync(versionCli, "#!/bin/sh\necho 1.12.0\n", { mode: 0o755 });
    process.env.PI_ACP_PI_COMMAND = versionCli;
    delete process.env.PI_CODING_AGENT_DIR;
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PATH = dirname(process.execPath) + delimiter + "/nonexistent";
    widenPath();
    try {
        await fn(home);
    } finally {
        if (prevPiCommand === undefined) delete process.env.PI_ACP_PI_COMMAND;
        else process.env.PI_ACP_PI_COMMAND = prevPiCommand;
        if (prevPiDir !== undefined) process.env.PI_CODING_AGENT_DIR = prevPiDir;
        else delete process.env.PI_CODING_AGENT_DIR;
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        process.env.PATH = prevPath;
    }
}

const PLACEHOLDER = { default: "auto", options: [{ id: "auto", label: "Auto", efforts: [] }] };

async function createPi(cli = "pi-acp") {
    const spec = ACP_SPECS.find((s) => s.kind === "pi")!;
    return acpDriver(spec).create({
        instanceId: "pi",
        displayName: "Pi",
        enabled: true,
        config: { cli, fullAuto: false },
        environment: {},
    });
}

async function waitUntil(pred: () => boolean) {
    for (let i = 0; i < 50; i++) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 100));
    }
}

test("Pi's catalog is probed with a throwaway session, before any turn", async () => {
    // Enough ACP to answer the two probe questions: initialize, then
    // session/new carrying the catalog pi would serve.
    const fake = [
        "#!/usr/bin/env node",
        'const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
        'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
        "  let msg; try { msg = JSON.parse(line); } catch { return; }",
        '  if (msg.method === "initialize") reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });',
        '  else if (msg.method === "session/new")',
        '    reply(msg.id, { sessionId: "probe", models: { availableModels: [',
        '      { modelId: "vendor/model-a", name: "Model A" },',
        '      { modelId: "vendor/model-b", name: "Model B" },',
        '    ], currentModelId: "vendor/model-a" } });',
        "});",
    ].join("\n");

    await withPiHome(fake, async () => {
        const inst = await createPi();
        await waitUntil(() => inst.models.options.some((m) => m.id === "vendor/model-a"));
        assert.deepEqual({ default: inst.models.default, options: inst.models.options }, {
            default: "vendor/model-a",
            options: [
                { id: "vendor/model-a", label: "Model A", efforts: [] },
                { id: "vendor/model-b", label: "Model B", efforts: [] },
            ],
        });
        await inst.dispose();
    });
});

test("a saved Pi executable is launched through the ACP adapter", async () => {
    const fake = [
        "#!/usr/bin/env node",
        'if (!process.env.PI_ACP_PI_COMMAND?.endsWith("/brew/bin/pi")) process.exit(1);',
        'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
        '  const { id, method } = JSON.parse(line);',
        '  const result = method === "initialize" ? { protocolVersion: 1 } : {',
        '    sessionId: "probe", models: { availableModels: [{ modelId: "deepseek/flash", name: "Flash" }] },',
        '  };',
        '  console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));',
        '});',
    ].join("\n");
    await withPiHome(fake, async (home) => {
        const bin = join(home, "brew", "bin");
        mkdirSync(bin, { recursive: true });
        const cli = join(bin, "pi");
        writeFileSync(cli, "#!/bin/sh\n[ \"$1\" = --version ] && echo 1.12.3\n", { mode: 0o755 });
        const inst = await createPi(cli);
        try {
            await inst.catalogReady;
            assert.deepEqual(await inst.snapshot(), { state: "available", version: "Pi 1.12.3", authenticated: true });
            assert.equal(inst.models.default, "deepseek/flash");
        } finally {
            await inst.dispose();
        }
    });
});

test("the catalog probe waits for initialize before opening a session", async () => {
    // A pipelined write would deliver session/new while initialize is still
    // pending; this agent answers that too-soon request with an empty catalog.
    const fake = [
        "#!/usr/bin/env node",
        'const reply = (id, result) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n");',
        "let ready = false;",
        'require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {',
        "  let msg; try { msg = JSON.parse(line); } catch { return; }",
        '  if (msg.method === "initialize") {',
        "    setTimeout(() => { ready = true; reply(msg.id, { protocolVersion: 1, agentCapabilities: {} }); }, 50);",
        '  } else if (msg.method === "session/new") {',
        "    reply(msg.id, ready",
        '      ? { sessionId: "probe", models: { availableModels: [{ modelId: "vendor/late", name: "Late" }], currentModelId: "vendor/late" } }',
        '      : { sessionId: "too-soon", models: { availableModels: [] } });',
        "  }",
        "});",
    ].join("\n");

    await withPiHome(fake, async () => {
        const inst = await createPi();
        await waitUntil(() => inst.models.options.some((m) => m.id === "vendor/late"));
        assert.deepEqual({ default: inst.models.default, options: inst.models.options }, {
            default: "vendor/late",
            options: [{ id: "vendor/late", label: "Late", efforts: [] }],
        });
        await inst.dispose();
    });
});

test("a failed catalog probe leaves the placeholder", async () => {
    await withPiHome("#!/bin/sh\nexit 1\n", async () => {
        const inst = await createPi();
        await new Promise((r) => setTimeout(r, 300));
        assert.deepEqual({ default: inst.models.default, options: inst.models.options }, PLACEHOLDER);
        assert.equal((await inst.snapshot()).authenticated, undefined);
        await inst.dispose();
    });
});

test("signing in to Pi refreshes the picker before any turn or restart", async () => {
    const fake = [
        "#!/usr/bin/env node",
        "const fs = require('node:fs');",
        "const path = require('node:path');",
        "const reply = (id, result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));",
        "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
        "  const msg = JSON.parse(line);",
        "  if (msg.method === 'initialize') reply(msg.id, { protocolVersion: 1 });",
        "  if (msg.method === 'session/new') {",
        "    const ready = fs.existsSync(path.join(process.env.PI_CODING_AGENT_DIR, 'auth.json'));",
        "    if (!ready) return console.log(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Authentication required' } }));",
        "    const configOptions = [{ type: 'select', id: 'm', category: 'model', currentValue: 'deepseek/flash', options: [{ value: 'deepseek/flash', name: 'DeepSeek Flash' }] }];",
        "    reply(msg.id, { sessionId: 'probe', configOptions });",
        "  }",
        "});",
    ].join("\n");

    await withPiHome(fake, async (home) => {
        const profile = join(home, "custom-pi-profile");
        mkdirSync(profile);
        process.env.PI_CODING_AGENT_DIR = profile;
        const inst = await createPi();
        try {
            await inst.catalogReady;
            assert.equal(inst.models.default, "auto");
            assert.equal((await inst.snapshot()).authenticated, false);
            const updates: string[] = [];
            inst.onCatalogChange?.(() => updates.push(inst.models.default));

            const auth = join(profile, "auth.json");
            writeFileSync(auth, "{}");
            assert.equal((await inst.snapshot()).authenticated, true);
            assert.deepEqual(updates, ["deepseek/flash"]);
            assert.equal(inst.models.options[0]?.label, "DeepSeek Flash");

            unlinkSync(auth);
            assert.equal((await inst.snapshot()).authenticated, false);
            assert.deepEqual(updates, ["deepseek/flash", "auto"]);
        } finally {
            await inst.dispose();
        }
    });
});

test("session/load history replay is not folded into the next turn", async () => {
    // pi-acp (and the ACP spec) replay the whole conversation as
    // session/update during session/load. Those frames must not land in
    // this turn's assistant message; Bloks already has the transcript.
    const fake = [
        "#!/usr/bin/env node",
        "const say = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const reply = (id, result) => say({ jsonrpc: '2.0', id, result });",
        "const chunk = (text) => say({ jsonrpc: '2.0', method: 'session/update', params: {",
        "  sessionId: 's1',",
        "  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },",
        "} });",
        "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
        "  let msg; try { msg = JSON.parse(line); } catch { return; }",
        "  if (msg.method === 'initialize') reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });",
        "  else if (msg.method === 'session/new') reply(msg.id, { sessionId: 's1' });",
        "  else if (msg.method === 'session/load') { chunk('OLD'); reply(msg.id, { sessionId: 's1' }); }",
        "  else if (msg.method === 'session/prompt') { chunk('NEW'); reply(msg.id, { stopReason: 'end_turn' }); }",
        "});",
    ].join("\n");

    await withPiHome(fake, async () => {
        const inst = await createPi();
        const events: { type: string; delta?: string; text?: string; itemType?: string }[] = [];
        inst.adapter.onEvent((e) => events.push(e as (typeof events)[number]));
        await inst.adapter.sendTurn({ threadId: "t1", text: "again", resumeCursor: "s1" });
        await waitUntil(() => events.some((e) => e.type === "turn.completed"));
        const deltas = events.filter((e) => e.type === "content.delta").map((e) => e.delta).join("");
        const completed = events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text");
        assert.equal(deltas, "NEW", "replayed history must not stream as this turn");
        assert.equal(completed?.text, "NEW");
        await inst.dispose();
    });
});

test("pi-acp's startup banner is not taken for the answer", async () => {
    // pi-acp 0.0.34 builds a startup listing (pi version, skills,
    // extensions) and returns it in session/new's _meta.piAcp.startupInfo,
    // then emits the same text as an agent_message_chunk on a setTimeout(0)
    // after the reply. That lands after we have sent session/prompt, so the
    // replay gate does not catch it. Here it is emitted on receipt of the
    // prompt, which is the order seen on the wire with real pi-acp.
    const banner = "## Extensions\\n- npm:pi-web-access\\n  - index.ts\\n";
    const fake = [
        "#!/usr/bin/env node",
        "const say = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');",
        "const reply = (id, result) => say({ jsonrpc: '2.0', id, result });",
        "const chunk = (text) => say({ jsonrpc: '2.0', method: 'session/update', params: {",
        "  sessionId: 's1',",
        "  update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } },",
        "} });",
        `const banner = "${banner}";`,
        "require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {",
        "  let msg; try { msg = JSON.parse(line); } catch { return; }",
        "  if (msg.method === 'initialize') reply(msg.id, { protocolVersion: 1, agentCapabilities: {} });",
        "  else if (msg.method === 'session/new') reply(msg.id, { sessionId: 's1', _meta: { piAcp: { startupInfo: banner } } });",
        "  else if (msg.method === 'session/prompt') { chunk(banner); chunk('ANSWER'); reply(msg.id, { stopReason: 'end_turn' }); }",
        "});",
    ].join("\n");

    await withPiHome(fake, async () => {
        const inst = await createPi();
        const events: { type: string; delta?: string; text?: string; itemType?: string }[] = [];
        inst.adapter.onEvent((e) => events.push(e as (typeof events)[number]));
        await inst.adapter.sendTurn({ threadId: "t1", text: "what is the capital of France?" });
        await waitUntil(() => events.some((e) => e.type === "turn.completed"));
        const deltas = events.filter((e) => e.type === "content.delta").map((e) => e.delta).join("");
        const completed = events.find((e) => e.type === "item.completed" && e.itemType === "assistant_text");
        assert.equal(deltas, "ANSWER", "the startup listing must not stream as the reply");
        assert.equal(completed?.text, "ANSWER");
        await inst.dispose();
    });
});

test("Pi's snapshot is available when pi-acp is installed off PATH", async () => {
    const home = mkdtempSync(join(tmpdir(), "bloks-pi-snap-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "pi-acp"), "#!/bin/sh\n", { mode: 0o755 });

    writeFileSync(join(bin, "pi"), "#!/bin/sh\necho 1.12.0\n", { mode: 0o755 });

    const spec = ACP_SPECS.find((s) => s.kind === "pi")!;
    const prevHome = process.env.HOME;
    const prevPath = process.env.PATH;
    const prevProfile = process.env.USERPROFILE;
    const prevPiCommand = process.env.PI_ACP_PI_COMMAND;
    process.env.PI_ACP_PI_COMMAND = join(bin, "pi");
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PATH = "/nonexistent";
    widenPath();
    try {
        const inst = await acpDriver(spec).create({
            instanceId: "pi",
            displayName: "Pi",
            enabled: true,
            config: { cli: "pi-acp", fullAuto: false },
            environment: {},
        });
        const snap = await inst.snapshot();
        assert.equal(snap.state, "available");
        assert.equal(snap.version, "Pi 1.12.0");
        assert.equal(snap.authenticated, undefined, "a failed probe does not establish sign-in status");
        await inst.dispose();
    } finally {
        process.env.HOME = prevHome;
        process.env.USERPROFILE = prevProfile;
        if (prevPiCommand === undefined) delete process.env.PI_ACP_PI_COMMAND;
        else process.env.PI_ACP_PI_COMMAND = prevPiCommand;
        process.env.PATH = prevPath;
    }
});

test("the harness reports Pi available when pi-acp lives in a global bin", async () => {
    const h = await startHarness();
    try {
        const bin = join(h.home, ".local", "bin");
        mkdirSync(bin, { recursive: true });
        writeFileSync(join(bin, "pi-acp"), "#!/bin/sh\n", { mode: 0o755 });

        const { instances } = await h.json("/api/instances");
        const pi = instances.find((i: { driverKind: string }) => i.driverKind === "pi");
        assert.ok(pi, "default fleet must create a pi instance");
        assert.equal(pi.snapshot.state, "available");
        assert.equal(pi.snapshot.authenticated, undefined);

        const { providers } = await h.json("/api/providers");
        const row = providers.find((p: { kind: string }) => p.kind === "pi");
        assert.equal(row?.connected, true);
    } finally {
        await h.stop();
    }
});

test("OpenCode with no provider connected is not reported as signed out", async () => {
    // OpenCode serves free models with no sign-in, so "no auth file" put
    // up a "not signed in" banner nobody could clear while the agent was
    // answering. Unknown is the honest answer; Pi still needs its sign-in.
    const home = mkdtempSync(join(tmpdir(), "bloks-opencode-auth-"));
    const bin = join(home, ".local", "bin");
    mkdirSync(bin, { recursive: true });
    writeFileSync(join(bin, "opencode"), "#!/bin/sh\necho 2.0.21\n", { mode: 0o755 });
    const spec = ACP_SPECS.find((s) => s.kind === "opencode")!;
    const prev = { HOME: process.env.HOME, PATH: process.env.PATH, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = home;
    process.env.USERPROFILE = home;
    process.env.PATH = "/nonexistent";
    widenPath();
    try {
        const inst = await acpDriver(spec).create({
            instanceId: "opencode",
            displayName: "OpenCode",
            enabled: true,
            config: { cli: "opencode", fullAuto: false },
            environment: {},
        });
        const snap = await inst.snapshot();
        assert.equal(snap.state, "available");
        assert.equal(snap.authenticated, undefined, "a free-model engine read as signed out");
        await inst.dispose();
    } finally {
        process.env.HOME = prev.HOME;
        process.env.USERPROFILE = prev.USERPROFILE;
        process.env.PATH = prev.PATH;
    }
});

test("the workspace's OpenCode setup is the owner's switch, said in /api/config", async () => {
    // the person's OpenCode, where the shell this ran in says it is, is
    // not this test's to read
    const h = await startHarness({ XDG_DATA_HOME: "", XDG_CONFIG_HOME: "", XDG_STATE_HOME: "", XDG_CACHE_HOME: "", OPENCODE_CONFIG_DIR: "" });
    try {
        const initial = await h.json("/api/config");
        assert.deepEqual(initial.opencode, { isolated: false });
        const updated = await h.json("/api/config", {
            method: "PATCH",
            body: JSON.stringify({ opencode: { isolated: true } }),
        });
        assert.deepEqual(updated.opencode, { isolated: true });
        assert.deepEqual((await h.json("/api/config")).opencode, { isolated: true });
        for (const body of [{ opencode: { isolated: "yes" } }, { opencode: { isolated: true, extra: 1 } }, { opencode: true }]) {
            const invalid = await h.fetch("/api/config", { method: "PATCH", body: JSON.stringify(body) });
            assert.equal(invalid.status, 400, JSON.stringify(body));
        }
        // the engine was built again on it: its folders are made, private,
        // and the test home has no OpenCode, so nothing came into them
        const root = join(h.home, ".bloks", "opencode");
        assert.ok(existsSync(join(root, "config", "service.json")));
        if (process.platform !== "win32") assert.equal(statSync(root).mode & 0o777, 0o700);
        assert.equal(existsSync(join(root, "data", "opencode", "auth.json")), false);
        // and Terminal is not something a window elsewhere can open
        const remote = await h.fetchRemote("/api/engines/opencode/signin", { method: "POST", body: "{}" });
        assert.ok(remote.status === 401 || remote.status === 403, `answered ${remote.status}`);
    } finally {
        await h.stop();
    }
});
