// What an agent may do with a credential of its own, and what it may not.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  AgentTokens,
  CLI_FROM_ENV,
  NEVER,
  RULES,
  TOKEN_TTL_MS,
  TURN_BUDGET,
  allows,
  capabilities,
  cliBriefing,
  cliMovedNote,
  matches,
  runsAProcess,
  secretHint,
  keptBackRefusal,
} from "../server/agent-cli.ts";

const ME = "bot-me";
const SOMEONE_ELSE = "bot-other";

describe("the shape of a rule", () => {
  test(":me is this agent and nobody else", () => {
    assert.equal(matches("/api/bots/:me/memory", `/api/bots/${ME}/memory`, ME), true);
    assert.equal(matches("/api/bots/:me/memory", `/api/bots/${SOMEONE_ELSE}/memory`, ME), false);
  });

  test(":id is anyone, but still one path part", () => {
    assert.equal(matches("/api/bots/:id/messages", `/api/bots/${SOMEONE_ELSE}/messages`, ME), true);
    assert.equal(matches("/api/bots/:id/messages", "/api/bots/a/b/messages", ME), false);
    assert.equal(matches("/api/bots/:id/messages", "/api/bots//messages", ME), false);
  });

  test("a longer path is not the same path", () => {
    assert.equal(matches("/api/bots", "/api/bots/x", ME), false);
    assert.equal(matches("/api/bots/:id/messages", "/api/bots/x", ME), false);
  });
});

describe("what an agent can do", () => {
  test("it can ask who it is, which is the command line's own route", () => {
    // the guard runs before any route does, so a route nobody listed is
    // a route nobody reaches, however special it is
    assert.equal(allows(ME, "GET", "/api/agent/whoami").ok, true);
  });

  test("the things the job was posted for", () => {
    // hire a teammate, open a room, file a routine, put work on the board
    assert.equal(allows(ME, "POST", "/api/bots").ok, true);
    assert.equal(allows(ME, "POST", "/api/bloks").ok, true);
    assert.equal(allows(ME, "POST", "/api/routines").ok, true);
    assert.equal(allows(ME, "POST", "/api/jobs").ok, true);
    assert.equal(allows(ME, "POST", `/api/bots/${SOMEONE_ELSE}/messages`).ok, true);
  });

  test("its own memory, and nobody else's", () => {
    assert.equal(allows(ME, "GET", `/api/bots/${ME}/memory`).ok, true);
    assert.equal(allows(ME, "PUT", `/api/bots/${ME}/memory`).ok, true);
    const refused = allows(ME, "GET", `/api/bots/${SOMEONE_ELSE}/memory`);
    assert.equal(refused.ok, false);
    assert.match(refused.reason ?? "", /only read and write its own/);
  });

  test("it shares a file into its own files, and nobody else's", () => {
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/artifacts?name=clip.mp4`).ok, true);
    assert.equal(allows(ME, "GET", `/api/bots/${ME}/artifacts`).ok, true);
    const refused = allows(ME, "POST", `/api/bots/${SOMEONE_ELSE}/artifacts`);
    assert.equal(refused.ok, false);
    assert.match(refused.reason ?? "", /only read and write its own/);
    // resolving a path is the person's viewer asking, not an agent probing the disk
    assert.equal(allows(ME, "GET", "/api/artifacts/resolve?path=/etc/hosts").ok, false);
    // nor does it read a file's bytes by name, its own or another's
    assert.equal(allows(ME, "GET", `/api/bots/${SOMEONE_ELSE}/artifacts/q3.pdf`).ok, false);
  });

  test("it can ask for a secret for itself, and for nobody else", () => {
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/secrets`).ok, true);
    assert.equal(allows(ME, "POST", `/api/bots/${SOMEONE_ELSE}/secrets`).ok, false);
    // asking is all: the saved values stay out of reach
    assert.equal(allows(ME, "GET", `/api/bots/${ME}/secrets`).ok, false);
  });

  test("it lists and withdraws its own questions, never another's, and never answers one", () => {
    assert.equal(allows(ME, "GET", `/api/bots/${ME}/questions`).ok, true);
    assert.equal(allows(ME, "DELETE", `/api/bots/${ME}/questions/card-1`).ok, true);
    assert.equal(allows(ME, "GET", `/api/bots/${SOMEONE_ELSE}/questions`).ok, false);
    assert.equal(allows(ME, "DELETE", `/api/bots/${SOMEONE_ELSE}/questions/card-1`).ok, false);
    // the person's answer stays the person's
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/respond`).ok, false);
  });

  test("its own settings, and nobody else's", () => {
    assert.equal(allows(ME, "PATCH", `/api/bots/${ME}`).ok, true);
    // another agent's record is reachable only to file it into a section;
    // the route refuses every other field (test/agent-sections.test.ts)
    assert.equal(allows(ME, "PATCH", `/api/bots/${SOMEONE_ELSE}`).ok, true);
    assert.equal(allows(ME, "DELETE", `/api/bots/${SOMEONE_ELSE}`).ok, false);
    assert.equal(allows(ME, "PUT", `/api/bots/${SOMEONE_ELSE}/memory`).ok, false);
  });

  test("the sidebar's arrangement is read freely, and its headings stay the person's", () => {
    // pins and places ride on PATCH /api/bots/:id and the room's own route,
    // which narrow them themselves (test/agent-sections.test.ts)
    assert.equal(allows(ME, "GET", "/api/sidebar").ok, true);
    assert.equal(allows(ME, "PUT", "/api/sidebar/sections").ok, false);
  });

  test("how much every agent may do without asking is never an agent's to set", () => {
    assert.equal(allows(ME, "PUT", "/api/approvals").ok, false);
    assert.equal(allows(ME, "GET", "/api/approvals").ok, false);
  });

  test("renaming and closing its own conversations, and nobody else's", () => {
    assert.equal(allows(ME, "PATCH", `/api/bots/${ME}/tasks/lane-1`).ok, true);
    assert.equal(allows(ME, "PATCH", `/api/bots/${SOMEONE_ELSE}/tasks/lane-1`).ok, false);
    // closing its own (the route narrows it to the one it is in)
    assert.equal(allows(ME, "DELETE", `/api/bots/${ME}/tasks/lane-1`).ok, true);
    assert.equal(allows(ME, "DELETE", `/api/bots/${SOMEONE_ELSE}/tasks/lane-1`).ok, false);
    // opening and switching lanes stay the person's
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/tasks`).ok, false);
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/tasks/lane-1/activate`).ok, false);
  });

  test("rewinding a conversation and redoing a message are the person's alone", () => {
    // an agent that could take back what it was asked, or rewrite it and
    // run again, would be editing its own instructions
    assert.equal(allows(ME, "POST", "/api/threads/lane-1/rewind").ok, false);
    assert.equal(allows(ME, "GET", "/api/threads/lane-1/messages/m-1/redo").ok, false);
    assert.equal(allows(ME, "POST", "/api/threads/lane-1/messages/m-1/redo").ok, false);
  });

  test("a query string does not smuggle anything past the rules", () => {
    assert.equal(allows(ME, "GET", "/api/bots?messages=0").ok, true);
    assert.equal(allows(ME, "GET", "/api/config?x=/api/bots").ok, false);
  });

  test("a trailing slash is the same path", () => {
    assert.equal(allows(ME, "GET", "/api/bots/").ok, true);
    assert.equal(allows(ME, "GET", "/api/config/").ok, false);
  });
});

describe("what an agent cannot do", () => {
  test("nothing that holds a key, a device or the record", () => {
    // the point of the credential being narrower than the person's: a
    // prompt is an input, and what steers an agent should not reach these
    for (const path of NEVER) {
      for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
        const verdict = allows(ME, method, path);
        assert.equal(verdict.ok, false, `${method} ${path} should be shut`);
        assert.match(verdict.reason ?? "", /not something an agent can reach/);
      }
      assert.equal(allows(ME, "GET", `${path}/anything/at/all`).ok, false);
    }
  });

  test("it cannot delete an agent, its own or anyone's", () => {
    assert.equal(allows(ME, "DELETE", `/api/bots/${ME}`).ok, false);
    assert.equal(allows(ME, "DELETE", `/api/bots/${SOMEONE_ELSE}`).ok, false);
  });

  test("it cannot open a shell or read another agent's terminal", () => {
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/terminal`).ok, false);
    assert.equal(allows(ME, "GET", `/api/bots/${SOMEONE_ELSE}/terminal/stream`).ok, false);
    // nor the person's tabs, its own agent's included: only its own tabs,
    // through routes that list and reach nothing else (GitHub 522)
    assert.equal(allows(ME, "GET", `/api/bots/${ME}/terminals`).ok, false);
    assert.equal(allows(ME, "POST", `/api/bots/${ME}/terminals/abc/input`).ok, false);
    assert.equal(allows(ME, "GET", "/api/agent/terminals").ok, true);
    assert.equal(allows(ME, "POST", "/api/agent/terminals").ok, true);
    assert.equal(allows(ME, "GET", "/api/agent/terminals/abc").ok, true);
    assert.equal(allows(ME, "DELETE", "/api/agent/terminals/abc").ok, true);
    assert.equal(allows(ME, "POST", "/api/agent/terminals/abc/input").ok, false, "it never types into a tab, even its own");
    assert.equal(allows(ME, "POST", "/api/agent/dock").ok, true);
  });

  test("a refusal says what would have worked instead", () => {
    // the caller is a model, and "no" with no direction is a turn spent
    // trying the same thing five more ways
    const wrongVerb = allows(ME, "DELETE", "/api/jobs");
    assert.equal(wrongVerb.ok, false);
    assert.match(wrongVerb.reason ?? "", /allows GET, POST for an agent, not DELETE/);

    const unknown = allows(ME, "GET", "/api/nonsense");
    assert.match(unknown.reason ?? "", /not on the list of things an agent can do/);
  });

  test("every rule is one of the methods the guard understands", () => {
    const inEveryRoom = () => true;
    for (const rule of RULES) {
      assert.ok(["GET", "POST", "PUT", "PATCH", "DELETE"].includes(rule.method), rule.path);
      assert.ok(rule.why.length > 5, `${rule.path} should say what it is for`);
      assert.equal(allows(ME, rule.method, rule.path.replace(/:me|:id|:room/g, ME), inEveryRoom).ok, true);
    }
  });
});

// An agent has a credential for its own turn, and until now that
// credential reached every room in the workspace. Which rooms an agent is
// in is the difference between a colleague and a broadcaster.
describe("reading one skill", () => {
  test("an agent can read a skill it was told the name of", () => {
    // the other half of keeping long skills out of the prompt: naming one
    // without a way to fetch it would be losing the instruction
    assert.equal(allows(ME, "GET", "/api/skills/release-notes").ok, true);
    assert.equal(allows(ME, "GET", "/api/skills").ok, true);
  });

  test("reading is not writing", () => {
    assert.equal(allows(ME, "DELETE", "/api/skills/release-notes").ok, false);
    assert.equal(allows(ME, "POST", "/api/skills").ok, false);
  });

  test("its versions are read freely, and a change is only ever asked for", () => {
    assert.equal(allows(ME, "GET", "/api/skills/release-notes/history").ok, true);
    assert.equal(allows(ME, "GET", "/api/skills/release-notes/history/3").ok, true);
    assert.equal(allows(ME, "GET", "/api/skills/release-notes/diff?from=2&to=3").ok, true);
    assert.equal(allows(ME, "POST", "/api/skills/release-notes/revisions").ok, true);
    // editing, restoring, making a built-in its own and keeping a
    // suggestion are the person's (the routes refuse an agent as well)
    assert.equal(allows(ME, "PUT", "/api/skills/release-notes").ok, false);
    assert.equal(allows(ME, "POST", "/api/skills/release-notes/restore").ok, false);
    assert.equal(allows(ME, "POST", "/api/skills/daily-brief/fork").ok, false);
    assert.equal(allows(ME, "POST", "/api/skills/proposals/p-1").ok, false);
    assert.equal(allows(ME, "DELETE", "/api/skills/proposals/p-1").ok, false);
    assert.equal(allows(ME, "DELETE", "/api/skills/release-notes/history").ok, false);
  });
});

describe("the rooms an agent is in", () => {
  const inRoom = (id: string) => id === "room-mine";

  test("it can speak in a room it is in", () => {
    assert.equal(allows(ME, "POST", "/api/bloks/room-mine/messages", inRoom).ok, true);
    assert.equal(allows(ME, "PATCH", "/api/bloks/room-mine", inRoom).ok, true);
  });

  test("it cannot speak in a room it is not in", () => {
    const verdict = allows(ME, "POST", "/api/bloks/room-theirs/messages", inRoom);
    assert.equal(verdict.ok, false);
    assert.match(verdict.reason ?? "", /only speak in and change the rooms it is in/);
  });

  test("the refusal says it is about membership, not about the route", () => {
    // an agent told "that is not allowed" tries another route; an agent
    // told which room it is in asks to be added instead
    const verdict = allows(ME, "PATCH", "/api/bloks/room-theirs", inRoom);
    assert.doesNotMatch(verdict.reason ?? "", /not on the list/);
  });

  test("with no rooms at all, nothing about a room is reachable", () => {
    assert.equal(allows(ME, "POST", "/api/bloks/anything/messages").ok, false);
    // and the list of rooms itself still is, because knowing who is here
    // is how an agent addresses somebody by name
    assert.equal(allows(ME, "GET", "/api/bloks").ok, true);
  });

  test("a room it is in is still not a room it may delete", () => {
    const verdict = allows(ME, "DELETE", "/api/bloks/room-mine", inRoom);
    assert.equal(verdict.ok, false);
  });
});

describe("the credential itself", () => {
  test("it names one agent and one turn", () => {
    const tokens = new AgentTokens();
    const minted = tokens.mint(ME, "task-1", 1_000);
    assert.match(minted.token, /^blk_/);
    const who = tokens.identify(minted.token, 2_000);
    assert.equal(who?.botId, ME);
    assert.equal(who?.taskId, "task-1");
  });

  test("two mints are two different credentials", () => {
    const tokens = new AgentTokens();
    const a = tokens.mint(ME, "task-1", 1);
    const b = tokens.mint(ME, "task-1", 1);
    assert.notEqual(a.token, b.token);
    assert.ok(a.token.length > 30, "a guessable credential is not a credential");
  });

  test("it stops working when the turn does", () => {
    const tokens = new AgentTokens();
    const minted = tokens.mint(ME, "task-1", 1_000);
    const other = tokens.mint(SOMEONE_ELSE, "task-2", 1_000);
    tokens.revokeTask("task-1");
    assert.equal(tokens.identify(minted.token, 1_100), null);
    assert.ok(tokens.identify(other.token, 1_100), "somebody else's turn is not affected");
  });

  test("it expires even if nobody revokes it", () => {
    const tokens = new AgentTokens();
    const minted = tokens.mint(ME, "task-1", 1_000);
    assert.ok(tokens.identify(minted.token, 1_000 + TOKEN_TTL_MS - 1));
    assert.equal(tokens.identify(minted.token, 1_000 + TOKEN_TTL_MS), null);
  });

  test("a turn still running keeps its credential past the hour, and loses it when it ends", () => {
    // An hour of comparing quotes in a browser is ordinary work; a
    // credential that died at sixty minutes meant the result was never
    // delivered. The turn ending is the real limit.
    const tokens = new AgentTokens();
    const running = new Set(["task-1"]);
    const alive = (taskId: string) => running.has(taskId);
    const minted = tokens.mint(ME, "task-1", 1_000);
    const later = 1_000 + TOKEN_TTL_MS * 3;
    assert.ok(tokens.identify(minted.token, later, alive), "a running turn was locked out after an hour");
    // the sweep leaves it alone too
    tokens.sweep(later + TOKEN_TTL_MS * 2, alive);
    assert.ok(tokens.identify(minted.token, later + TOKEN_TTL_MS * 2, alive));
    // the turn ends: gone at once, however recently it was renewed
    running.delete("task-1");
    tokens.revokeTask("task-1");
    assert.equal(tokens.identify(minted.token, later + TOKEN_TTL_MS * 2, alive), null);
  });

  test("a turn that is not running gets no renewal, so a stray credential still expires", () => {
    const tokens = new AgentTokens();
    const alive = () => false;
    const minted = tokens.mint(ME, "task-1", 1_000);
    tokens.sweep(1_000 + TOKEN_TTL_MS, alive);
    assert.equal(tokens.identify(minted.token, 1_000 + TOKEN_TTL_MS, alive), null);
  });

  test("a deleted agent's credentials go with it", () => {
    const tokens = new AgentTokens();
    const mine = tokens.mint(ME, "task-1", 1);
    const theirs = tokens.mint(SOMEONE_ELSE, "task-2", 1);
    tokens.revokeBot(ME);
    assert.equal(tokens.identify(mine.token, 2), null);
    assert.ok(tokens.identify(theirs.token, 2));
  });

  test("nothing and nonsense are nobody", () => {
    const tokens = new AgentTokens();
    for (const bad of [null, undefined, "", "blk_made-up", "Bearer x"]) {
      assert.equal(tokens.identify(bad, Date.now()), null);
    }
  });

  test("a turn can only change so much, so two agents cannot loop", () => {
    // reading is free; the budget is about an agent messaging an agent
    // that messages back, which without a ceiling runs until the money
    // does
    const tokens = new AgentTokens();
    const minted = tokens.mint(ME, "task-1", 1);
    for (let i = 0; i < TURN_BUDGET; i++) {
      assert.equal(tokens.spend(minted), true, `change ${i + 1} should be allowed`);
    }
    assert.equal(tokens.spend(minted), false, "the budget should run out");
    assert.ok(tokens.identify(minted.token, 2), "the credential still identifies it, it just cannot spend");

    // and the next turn starts fresh
    const next = tokens.mint(ME, "task-2", 1);
    assert.equal(tokens.spend(next), true);
  });

  test("past the twelve, one direct message is kept back, and only one", () => {
    // an agent that spent its twelve on the work must still be able to
    // say what it did; the thirteenth is that message and nothing else
    const tokens = new AgentTokens();
    const minted = tokens.mint(ME, "task-1", 1);
    assert.throws(() => tokens.claimReport(minted, "early", 2), (e: any) => e.status === 429, "not while general changes remain");
    for (let i = 0; i < TURN_BUDGET; i++) assert.equal(tokens.spend(minted), true);
    assert.equal(tokens.spend(minted), false, "no thirteenth general change");
    const claim = tokens.claimReport(minted, "report", 2);
    assert.equal(minted.report, claim);
    assert.throws(() => tokens.claimReport(minted, "another", 2), (e: any) => e.status === 429, "the kept-back slot is one message");
  });

  test("a message refused after the kept-back one says which state that one is in, and that nothing went (GitHub 369)", () => {
    const base = { identity: "x", response: { status: 202, body: {} } };
    const accepted = keptBackRefusal({ ...base, dispatched: true, accepted: true });
    assert.match(accepted, /message was accepted\. This different message was not sent/);
    assert.match(accepted, /same words and destination/);
    assert.match(keptBackRefusal({ ...base, dispatched: true, accepted: false }), /may have been accepted\. This different message was not sent/);
    assert.match(keptBackRefusal({ ...base, dispatched: false, accepted: false }), /still being submitted\. This different message was not sent/);
    for (const said of [accepted, keptBackRefusal({ ...base, dispatched: false, accepted: false })]) assert.doesNotMatch(said, /occupied|[\u2013\u2014]/);
  });

  test("expired credentials do not pile up", () => {
    const tokens = new AgentTokens();
    tokens.mint(ME, "a", 0);
    tokens.mint(ME, "b", 0);
    assert.equal(tokens.size, 2);
    tokens.sweep(TOKEN_TTL_MS + 1);
    assert.equal(tokens.size, 0);
  });
});

describe("who gets a credential at all", () => {
  test("only an engine that runs a process, because that is how it is handed over", () => {
    for (const kind of ["claudeAgent", "codex", "antigravity", "opencode", "grokCli", "pi"]) {
      assert.equal(runsAProcess(kind), true, kind);
    }
    // an HTTP engine has nowhere to put it and no shell to spend it from
    for (const kind of ["openaiCompat", "boxAgent", "somethingNew"]) {
      assert.equal(runsAProcess(kind), false, kind);
    }
  });
});

describe("what the agent is told", () => {
  test("short, and it names the command", () => {
    const briefing = cliBriefing('node "/opt/bloks/bin/bloks.mjs"');
    assert.match(briefing, /\/opt\/bloks\/bin\/bloks\.mjs/);
    assert.match(briefing, /help/);
    assert.ok(briefing.length < 500, "a paragraph in every prompt competes with the request");
  });

  test("how to ask for a key is the way this engine actually has (#172)", () => {
    const command = 'node "$BLOKS_CLI"';
    assert.match(secretHint("tool", command) ?? "", /request_secret tool/);
    // an engine without the tool is not sent looking for it
    const cli = secretHint("cli", command) ?? "";
    assert.doesNotMatch(cli, /request_secret/);
    assert.ok(cli.includes(`${command} secret "`), cli);
    assert.equal(secretHint(null, command), null);
  });

  test("what it can do is the rules, not a second list to keep in step", () => {
    assert.deepEqual(capabilities(), RULES.map((rule) => rule.why));
  });
});

// GitHub 336: an engine that kept the turn's environment from its shell
// left BLOKS_CLI empty, and `node ""` runs nothing and exits 0, so every
// command an agent ran read as having worked. Run here in a real shell.
describe("a shell without the CLI's environment says so", { skip: process.platform === "win32" }, () => {
  const bloksCli = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));
  const shells = ["/bin/sh", "/bin/bash", "/bin/zsh"].filter((shell) => existsSync(shell));
  // a throwaway data folder, so the CLI never reads a real workspace's port
  const run = (shell: string, env: Record<string, string>) => {
    const home = mkdtempSync(join(tmpdir(), "bloks-cli-env-"));
    try {
      return spawnSync(shell, ["-c", `${CLI_FROM_ENV} whoami`], {
        env: { PATH: process.env.PATH ?? "", HOME: home, BLOKS_DATA_DIR: home, BLOKS_URL: "http://127.0.0.1:9", ...env },
        input: "",
        encoding: "utf8",
        timeout: 20_000,
      });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };

  test("the command stops with a sentence when BLOKS_CLI is missing or empty", () => {
    assert.ok(shells.length > 0);
    for (const shell of shells) {
      for (const env of [{}, { BLOKS_CLI: "" }] as Record<string, string>[]) {
        const ran = run(shell, env);
        assert.notEqual(ran.status, 0, `${shell} ${JSON.stringify(env)} exited ${ran.status}`);
        assert.match(ran.stderr, /BLOKS_CLI: not set in this shell/, shell);
        assert.equal(ran.stdout, "", "nothing that reads as an answer");
      }
    }
  });

  test("the CLI itself names a missing BLOKS_TOKEN, exits non-zero, and prints no value", () => {
    for (const shell of shells) {
      const ran = run(shell, { BLOKS_CLI: bloksCli });
      assert.equal(ran.status, 1, `${shell}: ${ran.stderr}`);
      const said = JSON.parse(ran.stdout);
      assert.deepEqual(Object.keys(said), ["error"]);
      assert.match(said.error, /BLOKS_TOKEN is not set/);
      assert.doesNotMatch(ran.stdout, /127\.0\.0\.1|bloks\.mjs/, "neither the address nor the path is printed");
    }
  });

  test("a lane told the command without the guard is told the guarded one, and that nothing moved", () => {
    const note = cliMovedNote(CLI_FROM_ENV, 'node "$BLOKS_CLI"');
    assert.ok(note.includes(`\`${CLI_FROM_ENV}\``), note);
    assert.doesNotMatch(note, /has moved/);
    assert.match(note, /stops with an error/);
    // a written-out path is still a move
    assert.match(cliMovedNote(CLI_FROM_ENV, 'node "/old/bin/bloks.mjs"'), /^\(Bloks has moved/);
  });
});

// `unask` takes one id, and says so before it asks the workspace anything.
test("unask without an id says what it needs", () => {
  const home = mkdtempSync(join(tmpdir(), "bloks-cli-unask-"));
  try {
    const ran = spawnSync(process.execPath, [fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url)), "unask"], {
      env: { HOME: home, BLOKS_DATA_DIR: home, BLOKS_URL: "http://127.0.0.1:9", BLOKS_TOKEN: "fixture-token" },
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(ran.status, 1, ran.stderr);
    assert.deepEqual(JSON.parse(ran.stdout), { error: "unask needs one question id, from `questions`" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
