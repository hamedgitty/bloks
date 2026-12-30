// Installing an engine, and signing in to it, from the app.
//
// Setup used to be a command to copy into Terminal. That is where most
// first runs went wrong: `npm i -g` on a stock Mac writes to a folder the
// user does not own and fails with EACCES, a Mac without Node has no npm
// at all, and a CLI that installed fine still answers nothing until it is
// signed in. Each of those read as "Bloks is broken" rather than as one
// step left to do.
//
// So the app runs the install itself, into the user's own ~/.local (no
// admin password, nothing to chmod), through their login shell so it sees
// the same node and PATH their Terminal does. What fails is translated
// into the one thing to do next. Signing in stays in Terminal, because
// every engine's login is its own interactive flow, but the app opens that
// Terminal with the command already running.
import { spawn } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { constants as os, homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { installCommand, windowsUpdateCommand } from "./engine-commands.ts";
import { ENGINE_PACKAGES, homebrewPi } from "./engine-updates.ts";
import { resolveOnPath, widenPath } from "./path.ts";
import { shellFor } from "./terminal.ts";

export interface EngineSetup {
  /** What runs, shown to the person before and after, so nothing about
   * it is hidden. A POSIX shell script. */
  install: string;
  /** The command that signs in, run in Terminal. Absent when the engine
   * signs in on first use or with a key in Settings. */
  signIn?: string;
}

// npm into the user's own prefix: ~/.local/bin is already where path.ts
// looks, and nothing under ~/.local needs sudo.
const npmUser = (packages: string) =>
  [
    'command -v npm >/dev/null 2>&1 || { echo "BLOKS_NEEDS_NODE"; exit 3; }',
    `npm install -g --prefix "$HOME/.local" ${packages}`,
  ].join("\n");

export const ENGINE_SETUP: Record<string, EngineSetup> = {
  // the native installer: no Node needed, lands in ~/.local/bin
  claudeAgent: { install: "curl -fsSL https://claude.ai/install.sh | bash", signIn: "claude" },
  codex: { install: npmUser("@openai/codex"), signIn: "codex login" },
  geminiCli: { install: npmUser("@google/gemini-cli"), signIn: "gemini" },
  opencode: { install: npmUser("opencode-ai"), signIn: "opencode auth login" },
  omp: { install: installCommand("omp")!, signIn: "omp login" },
  pi: { install: npmUser("--ignore-scripts @earendil-works/pi-coding-agent pi-acp"), signIn: "pi-acp --terminal-login" },
  antigravity: { install: "curl -fsSL https://antigravity.google/cli/install.sh | bash" },
  grokCli: { install: "curl -fsSL https://x.ai/cli/install.sh | bash" },
  // Cursor's own installer, which writes cursor-agent into ~/.local/bin
  cursor: { install: "curl https://cursor.com/install -fsS | bash", signIn: "cursor-agent login" },
  cline: { install: npmUser("cline"), signIn: "cline auth" },
  commandcode: { install: npmUser("command-code"), signIn: "command-code login" },
  // Devin's installer writes devin into ~/.local/bin, then starts its
  // login wizard, which exits 1 without a terminal: the binary decides.
  // The app does not run installs on Windows, so there this is only the
  // command shown: Devin's PowerShell installer, not the bash one.
  devin: {
    install:
      process.platform === "win32"
        ? "irm https://static.devin.ai/cli/setup.ps1 | iex"
        : 'curl -fsSL https://cli.devin.ai/install.sh | bash || [ -x "$HOME/.local/bin/devin" ]',
    signIn: "devin auth login",
  },
};

/** What a window on this computer is told it can set up. On Windows the
 * app runs none of it (the scripts are POSIX shell), so `runs` is false,
 * and each engine's line is the one its maker gives for PowerShell, to
 * copy: install, and update where the engine does not update itself
 * (server/engine-commands.ts). Elsewhere the buttons run ENGINE_SETUP and
 * ENGINE_PACKAGES, and the lines shown are theirs. */
export function engineSetupView(platform: string = process.platform): {
  setup: Record<string, EngineSetup>;
  runs: boolean;
  updates: Record<string, string>;
} {
  if (platform !== "win32") return { setup: ENGINE_SETUP, runs: true, updates: {} };
  const setup: Record<string, EngineSetup> = {};
  const updates: Record<string, string> = {};
  for (const [kind, entry] of Object.entries(ENGINE_SETUP)) {
    setup[kind] = { ...entry, install: installCommand(kind, platform) ?? entry.install };
  }
  for (const kind of ["opencode", ...Object.keys(ENGINE_SETUP)]) {
    const update = windowsUpdateCommand(kind);
    if (update) updates[kind] = update;
  }
  return { setup, runs: false, updates };
}

/** Long enough for a slow download, short enough that a hung installer
 * does not hold the button forever. */
const INSTALL_TIMEOUT_MS = 5 * 60_000;
const LOG_TAIL = 4_000;

export interface InstallResult {
  ok: boolean;
  /** One plain sentence for the person when it did not work. */
  problem?: string;
  /** The end of what the installer printed, for the curious and for bug
   * reports. Never contains anything the person did not already have. */
  log: string;
  /** It failed because the account Bloks runs as may not write where the
   * engine lives, which another place to put it would fix. */
  denied?: boolean;
}

/** How the engines' updaters and npm say a folder is not theirs to write.
 * Claude Code has words of its own for it, and changes them. */
const DENIED = /EACCES|EPERM|permission denied|insufficient permissions|no permission/i;

/** Whether an engine is installed where this account may not write, asked
 * of the folder itself: what an updater says about it is worded anew from
 * one version to the next. */
function installedByOthers(command: string): boolean {
  const found = resolveOnPath(command);
  if (!found) return false;
  try {
    accessSync(dirname(realpathSync(found)), constants.W_OK);
    return false;
  } catch {
    return true;
  }
}

/** What a failed install printed, as the step that would fix it. */
export function explainInstallFailure(log: string, code: number | null): string {
  if (log.includes("BLOKS_NEEDS_NODE") || /npm: command not found|command not found: npm/.test(log)) {
    return "This one installs with npm, which comes with Node.js. Install Node from nodejs.org, then try again.";
  }
  if (DENIED.test(log)) {
    return "The installer was not allowed to write where it wanted to. Try again; if it keeps happening, the log below says which folder.";
  }
  if (/Could not resolve host|ENOTFOUND|getaddrinfo|network is unreachable|timed out/i.test(log)) {
    return "The download did not get through. Check the internet connection and try again.";
  }
  if (/curl: \(22\)|404/.test(log)) {
    return "The installer's download address did not answer. Try again later, or install it from the engine's own site.";
  }
  if (code === null) return "The installer took too long and was stopped. Try again.";
  return `The installer stopped with an error (exit ${code}). The log below has the details.`;
}

/** The person's own shell, as a login shell, so the install sees what
 * their Terminal sees: nvm's node, brew's npm, their PATH. The terminal
 * panel already knows how to pick one, and its fallback matters here: a
 * server started without SHELL (a systemd unit, a container) is common on
 * Linux, where /bin/zsh is usually not installed, and spawning a shell
 * that is not there read as every install failing with exit 1. */
function loginShell(): string {
  return shellFor(process.platform, process.env);
}

export function installEngine(kind: string): Promise<InstallResult> {
  const setup = ENGINE_SETUP[kind];
  if (!setup) return Promise.resolve({ ok: false, problem: "Bloks does not know how to install that one.", log: "" });
  return runSetupScript(setup.install);
}

/** Run one install or update script through the login shell, and say how
 * it went in terms of what to do next. */
export function runSetupScript(script: string): Promise<InstallResult> {
  if (process.platform === "win32") {
    return Promise.resolve({
      ok: false,
      problem: "Installing from the app works on macOS and Linux. On Windows, run the command below in PowerShell.",
      log: "",
    });
  }
  return new Promise((resolve) => {
    let log = "";
    const child = spawn(loginShell(), ["-lc", script], {
      env: { ...process.env, CI: "1", NONINTERACTIVE: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const keep = (chunk: Buffer) => {
      log = (log + chunk.toString()).slice(-LOG_TAIL * 4);
    };
    child.stdout.on("data", keep);
    child.stderr.on("data", keep);
    let tookTooLong = false;
    const timer = setTimeout(() => {
      tookTooLong = true;
      child.kill("SIGTERM");
    }, INSTALL_TIMEOUT_MS);
    const done = (code: number | null) => {
      clearTimeout(timer);
      // a first install can create ~/.local/bin, which PATH did not have
      widenPath();
      const tail = log.slice(-LOG_TAIL).replace(/BLOKS_NEEDS_NODE\n?/g, "");
      resolve(code === 0 ? { ok: true, log: tail } : { ok: false, problem: explainInstallFailure(log, code), log: tail, ...(DENIED.test(log) ? { denied: true } : {}) });
    };
    child.on("error", () => done(1));
    // one that crashed was ended by a signal too, and saying it took too
    // long sent people to try the same thing again; the number is the one
    // a shell gives it
    child.on("close", (code, signal) => done(tookTooLong ? null : signal ? 128 + os.signals[signal] : code));
  });
}

/**
 * Update an engine where it lives, or, where that is not this account's
 * to write, as a copy of its own in ~/.local.
 *
 * An engine installed by root (a server's image, `sudo npm install -g`)
 * cannot be updated by the account Bloks runs as, and the updater only
 * says so and stops. On a machine nobody sits at, with no sudo to try,
 * that was the end of it. So the engine is installed the way the Install
 * button does it, into the person's own folder, which needs nobody's
 * leave.
 *
 * `path` in the answer is where the new copy is when PATH still finds the
 * old one first, for the caller to start the engine from: without it the
 * update would work and change nothing. A path the person chose
 * themselves is theirs, and is never replaced.
 */
export async function updateEngine(
  kind: string,
  o: { command: string; path?: string | null; home?: string },
): Promise<InstallResult & { path?: string }> {
  if (kind === "pi" && homebrewPi(o.path)) {
    return { ok: false, problem: "This copy of Pi is managed by Homebrew. Run brew upgrade pi-coding-agent.", log: "" };
  }
  const known = ENGINE_PACKAGES[kind];
  if (!known) return { ok: false, problem: "Bloks does not know how to update that one.", log: "" };
  const own = join(o.home ?? homedir(), ".local", "bin", o.command);
  // already on a copy put there by an earlier update: that is the one to
  // replace, not whichever PATH finds
  if (o.path === own && ENGINE_SETUP[kind]) return installEngine(kind);
  const inPlace = await runSetupScript(known.update);
  if (inPlace.ok || !ENGINE_SETUP[kind] || !(inPlace.denied || installedByOthers(o.command))) return inPlace;
  return updateUserCopy(kind, o.command, own, o.path);
}

async function updateUserCopy(kind: string, command: string, own: string, chosenPath?: string | null): Promise<InstallResult & { path?: string }> {
  const copied = await installEngine(kind);
  if (!copied.ok || chosenPath || !existsSync(own) || resolveOnPath(command) === own) return copied;
  return { ...copied, path: own };
}

/** Open Terminal with an engine's sign-in already running. macOS only:
 * elsewhere the answer is the command, for the person to run. */
export function openSignIn(kind: string, here = true): { opened: boolean; command: string | null } {
  const command = ENGINE_SETUP[kind]?.signIn ?? null;
  // asked from another device: a window opening here helps nobody
  if (!command || !here) return { opened: false, command };
  return { opened: openInTerminal(`signin-${kind}`, command), command };
}

/** Opens Terminal running one command, for a step that is the person's
 * own interactive flow (an engine's sign-in, gh's). False where there is
 * no Terminal to open, and the caller shows the command instead. */
export function openInTerminal(name: string, command: string): boolean {
  if (process.platform !== "darwin") return false;
  // A .command file is what Finder hands to Terminal: no Automation
  // permission to ask for, which osascript would need.
  const file = join(tmpdir(), `bloks-${name.replace(/[^a-z0-9-]/gi, "")}.command`);
  writeFileSync(
    file,
    [
      `#!${loginShell()} -l`,
      "clear",
      `echo "Signing in for Bloks. When it says you are signed in, close this window and go back to Bloks."`,
      "echo",
      command,
      "",
    ].join("\n"),
  );
  chmodSync(file, 0o755);
  spawn("open", [file], { stdio: "ignore", detached: true }).unref();
  return true;
}

// ── a CLI from somewhere other than PATH ──────────────────────────────

/** The longest path kept. Anything longer is not a path anybody typed. */
const MAX_ENGINE_PATH = 1_024;

/** What each engine's CLI is not, by the names people reach for first:
 * Cursor the editor answers to `cursor`, and starting it opens a window
 * rather than an agent. */
const NOT_THE_CLI: Record<string, { names: RegExp; say: string }> = {
  cursor: {
    names: /^cursor(?:\.exe|\.cmd)?$/i,
    say: `That is the Cursor editor. Bloks needs the Cursor CLI, cursor-agent, which ${installCommand("cursor")} installs.`,
  },
};

/**
 * A path the person gave for an engine's CLI, checked before it is kept:
 * a whole path (a leading ~ is their home folder), to a file that is
 * there and can be run. The engine is started from it on the next turn,
 * so a typo is said now, not as a failed message later.
 */
export function checkEnginePath(
  kind: string,
  raw: unknown,
  home: string = homedir(),
): { path: string } | { error: string } {
  if (typeof raw !== "string" || !raw.trim()) return { error: "Give the full path to the CLI." };
  const said = raw.trim();
  if (said.length > MAX_ENGINE_PATH) return { error: "That path is too long." };
  if (/[\u0000-\u001f]/.test(said)) return { error: "That path has characters a path cannot have." };
  const path = said === "~" ? home : said.startsWith("~/") ? join(home, said.slice(2)) : said;
  if (!isAbsolute(path)) return { error: "Give the full path, starting with / (or ~/ for your home folder)." };
  const wrong = NOT_THE_CLI[kind];
  if (wrong?.names.test(basename(path))) return { error: wrong.say };
  let info;
  try {
    info = statSync(path);
  } catch {
    return { error: `Nothing is at ${path}.` };
  }
  if (!info.isFile()) return { error: `${path} is a folder, not the CLI itself.` };
  if (process.platform !== "win32") {
    try {
      accessSync(path, constants.X_OK);
    } catch {
      return { error: `${path} cannot be run. Check it is the CLI itself, or make it executable with chmod +x.` };
    }
  }
  return { path };
}
