// Agent Client Protocol driver: one implementation, many coding agents.
//
// ACP is a JSON-RPC protocol over stdio that agent CLIs speak so editors
// can drive them. It carries the things a chat API cannot: tool calls as
// they happen, and permission requests the user has to answer. That makes
// it the right shape for Bloks, where an approval card is a first-class
// thing, and it means adding another ACP agent is a catalog entry rather
// than another driver.
//
// Shapes here were read off the wire from gemini-cli 0.55.1, not guessed:
//   initialize            -> { protocolVersion, agentCapabilities, agentInfo }
//   session/new           -> { sessionId, models, modes }
//   session/load          -> resumes a prior sessionId (loadSession capability).
//                            The spec says the agent then replays the whole
//                            conversation as session/update; Bloks already
//                            has that transcript, so those frames are dropped.
//   session/resume        -> the same without the replay, for an agent that
//                            names it (AcpSpec.resumeMethod).
//   session/prompt        -> blocks for the turn, returns { stopReason, usage }
//   session/update        <- streaming notifications (text, tools, thoughts)
//   session/request_permission <- a real request we must answer
//
// A turn spawns a process and kills it on settle, the same as the codex
// driver. Continuity comes from session/load (or the agent's
// session/resume) with the stored id.
import { type ChildProcess, spawn, execFile } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import type {
  DriverCreateInput,
  ModelCatalog,
  PlanUsage,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
} from "../contracts.ts";
import { newEventId, newId } from "../contracts.ts";
import { clampEffort, EFFORTS, isEffort, knownEfforts, type Effort } from "../effort.ts";
import { outReason } from "../failover.ts";
import { attachRpc, RpcResponseError, type RpcLink } from "../harness/jsonrpc-stdio.ts";
import { isNewer, versionOf } from "../engine-updates.ts";
import { killTree, launchSpec, onPath, widenPath } from "../path.ts";
import { antigravityPlanUsage } from "../plan-usage.ts";
import { planWindowName } from "../plan-window.ts";
import { MAIN_ACCOUNT } from "../engine-accounts.ts";
import { callSignature } from "../repeats.ts";
import { appendNative } from "./native.ts";
import { installCommand } from "../engine-commands.ts";
import { describeEarlyExit, describeSpawnError } from "./spawn-error.ts";
import { within } from "./deadline.ts";
import { OWN_GROUP } from "../no-console.ts";
import { EngineProcesses, signalGroup } from "./engine-processes.ts";
import { DEFAULT_STALL_MINUTES, STOP_GRACE_MS, describeStall, isStalled, type OpenCall } from "./stall.ts";
import { TurnProcess } from "./turn-process.ts";
import { screenServers } from "./screen-servers.ts";
import { ALL_SCREENS, NO_SCREENS } from "../screens.ts";
import { isolatedOpencodeEnv, isolatedOpencodePaths, seedOpencodeSignIns } from "../opencode-setup.ts";
import { MAX_ACP_FORM_MESSAGE_CHARS } from "../limits.ts";

interface CompactionObserver {
  notify(message: { method: string; params?: Record<string, unknown> }): void;
  completed(): Promise<boolean>;
  dispose(): void;
}

export interface AcpSpec {
  kind: string;
  name: string;
  /** The executable and the flag that puts it in ACP mode. */
  command: string;
  args: string[];
  /** Extra argv built per turn, for CLIs that take model or permission
   * flags on the command line rather than through the protocol. */
  turnArgs?: (opts: { fullAuto: boolean; fullAccess?: boolean; model?: string; effort?: Effort }) => string[];
  /** The effort levels this agent takes, through turnArgs or an ACP option. */
  efforts?: readonly Effort[];
  /** A separate per-model reasoning selector and its native default token. */
  effortOption?: string;
  effortDefault?: string;
  /** A level the agent spells its own way (Devin's "none" is Off), so its
   * choices read as Bloks levels and a level goes back as its word. */
  effortValues?: Partial<Record<Effort, string>>;
  /** A model's name as the picker shows it, for an agent whose names carry
   * the effort its separate selector actually decides. */
  modelLabel?: (label: string) => string;
  /** This agent carries choice questions in ACP permission requests. */
  questionRequests?: boolean;
  /** This agent uses ACP forms for tool confirmations and choices. */
  formElicitation?: boolean;
  /** Inherited env vars to strip before spawning. A CLI that owns its own
   * subscription login can silently flip to pay-as-you-go billing if a
   * same-vendor API key leaks through. */
  scrubEnv?: string[];
  /** Shown when the CLI is not on PATH. */
  install: string;
  /** What to do once it is installed, named in error messages. */
  signIn?: string;
  /** Credentials to hand the child, if the app has them. Some agents hold
   * their own login instead and ignore these entirely. */
  keyEnv?: string[];
  /** Paths under the home directory that mean the CLI holds a login of
   * its own. Checked so an installed-but-signed-out agent says so instead
   * of failing on the first message. */
  authFiles?: string[];
  /** Answers without any sign-in (OpenCode serves free models out of the
   * box), so a missing credential is not "signed out", only unknown. */
  signInOptional?: boolean;
  /** A command that says whether the CLI is signed in, for one that keeps
   * its login where no file shows it (Cursor's is in the keychain). Read
   * only when no key and no auth file already answered; output matching
   * neither pattern leaves the answer unknown rather than guessed. */
  signInCheck?: { args: string[]; signedOut: RegExp; signedIn: RegExp };
  /** The ACP auth method to call before opening a session, for an agent
   * whose documented flow has the client authenticate first (Cursor's
   * `cursor_login`). Called only when initialize lists it. */
  authMethod?: string;
  /** Permission modes selected after every new or resumed session, so a
   * saved full-auto mode cannot carry into an ordinary turn. Omit fullAuto
   * when full-auto is passed via turnArgs instead of a session mode. */
  permissionModes?: { default: string; fullAuto?: string };
  /** RPC method used to reopen a prior session. Defaults to `session/load`. */
  resumeMethod?: "session/load" | "session/resume";
  /** An agent that acknowledges /compact before the work finishes. */
  observeCompaction?: (sessionId: string) => CompactionObserver;
  /** A prompt the agent accepted and can continue in its live session. */
  continuation?: (error: unknown) => { text: string; reason: string } | undefined;
  /** Hold turn completion and thread ownership until the process group is
   * confirmed dead (TurnProcess). */
  groupCleanup?: boolean;
  /** Watch open tool calls against turn.stallMs while no permission card
   * is waiting for the user. */
  stallWatch?: boolean;
  /** Resolve a saved model id not listed by the current session (legacy
   * suffixed ids or retired models). */
  unlistedModel?: (model: string, catalog: ModelCatalog) => { model: string; effort?: Effort; swapped?: boolean };
  /** Keep the resumed session's current effort when no explicit effort was
   * requested and the default effort for the model has not been learned yet. */
  keepResumedEffort?: boolean;
  /** The turn result's inputTokens leaves out cache reads, which come
   * apart as cachedReadTokens, so they are added back (Antigravity). Off
   * for the others, whose inputTokens may already count them. */
  addCachedReads?: boolean;
  /** Re-probe the model catalog from snapshot() when stale or previously failed. */
  reprobeCatalog?: boolean;
  /** Local settings which can change the catalog while Bloks is running. */
  catalogFiles?: () => string[];
  /** The oldest release that speaks ACP the way this driver does. An
   * older one is reported as unavailable with the reason, not left to
   * fail its first message in some stranger way. */
  minVersion?: string;
  /** False for an agent that takes no MCP servers from the client, though
   * ACP asks every agent to: pi-acp keeps them in its session without
   * wiring them through to pi (its README says so), and Cline's ACP
   * agent stores them and never reads them back. Such an agent is handed
   * no browser and no computer (server/screens.ts), so none is claimed
   * for it and its agent is told so rather than promised tools. */
  mcp?: false;
  /** Used until session/new reports what the agent actually serves. */
  models: ModelCatalog;
  /** When --version would start a session instead of printing a
   * version, the install probe is "is this binary on PATH". */
  probePath?: boolean;
  /** The CLI that reports the version when ACP runs through an adapter. */
  versionCli?: () => string;
  /** Engines whose catalog follows their own configuration (pi reads its
   * connected providers) stay behind the placeholder until the first
   * turn otherwise. Set to probe a throwaway session for the real
   * catalog, so the picker lists actual models from the start. */
  probeModels?: boolean;
  /** A message chunk that is the agent's own status line rather than its
   * reply (pi-acp's "Retrying (attempt 1/3, waiting 2s)..."), matched
   * against the whole chunk. Kept out of the answer. */
  statusText?: RegExp;
  /** Why the turn failed, for an agent that ends a failed turn as an
   * ordinary end_turn and keeps the reason to itself. Read after the
   * turn; `since` is when it started, so an old failure is not blamed. */
  turnError?: (sessionId: string, since: number) => string | null;
  /** The subscription plan's name as an ACP session carries it (for
   * example Antigravity's `_meta.antigravity.tier.name`). */
  planName?: (session: any) => string | null;
  /** Non-interactive CLI arguments that report subscription plan limits
   * without starting a turn or spending quota, and the stdout parser. */
  planUsage?: {
    args: readonly string[];
    parse: (stdout: string, plan: string | null, now?: number) => PlanUsage | null;
  };
}

export interface AcpConfig {
  cli: string;
  /** Skip every approval prompt. Off by default: the whole point of ACP
   * here is that the user gets asked. */
  fullAuto: boolean;
  /** OpenCode only: the workspace's own setup rather than the person's
   * (server/opencode-setup.ts), on turns on this computer. Off by default. */
  isolated?: boolean;
}


const PROTOCOL_VERSION = 1;

/** How long to wait for an agent to list its commands before deciding
 * it has no /compact, and how long its compaction may take. */
const COMMANDS_WAIT_MS = 2_000;
// the same allowance as Codex's (codex.ts COMPACT_LIMIT_MS)
const COMPACT_LIMIT_MS = 10 * 60_000;

/** How long a turn that ended empty waits for the agent's stderr to say
 * why, when it has not said yet. Short, since an empty turn with no
 * reason anywhere waits this long for nothing. */
const STDERR_GRACE_MS = 200;

/**
 * How full a session is, from a `usage_update`: `used` is the tokens in
 * context now and `size` the window, by the spec's own definitions.
 * Either is null when it is missing or not a count.
 */
export function acpReading(update: any): { used: number | null; window: number | null } {
  const used = Number(update?.used);
  const size = Number(update?.size);
  return {
    used: Number.isFinite(used) && used > 0 ? Math.round(used) : null,
    window: Number.isFinite(size) && size > 0 ? Math.round(size) : null,
  };
}

/** How long a probe session may take to report its catalog. A hung CLI
 * (pi-acp --version starts a session) will sit forever without this. */
const PROBE_TIMEOUT_MS = 15_000;

/** How long a sign-in check's answer stands (AcpSpec.signInCheck). Long
 * enough that a screen polling the engines does not start a process each
 * time, short enough that signing in shows up while the person watches. */
const SIGN_IN_TTL_MS = 3_000;

/** A turn's pictures as ACP prompt blocks, the bytes inline: an image
 * block by its data needs no path, so nothing about where the file sits
 * (a Windows drive, a file URL) has to survive the trip. */
export function pictureBlocks(images: SendTurnInput["images"]): Array<{ type: "image"; mimeType: string; data: string }> {
  return (images ?? []).map((image) => ({ type: "image", mimeType: image.mime, data: image.data }));
}

/** An outgoing frame for the native copy, each picture in a prompt
 * written as its size. Its bytes say nothing about the wire format, and
 * pictures written whole would fill the file in an afternoon. */
function withoutPictures(msg: any): unknown {
  const prompt = msg?.method === "session/prompt" ? msg.params?.prompt : null;
  if (!Array.isArray(prompt) || !prompt.some((block: any) => block?.type === "image")) return msg;
  return {
    ...msg,
    params: {
      ...msg.params,
      prompt: prompt.map((block: any) =>
        block?.type === "image" && typeof block.data === "string" ? { ...block, data: `(${block.data.length} characters)` } : block,
      ),
    },
  };
}

/** We do not lend the agent our filesystem or terminal; it has its own,
 * and every borrowed capability is another way in. */
const CLIENT_HELLO = {
  protocolVersion: PROTOCOL_VERSION,
  clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
  clientInfo: { name: "bloks", version: "1" },
};

/** The connectors bridge ships as TypeScript in development and compiled
 * JavaScript in the packaged app; resolve whichever is actually there. */
function connectorsHelper(): string {
  const asTypeScript = join(dirname(fileURLToPath(import.meta.url)), "..", "connectors-proxy.ts");
  return existsSync(asTypeScript) ? asTypeScript : asTypeScript.replace(/\.ts$/, ".js");
}

/** ACP tool kinds, mapped to something worth reading in a transcript. */
/** The files a call writes, by ACP's own account: an edit, delete or
 * move names them in its locations, and a diff names its file. */
function writesOf(update: any): string[] {
  if (!["edit", "delete", "move"].includes(update?.kind)) return [];
  const named = [
    ...(Array.isArray(update.locations) ? update.locations.map((l: any) => l?.path) : []),
    ...(Array.isArray(update.content) ? update.content.filter((c: any) => c?.type === "diff").map((c: any) => c?.path) : []),
  ];
  return [...new Set(named.filter((p): p is string => typeof p === "string" && p.length > 0))];
}

const RULE_FIELDS = ["command", "cmd", "script", "file_path", "path", "filePath", "notebook_path", "target_file", "url", "uri"];

/** PascalCase / camelCase aliases some ACP agents (e.g. Antigravity) send in
 * rawInput, mapped to the canonical fields `policy.ts` (`targetOf`) reads. */
const RULE_FIELD_ALIASES: ReadonlyArray<readonly [alias: string, canonical: string]> = [
  ["CommandLine", "command"],
  ["commandLine", "command"],
  ["Command", "command"],
  ["Path", "path"],
  ["FilePath", "filePath"],
  ["TargetFile", "target_file"],
  ["AbsolutePath", "path"],
  ["DirectoryPath", "path"],
  ["Url", "url"],
  ["Uri", "uri"],
];

/**
 * What a permission request is about, in the fields the rules read: the
 * call's own input (where a command usually is), and every file it names
 * in its locations or diffs. Left out, rules about commands and paths
 * could never match an ACP agent's request.
 */
export function permissionInput(call: any): Record<string, unknown> {
  // Only the fields a rule reads (policy.ts targetOf): a write's input can
  // carry the whole file, and this event goes to every screen. Those
  // fields go whole, never cut short: a rule that saw only the start of a
  // command could be walked past by padding the front of it.
  const raw: Record<string, unknown> = {};
  const given = call?.rawInput && typeof call.rawInput === "object" && !Array.isArray(call.rawInput) ? call.rawInput : {};
  const readValue = (value: unknown): string | undefined => {
    if (typeof value === "string") return value;
    // a command can come as its argv, the way Codex's legacy one does
    if (Array.isArray(value) && value.every((part) => typeof part === "string")) return value.join(" ");
    return undefined;
  };
  for (const key of RULE_FIELDS) {
    const value = readValue(given[key]);
    if (value !== undefined) raw[key] = value;
  }
  for (const [alias, canonical] of RULE_FIELD_ALIASES) {
    if (typeof raw[canonical] === "string" && raw[canonical].trim()) continue;
    const value = readValue(given[alias]);
    if (value !== undefined) raw[canonical] = value;
  }
  const paths = [
    ...(Array.isArray(call?.locations) ? call.locations.map((l: any) => l?.path) : []),
    ...(Array.isArray(call?.content) ? call.content.filter((c: any) => c?.type === "diff").map((c: any) => c?.path) : []),
  ].filter((p, i, all): p is string => typeof p === "string" && p.length > 0 && all.indexOf(p) === i);
  return { ...raw, ...(paths.length ? { paths } : {}) };
}

function toolTitle(update: any): string {
  const title = typeof update?.title === "string" ? update.title : null;
  if (title) return title.slice(0, 100);
  return typeof update?.kind === "string" ? update.kind : "tool";
}

/**
 * What a call asked for, as a signature (server/repeats.ts), when the
 * agent sends its arguments with the call. Some agents send an empty
 * rawInput first and the arguments in a later update; read as given,
 * every call of one tool would look like the same call, so an empty one
 * gives no signature at all.
 */
export function acpSignature(update: any): string | undefined {
  const raw = update?.rawInput;
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || !Object.keys(raw).length) return undefined;
  return callSignature(`${typeof update.kind === "string" ? update.kind : ""}:${toolTitle(update)}`, raw);
}

/** The session's model choice as an ACP config option, if the agent
 * describes it that way. Agents that do (pi-acp among them) may not
 * implement the older session/set_model at all. */
function configOption(session: any, category = "model"): any | null {
  const options: any[] = Array.isArray(session?.configOptions) ? session.configOptions : [];
  return (
    options.find((o) => o?.type === "select" && (o.category === category || o.id === category)) ?? null
  );
}

/** A select option's values, flattening the grouped form the spec allows. */
function selectValues(option: any): { value: string; name: string }[] {
  const out: { value: string; name: string }[] = [];
  for (const entry of Array.isArray(option?.options) ? option.options : []) {
    const inner = Array.isArray(entry?.options) ? entry.options : [entry];
    for (const o of inner) {
      if (o?.value === undefined || o?.value === null) continue;
      out.push({ value: String(o.value), name: String(o.name || o.value) });
    }
  }
  return out;
}

/** An agent's reasoning value as a Bloks level, or as it was when it is
 * not one of the agent's own spellings (a default token stays a token). */
function bloksEffort(spec: Pick<AcpSpec, "effortValues">, value: unknown): unknown {
  const level = Object.entries(spec.effortValues ?? {}).find(([, native]) => native === value)?.[0];
  return level ?? value;
}

/** A Bloks level, or the agent's default token, as the agent spells it. */
function nativeEffort(spec: Pick<AcpSpec, "effortValues">, value: string): string {
  return spec.effortValues?.[value as Effort] ?? value;
}

/** The Bloks levels a reasoning selector offers. */
function effortChoices(spec: Pick<AcpSpec, "effortValues">, option: any): Effort[] {
  return knownEfforts(selectValues(option).map((entry) => bloksEffort(spec, entry.value)));
}

type CatalogSpec = Pick<AcpSpec, "effortOption" | "effortValues" | "modelLabel"> & { kind?: string };

function catalogFromSession(session: any, spec: CatalogSpec = {}, previous?: ModelCatalog): ModelCatalog | null {
  const { effortOption } = spec;
  const option = configOption(session);
  const values = selectValues(option);
  const available: any[] = session?.models?.availableModels ?? [];
  const catalog: ModelCatalog | null = values.length
    ? {
      default: String(option.currentValue ?? values[0].value),
      options: values.map((v) => ({ id: v.value, label: v.name })),
    }
    : available.length ? {
      default: String(session.models.currentModelId ?? available[0].modelId),
      options: available.map((m) => ({ id: String(m.modelId), label: String(m.name || m.modelId) })),
    } : null;
  if (catalog && effortOption) addCatalogEfforts(catalog, configOption(session, effortOption), spec, previous);
  return catalog;
}

function addCatalogEfforts(catalog: ModelCatalog, thought: any, spec: CatalogSpec, previous?: ModelCatalog): void {
  for (const model of catalog.options) {
    const saved = previous?.options.find((entry) => entry.id === model.id)?.efforts;
    const efforts = modelEfforts(spec, model.id === catalog.default, thought, saved);
    if (efforts) model.efforts = efforts;
    // Only a model with a dial gets the decorated label.
    if (spec.modelLabel && model.efforts?.length !== 0) model.label = spec.modelLabel(model.label);
  }
}

function modelEfforts(spec: CatalogSpec, current: boolean, thought: any, saved?: Effort[]): Effort[] | undefined {
  if (current && (thought || saved === undefined || spec.kind === "pi")) return effortChoices(spec, thought);
  return saved ?? (spec.kind === "pi" ? [] : undefined);
}

/**
 * A provider's error, readable. Providers send "429 {json}" with the
 * sentence that matters buried in error.message; the status stays in
 * front, since it is part of what says the engine is out.
 */
export function providerWords(raw: string): string {
  const said = raw.trim();
  const brace = said.indexOf("{");
  if (brace === -1) return said.slice(0, 600);
  try {
    const body = JSON.parse(said.slice(brace));
    const inner = body?.error?.message ?? body?.message;
    if (typeof inner === "string" && inner.trim()) {
      const status = said.slice(0, brace).trim().replace(/[:\s]+$/, "");
      return (status ? `${status}: ${inner.trim()}` : inner.trim()).slice(0, 600);
    }
  } catch {
    /* not JSON after all; the raw text is the best there is */
  }
  return said.slice(0, 600);
}

/**
 * A reply that is nothing but a provider error passed through as text:
 * one short line that opens like an error ("Error: 429 ...", "429 {...",
 * "API error ...") and names an engine running out. An agent talking
 * about a limit it met in its work writes a sentence, not that.
 */
export function isErrorReply(text: string): boolean {
  const said = text.trim();
  if (!said || said.length > 600 || said.includes("\n")) return false;
  if (!/^(?:(?:api |provider |pi )?error\s*:|\d{3}\b|\{\s*"(?:type|error)")/i.test(said)) return false;
  return outReason(said) !== null;
}

/**
 * Why pi's last turn failed, from pi's own session file. pi-acp keeps a
 * provider error to itself: pi records the assistant message with
 * stopReason "error" and the provider's words, and pi-acp answers the
 * prompt with end_turn and no content. The file is the one place the
 * reason survives. pi-acp maps its session ids to pi's files in
 * ~/.pi/pi-acp/session-map.json.
 */
export function piTurnError(sessionId: string, since: number, home = homedir()): string | null {
  try {
    const map = JSON.parse(readFileSync(join(home, ".pi", "pi-acp", "session-map.json"), "utf8"));
    const file = map?.sessions?.[sessionId]?.sessionFile;
    if (typeof file !== "string" || !file) return null;
    // only the end matters, and a long session file is large
    const fd = openSync(file, "r");
    let tail = "";
    try {
      const size = fstatSync(fd).size;
      const length = Math.min(size, 256 * 1024);
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, size - length);
      tail = buffer.toString("utf8");
    } finally {
      closeSync(fd);
    }
    const lines = tail.split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      let entry: any;
      try {
        entry = JSON.parse(lines[i]);
      } catch {
        continue;
      }
      if (entry?.type !== "message") continue;
      // the last thing said decides it: a reply or a tool result after
      // an error means the turn went on and the error is history
      const message = entry.message;
      if (message?.role !== "assistant" || message.stopReason !== "error") return null;
      const at = Date.parse(entry.timestamp);
      if (!(at >= since - 5_000)) return null;
      return typeof message.errorMessage === "string" && message.errorMessage.trim() ? message.errorMessage.trim() : null;
    }
  } catch {
    /* no map, no file: nothing more to say than an empty turn */
  }
  return null;
}

/** How long an agent's own authenticate may take. A CLI that is signed
 * in answers at once; one that is not may sit waiting on a browser
 * nobody opened, and the turn should say so rather than hang. */
const AUTHENTICATE_MS = 30_000;

/**
 * Authenticate the way the agent's documentation says to, when the spec
 * names a method and initialize offers it. An agent that does not list it
 * is not asked: a method it never advertised is a request it can only
 * refuse. A refusal reads as signed out, which is what it means, so the
 * backup is asked and the row says what to run.
 */
export async function authenticateIfAsked(spec: AcpSpec, hello: any, rpc: RpcLink): Promise<void> {
  if (!spec.authMethod) return;
  const offered: any[] = Array.isArray(hello?.authMethods) ? hello.authMethods : [];
  if (!offered.some((m) => m?.id === spec.authMethod)) return;
  try {
    await within(rpc.request("authenticate", { methodId: spec.authMethod }), "signing in", spec.name, AUTHENTICATE_MS);
  } catch (e) {
    throw new Error(
      `${spec.name} is not signed in (${(e as Error).message})${spec.signIn ? `: ${spec.signIn}, then send this again` : ""}.`,
    );
  }
}

/** What a sign-in check printed, read as signed in, signed out, or
 * unknown when it says neither in words we know. */
export function signInFromOutput(check: NonNullable<AcpSpec["signInCheck"]>, output: string): boolean | undefined {
  if (check.signedOut.test(output)) return false;
  if (check.signedIn.test(output)) return true;
  return undefined;
}

/** Why an installed release is too old for this driver, or null when it
 * is new enough or its version cannot be read (an unreadable version is
 * not a reason to turn an engine away). */
export function tooOld(spec: AcpSpec, said: string | null | undefined): string | null {
  const have = versionOf(said);
  if (!spec.minVersion || !have || !isNewer(spec.minVersion, have)) return null;
  return `${spec.name} ${have} is too old for Bloks, which needs ${spec.minVersion} or newer. Update it.`;
}

/** The catalog an ACP agent serves, from one throwaway session, or null
 * when the agent cannot be asked. ACP has no catalog without a session,
 * so there is no cheaper question. No prompt is sent: nothing is spent,
 * and the child is killed as soon as the answer lands. */
interface CatalogProbe {
  catalog: ModelCatalog | null;
  authRequired?: boolean;
}

const ACP_AUTH_REQUIRED = -32000;

async function probeCatalog(spec: AcpSpec, cli: string, env: Record<string, string | undefined>, rememberDefaults?: (session: any) => void): Promise<CatalogProbe> {
  const launch = launchSpec(cli, spec.args);
  const child = spawn(launch.command, launch.args, {
    cwd: tmpdir(),
    env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    windowsVerbatimArguments: launch.windowsVerbatimArguments,
  });
  // a chatty CLI can fill stderr and stall if nobody reads it
  child.stderr?.resume();

  let session: any = null;
  const rpc = attachRpc({
    stdin: child.stdin,
    stdout: child.stdout,
    onRequest: (msg) => rpc.replyError(msg.id, -32601, "not supported by this client"),
    onNotify: (msg) => {
      const update = msg.params?.update;
      if (spec.effortOption && update?.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) session = { ...session, configOptions: update.configOptions };
    },
  });

  const timer = setTimeout(() => rpc.failPending(new Error("timed out")), PROBE_TIMEOUT_MS);
  timer.unref?.();
  child.on("error", (e) => rpc.failPending(e instanceof Error ? e : new Error(String(e))));
  child.on("close", () => rpc.failPending(new Error("exited")));

  let catalog: ModelCatalog | null = null;
  try {
    const hello = await rpc.request("initialize", CLIENT_HELLO);
    await authenticateIfAsked(spec, hello, rpc);
    session = await rpc.request("session/new", { cwd: tmpdir(), mcpServers: [] });
    rememberDefaults?.(session);
    catalog = catalogFromSession(session, spec);
    if (catalog && spec.effortOption) {
      await probeModelEfforts(spec, rpc, catalog, () => session, (changed) => (session = { ...session, ...changed }), rememberDefaults);
    }
    return { catalog };
  } catch (error) {
    return { catalog, authRequired: error instanceof RpcResponseError && error.code === ACP_AUTH_REQUIRED };
  } finally {
    clearTimeout(timer);
    child.stdin.end();
    try {
      killTree(child.pid, () => child.kill("SIGTERM"));
    } catch {
      /* already gone */
    }
    rpc.failPending(new Error("probe ended"));
  }
}

/** Choices belong to the selected model. Change the model only in the probe session. */
async function probeModelEfforts(
  spec: AcpSpec,
  rpc: RpcLink,
  catalog: ModelCatalog,
  getSession: () => any,
  mergeSession: (changed: any) => any,
  rememberDefaults?: (session: any) => void,
): Promise<void> {
  for (const model of catalog.options) {
    if (model.id === catalog.default) continue;
    const session = getSession();
    const option = configOption(session);
    if (!option) break;
    const changed = await rpc.request("session/set_config_option", { sessionId: session.sessionId, configId: option.id, value: model.id });
    const nextSession = mergeSession(changed);
    if (configOption(nextSession)?.currentValue !== model.id) break;
    rememberDefaults?.(nextSession);
    const next = catalogFromSession(nextSession, spec, catalog);
    if (next) catalog.options = next.options;
  }
}

/** Once an agent has given its result it exits by itself. It gets until
 * then, or the stop grace, before anything is signalled, so no signal cuts
 * short what it does on its way out. */
function exitOrGrace(child: ChildProcess): Promise<void> {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, STOP_GRACE_MS);
    timer.unref?.();
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

const ANTIGRAVITY_FALLBACK_MODELS: ModelCatalog = {
  default: "gemini-3.1-pro",
  options: [
    { id: "gemini-3.1-pro", label: "Gemini 3.1 Pro" },
    { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
    { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6" },
    { id: "claude-opus-4-6", label: "Claude Opus 4.6" },
  ],
};

const CATALOG_FRESH_MS = 10 * 60_000;
const CATALOG_RETRY_MS = 60_000;
// The pools move when a turn runs, and a turn's end always asks again.
// A read asks at most this often: the composer's notice reads every
// minute while the window is open, and each ask starts `agy`.
const PLAN_FRESH_MS = 5 * 60_000;
const PLAN_MAX_BYTES = 256 * 1024;

/** Antigravity's subscription tier name as session/new reports it. */
function antigravityPlanName(session: any): string | null {
  const name = session?._meta?.antigravity?.tier?.name;
  return typeof name === "string" ? (planWindowName(name) || null) : null;
}

/** Parse stdout from `agy -p "/usage" --output-format json`. */
function parseAntigravityPlanUsage(stdout: string, plan: string | null, now = Date.now()): PlanUsage | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return antigravityPlanUsage(JSON.parse(trimmed), plan, now);
  } catch {
    const line = trimmed.split("\n").map((l) => l.trim()).filter((l) => l.startsWith("{")).at(-1);
    if (!line) return null;
    try {
      return antigravityPlanUsage(JSON.parse(line), plan, now);
    } catch {
      return null;
    }
  }
}

/** A legacy print-mode Antigravity id, which carried the effort as a
 * suffix (`gemini-3.1-pro-high`, `claude-opus-4-6-thinking`), as its base
 * model and that effort. Null for an id without such a suffix. */
function splitAntigravityModel(model: string): { model: string; effort: Effort } | null {
  const match = /^(.+)-(low|medium|high|xhigh|thinking)$/i.exec(model);
  if (!match) return null;
  const suffix = match[2].toLowerCase();
  return { model: match[1], effort: suffix === "thinking" ? "high" : (suffix as Effort) };
}

/** The suffixed ids print mode offered whose effort is now a separate
 * choice. Not every suffixed id was one: ACP still serves
 * `gpt-oss-120b-medium` as a model of its own, so it is not listed. */
const ANTIGRAVITY_PRINT_MODE_IDS = new Set([
  "gemini-3.1-pro-high", "gemini-3.1-pro-low",
  "gemini-3.8-flash-high", "gemini-3.8-flash-medium", "gemini-3.8-flash-low",
  "gemini-3.7-flash-high", "gemini-3.7-flash-medium", "gemini-3.7-flash-low",
  "gemini-3.6-flash-high", "gemini-3.6-flash-medium", "gemini-3.6-flash-low",
  "claude-opus-4-6-thinking",
]);

/** An agent saved on a legacy print-mode Antigravity id, moved onto the
 * base model and the effort the suffix named, so the picker shows the
 * model by its name and no older saved effort competes with the suffix.
 * Null when the agent is not on Antigravity or its id is not one of
 * those. Any other suffixed id is left alone: it may be a model in its
 * own right, and one that is not still runs on its base (resolveAntigravityModel). */
export function antigravityLegacyMove<S extends { instanceId: string; model: string }>(
  agent: { modelSelection: S },
  kindOf: (instanceId: string) => string | null | undefined,
): { modelSelection: S; effort: Effort } | null {
  if (kindOf(agent.modelSelection.instanceId) !== "antigravity") return null;
  if (!ANTIGRAVITY_PRINT_MODE_IDS.has(agent.modelSelection.model)) return null;
  const split = splitAntigravityModel(agent.modelSelection.model);
  return split ? { modelSelection: { ...agent.modelSelection, model: split.model }, effort: split.effort } : null;
}

/** Resolve an Antigravity model id not listed by the current ACP session.
 * A legacy suffixed id runs on its base model when that is listed. Truly
 * retired ids fall back to the session's default model. */
function resolveAntigravityModel(
  model: string,
  catalog: ModelCatalog,
): { model: string; effort?: Effort; swapped?: boolean } {
  const split = splitAntigravityModel(model);
  if (split && catalog.options.some((entry) => entry.id === split.model)) return { ...split, swapped: false };
  return { model: catalog.default, swapped: true };
}

/** Normalize a turn's requested model against the session's catalog. */
function resolveAutoModel(catalog: ModelCatalog | null, defaultModel: string): string | undefined {
  // Older adapters may not list a model. Leave their choice alone.
  return defaultModel === "auto" ? catalog?.default : defaultModel;
}

function offersModel(catalog: ModelCatalog | null, model: string): boolean {
  return catalog?.options.some((entry) => entry.id === model) ?? false;
}

function resolveTurnModel(
  requested: string | undefined,
  catalog: ModelCatalog | null,
  spec: AcpSpec,
  defaultModel: string,
): { model: string | undefined; namedEffort?: Effort; swappedFrom: string | null } {
  const model = spec.effortOption && requested === "auto" && !offersModel(catalog, "auto")
    ? resolveAutoModel(catalog, defaultModel)
    : requested;
  const resolved = unlistedModelChoice(spec, catalog, model);
  const selected = resolved ? resolved.model : model;
  confirmListedModel(spec, catalog, selected);
  return { model: selected, namedEffort: resolved?.effort, swappedFrom: resolved?.swapped ? model ?? null : null };
}

function unlistedModelChoice(spec: AcpSpec, catalog: ModelCatalog | null, model: string | undefined) {
  if (model && catalog && !offersModel(catalog, model)) return spec.unlistedModel?.(model, catalog);
  return undefined;
}

function confirmListedModel(spec: AcpSpec, catalog: ModelCatalog | null, model: string | undefined): void {
  if (spec.effortOption && model && !offersModel(catalog, model)) {
    throw new Error(`${spec.name} does not offer ${model} in this session, so the message was not sent. Pick a listed model or start a new conversation.`);
  }
}

/** Input tokens for a turn result, with cache reads added only for an
 * agent that reports them apart (AcpSpec.addCachedReads). */
function usageInputTokens(spec: AcpSpec, usage: any): number {
  const count = (value: unknown) => {
    const n = Number(value ?? 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  return count(usage?.inputTokens) + (spec.addCachedReads ? count(usage?.cachedReadTokens) : 0);
}

/** Apply the required permission mode or yolo fallback on an open ACP session. */
async function applyPermissionMode(
  spec: AcpSpec,
  rpc: RpcLink,
  getSession: () => any,
  mergeSession: (changed: any) => any,
  sessionId: string,
  fullAuto: boolean,
  onYoloError: (err: unknown) => void,
): Promise<void> {
  const session = getSession();
  const modes: any[] = Array.isArray(session?.modes?.availableModes) ? session.modes.availableModes : [];
  if (spec.permissionModes) {
    const modeId = fullAuto ? spec.permissionModes.fullAuto : spec.permissionModes.default;
    if (!modeId) return;
    const option = configOption(session, "mode");
    const offered = option ? selectValues(option).map((entry) => entry.value) : modes.map((mode) => mode?.id);
    if (!offered.includes(modeId)) {
      throw new Error(`${spec.name} does not offer the required permission mode (${modeId}), so the message was not sent. Update the engine and try again.`);
    }
    try {
      if (option) {
        const changed = await within(rpc.request("session/set_config_option", { sessionId, configId: String(option.id), value: modeId }), "selecting the approval mode", spec.name);
        const next = mergeSession(changed);
        if (configOption(next, "mode")?.currentValue !== modeId) throw new Error("the agent did not confirm the selected mode");
        return;
      }
      await within(rpc.request("session/set_mode", { sessionId, modeId }), "selecting the approval mode", spec.name);
      return;
    } catch (e) {
      throw new Error(`${spec.name} could not select the required permission mode (${modeId}): ${(e as Error).message}. The message was not sent.`);
    }
  }
  if (fullAuto && modes.some((m) => m?.id === "yolo")) {
    try {
      await rpc.request("session/set_mode", { sessionId, modeId: "yolo" });
    } catch (e) {
      onYoloError(e);
    }
  }
}

/** Apply the reasoning effort option on an open ACP session. */
async function applyEffortOption(
  spec: AcpSpec,
  rpc: RpcLink,
  getSession: () => any,
  mergeSession: (changed: any) => any,
  sessionId: string,
  opts: {
    freshSession: boolean;
    turnEffort: Effort | undefined;
    namedEffort: Effort | undefined;
    swappedFrom: string | null;
    defaultEfforts: Map<string, string>;
  },
): Promise<void> {
  const session = getSession();
  const option = configOption(session, spec.effortOption!);
  const levels = effortChoices(spec, option);
  const nativeDefault = opts.defaultEfforts.get(configOption(session)?.currentValue)
    ?? (option?.currentValue === spec.effortDefault ? spec.effortDefault : undefined);
  // the effort a legacy suffixed id names is the one picked with it, and
  // wins over an effort left saved on the agent
  const explicitEffort = opts.namedEffort ?? opts.turnEffort;
  const dropForFixed = Boolean((opts.swappedFrom || opts.namedEffort) && !levels.length);
  const wanted = dropForFixed ? undefined : (explicitEffort ?? (!opts.freshSession ? nativeDefault : undefined));
  if (wanted && !levels.length) throw new Error(`${spec.name} does not report reasoning choices for this model, so the message was not sent. Choose a model that reports them or start a new conversation.`);
  if (!opts.freshSession && !wanted && levels.length && !spec.keepResumedEffort) {
    throw new Error(`${spec.name}'s default reasoning effort is not known for this model, so the message was not sent. Choose a reasoning level or start a new conversation.`);
  }
  const effort = wanted === spec.effortDefault ? wanted : clampEffort(wanted, levels);
  const value = effort && nativeEffort(spec, effort);
  if (!value || (!explicitEffort && option.currentValue === value)) return;
  try {
    const changed = await within(rpc.request("session/set_config_option", { sessionId, configId: String(option.id), value }), "selecting the reasoning effort", spec.name);
    const next = mergeSession(changed);
    if (configOption(next, spec.effortOption!)?.currentValue !== value) throw new Error("the agent did not confirm the selected reasoning effort");
  } catch (error) {
    throw new Error(`${spec.name} could not select reasoning effort ${effort} (${(error as Error).message}), so the message was not sent.`);
  }
}

function acpCommands(spec: AcpSpec, config: AcpConfig): { cli: string; piCommand?: string } {
  // A saved path to Pi selects the program behind the ACP adapter.
  // A saved path to an adapter still selects the adapter itself.
  if (spec.kind === "pi" && /^pi(?:\.(?:exe|com|cmd|bat))?$/i.test(basename(config.cli))) {
    return { cli: spec.command, piCommand: config.cli };
  }
  return { cli: config.cli };
}

export function acpDriver(spec: AcpSpec): ProviderDriver<AcpConfig> {
  const decodeConfig = (raw: unknown): AcpConfig => {
    const o = (raw ?? {}) as Record<string, unknown>;
    return {
      cli: typeof o.cli === "string" && o.cli ? o.cli : spec.command,
      fullAuto: o.fullAuto === true,
      ...(o.isolated === true ? { isolated: true } : {}),
    };
  };

  return {
    driverKind: spec.kind,
    metadata: { displayName: spec.name, supportsMultipleInstances: true },
    models: spec.models,
    decodeConfig,
    defaultConfig: () => decodeConfig({}),

    async create(input: DriverCreateInput<AcpConfig>): Promise<ProviderInstance> {
      const { instanceId, config } = input;
      const { cli, piCommand } = acpCommands(spec, config);
      const listeners = new Set<RuntimeEventListener>();
      interface Turn {
        /** Ask the agent to stop, then kill it if it will not. Settles
         * once its process is gone, or a little after the kill. */
        interrupt: () => Promise<void>;
        stop: () => void;
        cleanup?: () => Promise<boolean>;
        turnId: string;
        asks: Map<string, (behavior: string, message?: string, source?: string) => void>;
      }
      const active = new Map<string, Turn>();
      /** Every engine process this instance started, ended on dispose (engine-processes.ts). */
      const engines = new EngineProcesses();

      // replaced the first time an agent tells us what it serves
      const models: ModelCatalog = { default: spec.models.default, options: [...spec.models.options] };
      const catalogListeners = new Set<() => void>();
      let piAuthenticated: boolean | undefined;
      const catalogState = () => JSON.stringify([models.default, models.options, models.note, piAuthenticated]);
      const notifyCatalogChange = (before: string) => {
        if (!spec.reprobeCatalog) return;
        if (catalogState() !== before) {
          for (const listener of [...catalogListeners]) listener();
        }
      };
      const defaultEfforts = new Map<string, string>();
      const rememberDefaultEffort = (session: any) => {
        if (!spec.effortOption) return;
        const model = configOption(session)?.currentValue;
        const effort = bloksEffort(spec, configOption(session, spec.effortOption)?.currentValue);
        if (typeof model === "string" && typeof effort === "string" && (isEffort(effort) || effort === spec.effortDefault)) defaultEfforts.set(model, effort);
      };
      const updateCatalog = (session: any) => {
        const catalog = catalogFromSession(session, spec, models);
        if (catalog) {
          const before = catalogState();
          const defaultModel = spec.effortOption && catalog.options.some((entry) => entry.id === models.default) ? models.default : catalog.default;
          models.options = catalog.options;
          models.default = defaultModel;
          if (spec.reprobeCatalog) {
            models.checkedAt = Date.now();
            delete models.note;
          }
          if (spec.kind === "pi") piAuthenticated = true;
          notifyCatalogChange(before);
        }
        return catalog;
      };

      const emit = (event: RuntimeEvent) => {
        for (const l of [...listeners]) l(event);
      };
      const base = (threadId: string, turnId: string) => ({
        eventId: newEventId(),
        provider: spec.kind,
        threadId,
        turnId,
        createdAt: new Date().toISOString(),
      });

      // OpenCode on the workspace's own setup rather than the person's
      // (server/opencode-setup.ts). Never for a turn in a workplace: the
      // folders are this computer's, and the OpenCode there has its own.
      const ownSetup = spec.kind === "opencode" && config.isolated === true;
      const configureLocalEnvironment = (env: Record<string, string | undefined>) => {
        if (ownSetup) Object.assign(env, isolatedOpencodeEnv());
        if (piCommand) env.PI_ACP_PI_COMMAND = piCommand;
      };
      /** `extra` is the turn's own environment, where there is a turn:
       * the credential that lets an agent act on the workspace as itself. */
      const childEnv = (extra: Record<string, string> = {}, elsewhere = false) => {
        const env: Record<string, string | undefined> = { ...process.env, ...extra };
        for (const key of spec.keyEnv ?? []) {
          const value = input.environment[key];
          if (value) env[key] = value;
        }
        for (const key of spec.scrubEnv ?? []) delete env[key];
        if (!elsewhere) configureLocalEnvironment(env);
        return env;
      };
      // The providers of the person's own OpenCode, brought over the first
      // time, before anything here asks it for models or a reply. Started
      // once PATH is widened, so an app opened from Finder finds the CLI.
      let seeding: Promise<unknown> | null = null;
      const seeded = () => {
        if (!ownSetup) return Promise.resolve();
        widenPath();
        return (seeding ??= seedOpencodeSignIns(cli, undefined, { ...process.env }));
      };

      // Engines that build their catalog from their own configuration
      // are probed once with a throwaway session, so the picker starts
      // with real models. A failed probe leaves the placeholder; the
      // first turn replaces it with what the agent serves.
      let disposed = false;
      let knownPlan: string | null = null;
      let latestPlan: PlanUsage | null = null;
      let planAsked = 0;
      let planProbing: Promise<void> | null = null;
      let planPendingAgain = false;

      const noteSessionPlan = (opened: any) => {
        const name = spec.planName?.(opened);
        if (!name) return;
        knownPlan = name;
        if (latestPlan && latestPlan.plan !== name) latestPlan = { ...latestPlan, plan: name };
      };

      const runPlanProbe = (force = false): Promise<void> => {
        if (!spec.planUsage || disposed) return Promise.resolve();
        if (planProbing) {
          if (force) planPendingAgain = true;
          return planProbing;
        }
        const now = Date.now();
        if (!force && now - planAsked < PLAN_FRESH_MS) return Promise.resolve();
        planAsked = now;
        planPendingAgain = false;
        const usageSpec = spec.planUsage;
        planProbing = (async () => {
          try {
            widenPath();
            await seeded();
            if (disposed) return;
            const launch = launchSpec(cli, [...usageSpec.args]);
            const stdout = await new Promise<string | null>((resolve) => {
              const child = spawn(launch.command, launch.args, {
                cwd: tmpdir(),
                env: childEnv(),
                stdio: ["ignore", "pipe", "ignore"],
                detached: OWN_GROUP,
                windowsHide: true,
                windowsVerbatimArguments: launch.windowsVerbatimArguments,
              });
              engines.add(child);
              let chunks = "";
              let overflow = false;
              let settled = false;
              const finish = (value: string | null) => {
                if (settled) return;
                settled = true;
                clearTimeout(timer);
                resolve(value);
              };
              const timer = setTimeout(() => {
                if (process.platform === "win32") {
                  try {
                    killTree(child.pid, () => child.kill("SIGTERM"));
                  } catch {
                    /* already gone */
                  }
                } else {
                  signalGroup(child, "SIGTERM");
                }
                finish(null);
              }, PROBE_TIMEOUT_MS);
              timer.unref?.();
              child.stdout?.on("data", (chunk: Buffer | string) => {
                if (overflow) return;
                chunks += chunk.toString();
                if (chunks.length > PLAN_MAX_BYTES) {
                  overflow = true;
                  chunks = "";
                }
              });
              child.on("error", () => finish(null));
              child.on("close", (code) => finish(!overflow && code === 0 ? chunks : null));
            });
            if (disposed || !stdout) return;
            const parsed = usageSpec.parse(stdout, knownPlan);
            if (parsed) latestPlan = parsed;
          } catch {
            /* unavailable, signed out, or running on an API key with no plan quota */
          } finally {
            planProbing = null;
            if (planPendingAgain && !disposed) {
              planPendingAgain = false;
              void runPlanProbe(true);
            }
          }
        })();
        return planProbing;
      };

      const readVersion = (binary: string): Promise<string | null> => new Promise((resolve) => {
        const launch = launchSpec(binary, ["--version"]);
        execFile(
          launch.command,
          launch.args,
          { timeout: 8_000, windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments },
          (err, stdout) => resolve(err ? null : stdout.trim().split("\n").pop()!.trim()),
        );
      });
      let piVersion: { expiresAt: number; value: Promise<string | null> } | undefined;
      const readPiVersion = () => {
        if (!piVersion || piVersion.expiresAt < Date.now()) {
          piVersion = { expiresAt: Date.now() + CATALOG_RETRY_MS, value: readVersion(piCommand ?? spec.versionCli!()) };
        }
        return piVersion.value;
      };

      const catalogStamp = () => {
        try {
          return JSON.stringify(spec.catalogFiles?.().map((path) => {
            const file = statSync(path, { throwIfNoEntry: false });
            return [path, file?.ino, file?.mtimeMs, file?.size];
          }));
        } catch {
          // A profile we cannot read still gets the normal timed retry.
          return undefined;
        }
      };
      let askedStamp: string | undefined;
      let catalogAsked = 0;
      let probing: Promise<void> | null = null;
      const onProbeSession = (opened: any) => {
        if (spec.effortOption) rememberDefaultEffort(opened);
        noteSessionPlan(opened);
      };
      const resetCatalog = (authRequired?: boolean) => {
        models.options = [...spec.models.options];
        models.default = spec.models.default;
        delete models.checkedAt;
        const hint = spec.kind === "pi" && !authRequired ? undefined : spec.signIn;
        models.note = `${spec.name} did not list this account's models, so these are the ones built into Bloks.${hint ? ` ${hint[0].toUpperCase()}${hint.slice(1)}, and Bloks asks it again.` : ""}`;
        if (spec.kind === "pi") piAuthenticated = authRequired ? false : undefined;
      };
      const applyCatalogProbe = ({ catalog, authRequired }: CatalogProbe, profileChanged: boolean) => {
        if (catalog) {
          models.options = catalog.options;
          models.default = catalog.default;
          if (spec.reprobeCatalog) {
            models.checkedAt = Date.now();
            delete models.note;
          }
          if (spec.kind === "pi") piAuthenticated = true;
          if (spec.planUsage) void runPlanProbe(true);
        } else if (spec.reprobeCatalog && (!models.checkedAt || profileChanged || authRequired)) {
          resetCatalog(authRequired);
        }
      };
      const runCatalogProbe = (notify: boolean): Promise<void> =>
        (probing ??= (async () => {
          catalogAsked = Date.now();
          const stamp = catalogStamp();
          const profileChanged = stamp !== askedStamp;
          askedStamp = stamp;
          widenPath();
          await seeded();
          const before = catalogState();
          const oldPi = spec.kind === "pi" && tooOld(spec, await readPiVersion());
          if (!oldPi) {
            const probe = await probeCatalog(spec, cli, childEnv(), spec.effortOption || spec.planName ? onProbeSession : undefined);
            applyCatalogProbe(probe, profileChanged);
          }
          if (notify) notifyCatalogChange(before);
          probing = null;
        })());
      const freshenCatalog = () => {
        if (!spec.reprobeCatalog) return;
        if (catalogStamp() !== askedStamp) return runCatalogProbe(true);
        if (Date.now() - catalogAsked >= (models.checkedAt ? CATALOG_FRESH_MS : CATALOG_RETRY_MS)) {
          void runCatalogProbe(true);
        }
      };
      const catalogReady = spec.probeModels ? runCatalogProbe(spec.kind === "pi") : undefined;

      const sendTurn = async (turn: SendTurnInput) => {
        const { threadId } = turn;
        if (active.has(threadId)) throw new Error("a turn is already running on this thread");
        const turnId = newId();
        if (!turn.place) await seeded();

        const fullAccess = Boolean(turn.fullAccess && !turn.shared && !turn.untrusted);
        const argv = [
          ...spec.args,
          ...(spec.turnArgs?.({
            // a turn the owner did not vouch for asks, however the engine is set
            fullAuto: config.fullAuto && !turn.untrusted,
            // the agent's own full access, which never reaches a shared turn
            fullAccess,
            model: turn.model,
            effort: turn.effort,
          }) ?? []),
        ];
        widenPath();
        // an npm-installed agent is a .cmd on Windows; see launchSpec
        let launch: ReturnType<typeof launchSpec>;
        try {
          launch = launchSpec(cli, argv);
        } catch (e) {
          throw new Error(`${spec.name} could not start: ${e instanceof Error ? e.message : String(e)}`);
        }
        // Working elsewhere it is the agent's own command there, with its
        // arguments, not this computer's launcher for it.
        const env = childEnv(turn.env, Boolean(turn.place));
        const hiddenTokens = [turn.env?.BLOKS_TOKEN, turn.env?.BLOKS_REPLY_TOKEN, turn.integrations?.composio?.key, ...(spec.keyEnv ?? []).map((key) => env[key])]
          .filter((value): value is string => typeof value === "string" && value.length > 0);
        const hideHeaders = (headers: Record<string, string> = {}) => {
          for (const value of Object.values(headers)) if (value) hiddenTokens.push(value, value.replace(/^Bearer /, ""));
        };
        const child = turn.place
          ? turn.place.spawn(cli, argv, { env })
          : spawn(launch.command, launch.args, {
              cwd: turn.cwd ?? homedir(),
              env,
              stdio: ["pipe", "pipe", "pipe"],
              // process groups are POSIX; on Windows the kill takes the tree
              detached: OWN_GROUP,
              windowsHide: true,
              windowsVerbatimArguments: launch.windowsVerbatimArguments,
            });
        engines.add(child);
        let completed = false;
        let owner: TurnProcess | null = null;
        const release = () => {
          if (completed && owner?.confirmed && active.get(threadId)?.turnId === turnId) active.delete(threadId);
        };
        if (spec.groupCleanup) owner = new TurnProcess(child, { onConfirmed: release });
        const openCalls = new Map<string, OpenCall>();
        let lastSign = Date.now();
        let watch: ReturnType<typeof setInterval> | null = null;
        let settleDone: Promise<void> = Promise.resolve();

        // `banner` is pi-acp's startup listing, which it also sends as an
        // ordinary agent message (see handleUpdate).
        // `tools` counts the calls the turn made: a turn that only worked
        // and said nothing still did something.
        // `stopping` is set by an interrupt: from then on nothing the agent
        // asks for is allowed, and a prompt not yet sent is not sent.
        // `commands` is what the agent said it takes with a slash, once it
        // has said, and `commandsHeard` wakes a wait for that.
        // `deciding` is set while an empty turn waits for stderr: the
        // reply has come, so the agent exiting meanwhile is not the turn
        // stopping early.
        const state = {
          settled: false,
          text: "",
          live: false,
          banner: null as string | null,
          tools: 0,
          commands: null as Set<string> | null,
          commandsHeard: null as (() => void) | null,
          compacting: false,
          stopping: false,
          deciding: false,
        };
        const startedAt = Date.now();
        const asks = new Map<string, (behavior: string, message?: string, source?: string) => void>();
        let session: any = null;
        // added to the system words when the browser or computer this turn
        // was given cannot reach the agent where it works
        let screenNote = "";

        const stop = () => {
          if (process.platform === "win32") {
            killTree(child.pid, () => child.kill("SIGTERM"));
            return;
          }
          try {
            process.kill(-child.pid!, "SIGTERM");
          } catch {
            try {
              child.kill("SIGTERM");
            } catch {
              /* already gone */
            }
          }
        };

        let compaction: CompactionObserver | undefined;
        const rpc = attachRpc({
          stdin: child.stdin,
          stdout: child.stdout,
          onFrame: (msg, dir) => {
            if (dir === "in" && !state.settled) lastSign = Date.now();
            appendNative(threadId, { dir, source: `${spec.kind}.acp`, msg: dir === "out" ? withoutPictures(msg) : msg }, undefined, hiddenTokens);
          },
          onRequest: (msg) => {
            if (state.settled) return;
            if (msg.method === "session/request_permission") handlePermission(msg);
            else if (spec.formElicitation && msg.method === "elicitation/create") handleElicitation(msg);
            else rpc.replyError(msg.id, -32601, "not supported by this client");
          },
          onNotify: (msg) => {
            if (state.settled) return;
            if (msg.method === "session/update") handleUpdate(msg.params);
            else compaction?.notify(msg);
          },
        });

        // An interrupt goes through the protocol first, so the agent can
        // put its tools down properly. The kill is the backstop.
        //
        // Whoever stopped it is told so once the process has gone, not
        // when the cancel was sent. An agent that acts without asking
        // could otherwise start another tool in the two seconds before
        // the kill, after the person had been told it was stopped (GitHub
        // 220). Anything it was waiting to be allowed is refused now.
        let sessionId: string | null = null;
        // sessions this turn gave up on, which can still talk (see handleUpdate)
        const leftBehind = new Set<string>();
        let exited = false;
        const gone = new Promise<void>((resolve) => child.once("close", () => resolve()));
        void gone.then(() => (exited = true));
        //
        // Before the words have gone (the session still opening) the agent
        // has been told nothing and has nothing to put down, so the turn
        // ends there and then. A compaction is a prompt of its own, and is
        // cancelled like one.
        const cancellingSession = () => sessionId ?? (state.compacting && session?.sessionId ? String(session.sessionId) : null);
        let settleStarted: (() => void) | null = null;
        const settledSignal = new Promise<void>((resolve) => {
          settleStarted = resolve;
        });
        let interruptDone: Promise<void> | null = null;
        const interrupt = async () => {
          if (state.settled) return settleDone;
          if (interruptDone) return interruptDone;
          state.stopping = true;
          for (const finish of [...asks.values()]) finish("deny", "Bloks: the turn was stopped", "turn-ended");
          const cancelling = cancellingSession();
          if (cancelling && !exited) rpc.notify("session/cancel", { sessionId: cancelling });
          if (owner) {
            interruptDone = (async () => {
              // Give the agent a brief window to handle session/cancel (for
              // instance to terminate PTY-detached tool subprocesses outside
              // its own process group) before escalating to group cleanup.
              if (cancelling && !exited && (state.live || state.compacting)) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                await Promise.race([
                  settledSignal,
                  gone,
                  new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, 2_000);
                    timer.unref?.();
                  }),
                ]);
                clearTimeout(timer);
              }
              return settle(false, "interrupted");
            })();
            return interruptDone;
          }
          if (exited) return;
          if (!state.live && !state.compacting) {
            settle(false, "interrupted");
            return;
          }
          setTimeout(stop, 2_000).unref?.();
          await Promise.race([gone, new Promise<void>((resolve) => setTimeout(resolve, 3_000).unref?.())]);
          // one that outlived the kill still ends here, rather than leave
          // the conversation working on a turn nobody can stop again
          if (!state.settled) settle(false, "interrupted");
        };

        const settleImmediate = (ok: boolean, stopReason: string | null) => {
          active.delete(threadId);
          if (state.text.trim()) {
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text: state.text });
          }
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            ok: state.stopping ? false : ok,
            stopReason: state.stopping ? "interrupted" : stopReason,
            cost: null,
          });
          stop();
        };

        const settleWithGroupCleanup = async (
          group: TurnProcess,
          finalOk: boolean,
          finalReason: string | null,
          finalText: string,
          graceful: boolean,
        ) => {
          if (graceful) {
            try { child.stdin.end(); } catch { /* already closed */ }
            await exitOrGrace(child);
          }
          if (process.platform === "win32") killTree(child.pid, () => child.kill("SIGTERM"));
          const confirmed = await group.end(STOP_GRACE_MS);
          if (!confirmed) {
            emit({
              ...base(threadId, turnId),
              type: "runtime.error",
              message: `${spec.name} did not finish stopping its process and the commands it started. This conversation cannot start another turn until they have ended.`,
            });
          }
          completed = true;
          release();
          if (finalText.trim()) {
            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text: finalText });
          }
          emit({
            ...base(threadId, turnId),
            type: "turn.completed",
            ok: confirmed && finalOk,
            stopReason: confirmed ? finalReason : "interrupted",
            cost: null,
          });
        };

        // A turn somebody stopped ends as stopped, whatever the agent made
        // of the cancel: ACP answers one with stopReason "cancelled", which
        // read as the turn failing ("The turn did not finish").
        const settle = (ok: boolean, stopReason: string | null, graceful = false): Promise<void> => {
          if (state.settled) return settleDone;
          state.settled = true;
          settleStarted?.();
          if (watch) clearInterval(watch);
          for (const finish of [...asks.values()]) finish("deny", "Bloks: the turn ended", "turn-ended");
          rpc.failPending(new Error("turn settled"));
          if (!owner) {
            settleImmediate(ok, stopReason);
            return settleDone;
          }
          const finalOk = state.stopping ? false : ok;
          const finalReason = state.stopping ? "interrupted" : stopReason;
          settleDone = settleWithGroupCleanup(owner, finalOk, finalReason, state.text, graceful);
          return settleDone;
        };

        function handleElicitation(msg: any) {
          const { mode, message, requestedSchema } = msg.params ?? {};
          const properties = requestedSchema?.properties ?? {};
          const field = properties.value;
          const confirm = field?.type === "boolean";
          const choices: string[] = field?.type === "string" && Array.isArray(field.enum)
            ? field.enum.filter((value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 160)
            : [];
          const validChoice = choices.length > 0 && choices.length <= 5 && choices.length === field.enum.length
            && new Set(choices.map((choice) => choice.toLowerCase())).size === choices.length;
          // A single confirmation or a listed choice fits a Bloks card.
          // Other forms, especially URLs and free-form input, stay out of it.
          if (state.stopping || mode !== "form" || typeof message !== "string" || !message.trim()
            || message.length > MAX_ACP_FORM_MESSAGE_CHARS || requestedSchema?.type !== "object"
            || Object.keys(properties).length !== 1 || !(confirm || validChoice)) {
            return rpc.reply(msg.id, { action: "cancel" });
          }
          const requestId = newId();
          const finish = (behavior: string, answer?: string, source = "user") => {
            if (!asks.delete(requestId)) return;
            clearTimeout(timer);
            lastSign = Date.now();
            const choice = behavior === "answer" ? choices.find((value) => value.toLowerCase() === answer?.trim().toLowerCase()) : undefined;
            const accepted = confirm ? behavior === "allow" : choice !== undefined;
            rpc.reply(msg.id, accepted ? { action: "accept", content: { value: confirm ? true : choice } } : { action: "decline" });
            emit({ ...base(threadId, turnId), type: "request.resolved", requestId, behavior: accepted ? (confirm ? "allow" : "answer") : "deny", source });
          };
          const timer = setTimeout(() => finish("deny", undefined, "timeout"), 15 * 60_000);
          timer.unref?.();
          asks.set(requestId, finish);
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: confirm ? "permission" : "question",
            tool: confirm ? "acp_confirmation" : "ask_user",
            summary: message,
            ...(confirm ? {} : { choices }),
          });
        }

        // ── agent asks the user for permission ──
        function handlePermission(msg: any) {
          const params = msg.params ?? {};
          const options: any[] = Array.isArray(params.options) ? params.options : [];
          const call = params.toolCall ?? {};
          const labels: unknown[] = Array.isArray(call.rawInput?.options) ? call.rawInput.options : [];
          const question = spec.questionRequests && call.kind === "other" && typeof call.rawInput?.question === "string"
            && options.length > 0 && labels.length === options.length && labels.every((label) => typeof label === "string") && options.every((option) => option?.kind === "allow_once");
          const pick = (kinds: string[]) => options.find((o) => kinds.includes(o?.kind))?.optionId;
          const allowId = pick(["allow_once", "allow_always"]) ?? options[0]?.optionId;
          const denyId = pick(["reject_once", "reject_always"]) ?? options[options.length - 1]?.optionId;

          // After a stop, the answer the protocol gives for a cancelled turn,
          // whatever the agent's mode would have said.
          if (state.stopping) {
            return rpc.reply(msg.id, { outcome: { outcome: "cancelled" } });
          }
          if (!question && config.fullAuto && !turn.untrusted && allowId) {
            return rpc.reply(msg.id, { outcome: { outcome: "selected", optionId: allowId } });
          }

          const requestId = newId();
          // `source` is who settled it: the person, unless the clock or the
          // turn's end did, which the card and the record must not put down
          // as their decision.
          const finish = (behavior: string, message?: string, source = "user") => {
            if (!asks.delete(requestId)) return;
            clearTimeout(timer);
            lastSign = Date.now();
            // The card shows the agent's own labels ("Allow once", "Always
            // allow"), so the answer comes back as that text rather than a
            // bare allow/deny. Match it before falling back, or picking
            // "Allow once" would quietly deny.
            const named = message
              ? options.find((o, index) => String(o?.name ?? "").toLowerCase() === message.trim().toLowerCase()
                || question && String(labels[index]).toLowerCase() === message.trim().toLowerCase())
              : null;
            const optionId = question
              ? (behavior === "answer" || behavior === "allow" ? named?.optionId : undefined)
              : named?.optionId ?? (behavior === "allow" ? allowId : denyId);
            if (question && behavior === "answer" && message && !named) emit({ ...base(threadId, turnId), type: "runtime.error", message: `${spec.name} accepts only the listed answers to this question; no answer was selected.` });
            rpc.reply(
              msg.id,
              optionId
                ? { outcome: { outcome: "selected", optionId } }
                : { outcome: { outcome: "cancelled" } },
            );
            const denied = !optionId || !question && optionId === denyId;
            emit({
              ...base(threadId, turnId),
              type: "request.resolved",
              requestId,
              behavior: denied ? "deny" : question ? "answer" : "allow",
              source,
            });
          };
          const timer = setTimeout(() => finish("deny", undefined, "timeout"), 15 * 60_000);
          timer.unref?.();
          asks.set(requestId, finish);
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: question ? "question" : "permission",
            tool: question ? "ask_user_question" : typeof call.kind === "string" ? call.kind : "tool",
            input: permissionInput(call),
            summary: toolTitle(call),
            // the agent names its own choices, so use its words
            choices: options.map((o) => String(o?.name ?? "")).filter(Boolean).slice(0, 5),
          });
        }

        const handleToolCall = (update: any) => {
          state.tools++;
          const hasId = update.toolCallId !== undefined && update.toolCallId !== null && String(update.toolCallId).length > 0;
          const itemId = hasId ? String(update.toolCallId) : newId();
          const alreadyDone = update.status === "completed" || update.status === "failed";
          if (spec.stallWatch && hasId && !alreadyDone && !openCalls.has(itemId)) {
            openCalls.set(itemId, { name: toolTitle(update), input: permissionInput(update), since: Date.now() });
          }
          const paths = writesOf(update);
          const signature = acpSignature(update);
          emit({
            ...base(threadId, turnId),
            type: "item.started",
            itemType: "tool",
            itemId,
            title: toolTitle(update),
            ...(paths.length ? { paths } : {}),
            // a command writes what it writes, and says nothing of it
            ...(update.kind === "execute" ? { mayWrite: true } : {}),
            ...(signature ? { signature } : {}),
          });
        };

        const handleToolUpdate = (update: any) => {
          const status = update.status;
          if (status !== "completed" && status !== "failed") return;
          const itemId = String(update.toolCallId ?? "");
          openCalls.delete(itemId);
          emit({
            ...base(threadId, turnId),
            type: "item.completed",
            itemType: "tool",
            itemId,
            ok: status === "completed",
          });
        };

        // ── streaming updates ──
        function handleUpdate(params: any) {
          const update = params?.update ?? {};
          // A session the turn has left can still be talking, late, on
          // this same process: a compaction that ran out of time goes on
          // in the old session after the words went to a new one. Its
          // words are not the reply and its usage is not the new
          // session's reading. Once the turn has its session, only that
          // one counts; before, only the ones it gave up on are dropped.
          const from = typeof params?.sessionId === "string" ? params.sessionId : null;
          if (from && (sessionId ? from !== sessionId : leftBehind.has(from))) return;
          if (spec.effortOption && update.sessionUpdate === "config_option_update" && Array.isArray(update.configOptions)) {
            session = { ...session, configOptions: update.configOptions };
            updateCatalog(session);
            return;
          }
          // pi-acp returns its startup listing (pi version, skills,
          // extensions) in session/new's _meta.piAcp.startupInfo and then
          // sends the same text as an agent_message_chunk from a timer
          // after the reply. It arrives after session/prompt has gone out,
          // so the gate below does not catch it and it would be taken for
          // the answer. It comes as one chunk; drop it once, by exact text.
          if (
            state.banner &&
            update.sessionUpdate === "agent_message_chunk" &&
            update.content?.type === "text" &&
            update.content.text === state.banner
          ) {
            state.banner = null;
            return;
          }
          // What the agent can be asked with a slash, which says whether it
          // can compact its own session (pi's /compact), and how full the
          // session is, which the spec has the agent send whenever it
          // changes. Neither is output, so both are read before the gate.
          if (update.sessionUpdate === "available_commands_update") {
            const names = (Array.isArray(update.availableCommands) ? update.availableCommands : [])
              .map((c: any) => (typeof c?.name === "string" ? c.name.replace(/^\//, "") : ""))
              .filter(Boolean);
            state.commands = new Set(names);
            state.commandsHeard?.();
            return;
          }
          if (update.sessionUpdate === "usage_update") {
            const reading = acpReading(update);
            // the compaction reads the old session; what it leaves is what
            // the next request reports
            if (!state.compacting && (reading.used !== null || reading.window !== null)) {
              emit({ ...base(threadId, turnId), type: "context.reading", ...reading });
            }
            return;
          }
          // session/load replays history as the same notifications a live
          // turn uses. Until we have sent session/prompt, none of it is
          // this turn's output. Once stopping, drop late stream chunks too.
          if (!state.live || state.stopping) return;
          switch (update.sessionUpdate) {
            case "agent_message_chunk": {
              const text = update.content?.type === "text" ? String(update.content.text ?? "") : "";
              if (!text) break;
              if (spec.statusText?.test(text.trim())) break;
              state.text += text;
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: text });
              break;
            }
            case "agent_thought_chunk":
              emit({ ...base(threadId, turnId), type: "item.updated", itemType: "reasoning", tokens: null });
              break;
            case "tool_call":
              handleToolCall(update);
              break;
            case "tool_call_update":
              handleToolUpdate(update);
              break;
          }
        }

        let stderr = "";
        child.stderr.on("data", (c) => {
          stderr += c;
          if (stderr.length > 8192) stderr = stderr.slice(-8192);
        });
        /** The last line on stderr saying the engine is out, if any. */
        const stderrReason = () =>
          stderr
            .split("\n")
            .map((line) => line.trim())
            .filter((line) => line && outReason(line))
            .at(-1);
        /**
         * Gives stderr a moment to catch up with a reply on stdout. They
         * are separate pipes, so a reason the agent wrote before replying
         * can still be read after the reply, and on a busy machine it was:
         * the turn read as empty and the backup was never asked (GitHub
         * 233). The wait ends early on a reason or the agent exiting, and
         * whatever reached the pipe by then is read before deciding.
         */
        const stderrCaughtUp = async () => {
          if (!stderrReason() && !exited) {
            await new Promise<void>((resolve) => {
              const done = () => {
                clearTimeout(timer);
                child.stderr.off("data", heard);
                resolve();
              };
              const heard = () => {
                if (stderrReason()) done();
              };
              const timer = setTimeout(done, STDERR_GRACE_MS);
              child.stderr.on("data", heard);
              void gone.then(done);
            });
          }
          await new Promise<void>((resolve) => setImmediate(resolve));
        };
        child.on("error", (e) => {
          if (state.settled) return;
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: describeSpawnError(e, {
              name: spec.name,
              command: cli,
              // the line for this computer, which may be Windows; the
              // spec's own is for the POSIX side of a workplace
              install: installCommand(spec.kind) ?? spec.install,
              signIn: spec.signIn,
            }),
          });
          settle(false, "spawn_error");
        });
        child.on("close", (code) => {
          if (state.settled || state.deciding) return;
          // the kill after a stop is the stop, not the agent giving up
          if (state.stopping) return settle(false, "interrupted");
          emit({
            ...base(threadId, turnId),
            type: "runtime.error",
            message: describeEarlyExit(code, stderr, { name: spec.name, signIn: spec.signIn }),
          });
          settle(false, "exit_before_result");
        });

        /**
         * Ask a resumed session to compact itself, by the agent's own
         * /compact, and say whether it did. The agent lists its commands
         * just after the session opens, so a moment is given for that;
         * one that never lists /compact cannot be asked. What the
         * compaction says is not the reply, so it runs before the turn
         * goes live and its words are dropped like a replay's.
         */
        async function compactSession(id: string): Promise<boolean> {
          if (!state.commands) {
            await new Promise<void>((resolve) => {
              const timer = setTimeout(resolve, COMMANDS_WAIT_MS);
              timer.unref?.();
              state.commandsHeard = () => {
                clearTimeout(timer);
                resolve();
              };
            });
            state.commandsHeard = null;
          }
          if (!state.commands?.has("compact") || state.settled || state.stopping) return false;
          state.compacting = true;
          let running = true;
          try {
            // Subscribe before writing. Notifications and the reply can
            // arrive in the same read. Both share the compaction limit.
            const observer = spec.observeCompaction?.(id);
            compaction = observer;
            const request = rpc.request("session/prompt", { sessionId: id, prompt: [{ type: "text", text: "/compact" }] });
            const asked = observer ? request.then((done) => {
              if ((done?.stopReason ?? "end_turn") !== "end_turn") return false;
              return Promise.race([observer.completed(), settledSignal.then(() => false)]);
            }) : request;
            asked.then(
              () => (running = false),
              () => (running = false),
            );
            const done: any = await within(asked, "compacting the conversation", spec.name, COMPACT_LIMIT_MS);
            if (observer) {
              if (state.stopping || state.settled) return false;
              if (!done) {
                // one not heard from may only be late to start, on a
                // session about to be left
                rpc.notify("session/cancel", { sessionId: id });
                return false;
              }
            } else if (String(done?.stopReason ?? "end_turn") !== "end_turn") return false;
          } catch {
            // one past the limit is still running, on a session about to
            // be left; asked to stop, it spends nothing more there
            if (running) rpc.notify("session/cancel", { sessionId: id });
            return false;
          } finally {
            compaction?.dispose();
            compaction = undefined;
            state.compacting = false;
          }
          emit({ ...base(threadId, turnId), type: "context.compacted", trigger: "manual", before: null, after: null });
          return true;
        }

        const startStallWatch = () => {
          const limitMs = typeof turn.stallMs === "number" ? turn.stallMs : DEFAULT_STALL_MINUTES * 60_000;
          if (!spec.stallWatch || limitMs <= 0) return null;
          const timer = setInterval(() => {
            const now = Date.now();
            if (state.settled || state.stopping || !isStalled({ open: openCalls.size, asking: asks.size, lastSign, now, limitMs })) return;
            const oldest = [...openCalls.values()].sort((a, b) => a.since - b.since)[0];
            emit({ ...base(threadId, turnId), type: "runtime.error", message: describeStall(oldest, now - lastSign) });
            void settle(false, "tool_stalled");
          }, Math.max(250, Math.min(15_000, limitMs / 4)));
          timer.unref?.();
          return timer;
        };
        watch = startStallWatch();

        const cleanup = owner
          ? () => {
              if (!owner.confirmed) {
                if (process.platform === "win32") killTree(child.pid, () => child.kill("SIGTERM"));
                else signalGroup(child, "SIGKILL");
              }
              return owner.end(STOP_GRACE_MS);
            }
          : undefined;
        active.set(threadId, { interrupt, stop, cleanup, turnId, asks });
        emit({ ...base(threadId, turnId), type: "turn.started" });

        (async () => {
          try {
            const client = spec.formElicitation
              ? { ...CLIENT_HELLO, clientCapabilities: { ...CLIENT_HELLO.clientCapabilities, elicitation: { form: {} } } }
              : CLIENT_HELLO;
            const hello: any = await within(rpc.request("initialize", client), "starting up", spec.name);
            await authenticateIfAsked(spec, hello, rpc);
            // An agent that says it takes pictures in a prompt is sent the
            // turn's own (GitHub 365). One that does not still has their
            // paths in the words, to open with its own tools.
            let pictures = hello?.agentCapabilities?.promptCapabilities?.image === true ? pictureBlocks(turn.images) : [];

            const cursor = typeof turn.resumeCursor === "string" ? turn.resumeCursor : null;
            const cwd = turn.cwd ?? homedir();
            // The connectors, over the stdio bridge, because ACP mounts
            // MCP servers as child processes it spawns itself. The key
            // travels as an env variable, never in argv.
            // Working elsewhere, the bridge stays here and the agent there
            // reaches it over HTTP through the gate, which ACP offers only
            // to an agent that says it takes HTTP servers; one that does not
            // goes without its connectors rather than run the bridge there.
            const bridgeThere = (() => {
              if (!turn.place || !turn.integrations?.composio?.key) return null;
              if (hello?.agentCapabilities?.mcpCapabilities?.http !== true) return [];
              const reached = turn.place.mcp("bloks_connectors", {
                transport: "stdio",
                command: process.execPath,
                args: [connectorsHelper()],
                env: {
                  BLOKS_COMPOSIO_KEY: turn.integrations.composio.key,
                  ...(turn.integrations.composio.url ? { BLOKS_COMPOSIO_URL: turn.integrations.composio.url } : {}),
                  ELECTRON_RUN_AS_NODE: "1",
                },
              });
              if (reached) hideHeaders(reached.headers);
              return reached
                ? [{ type: "http", name: "bloks_connectors", url: reached.url, headers: Object.entries(reached.headers).map(([name, value]) => ({ name, value })) }]
                : [];
            })();
            const connectors = bridgeThere
              ? bridgeThere
              : turn.integrations?.composio?.key
              ? [
                  {
                    name: "bloks_connectors",
                    command: process.execPath,
                    args: [connectorsHelper()],
                    env: [
                      { name: "BLOKS_COMPOSIO_KEY", value: turn.integrations.composio.key },
                      ...(turn.integrations.composio.url
                        ? [{ name: "BLOKS_COMPOSIO_URL", value: turn.integrations.composio.url }]
                        : []),
                      { name: "ELECTRON_RUN_AS_NODE", value: "1" },
                    ],
                  },
                ]
              : [];
            const attached = (turn.integrations?.mcpServers ?? []).map((server) => {
              if (turn.place) {
                if (hello?.agentCapabilities?.mcpCapabilities?.http !== true) throw new Error(`${spec.name} does not support HTTP MCP servers, so its selected apps cannot be reached on ${turn.place.label}. The message was not sent.`);
                const reached = turn.place.mcp(server.name, server);
                if (!reached) throw new Error(`${spec.name} could not reach the selected MCP app ${server.name}, so the message was not sent.`);
                hideHeaders(reached.headers);
                return { type: "http", name: server.name, url: reached.url, headers: Object.entries(reached.headers).map(([name, value]) => ({ name, value })) };
              }
              if (server.transport === "http") {
                if (hello?.agentCapabilities?.mcpCapabilities?.http !== true) throw new Error(`${spec.name} does not support the selected HTTP MCP app ${server.name}, so the message was not sent.`);
                hideHeaders(server.headers);
                return { type: "http", name: server.name, url: server.url, headers: Object.entries(server.headers ?? {}).map(([name, value]) => ({ name, value })) };
              }
              const env = Object.entries(server.env ?? {}).filter(([, value]) => value.length > 0);
              hiddenTokens.push(...env.map(([, value]) => value));
              return { name: server.name, command: server.command, args: server.args ?? [], env: env.map(([name, value]) => ({ name, value })) };
            });
            // The agent's browser and computer: the servers Claude Code is
            // handed (screen-servers.ts), as stdio, which ACP asks every
            // agent to take. Working elsewhere they stay here like the
            // connectors, reached over HTTP through the gate, which only an
            // agent that says it takes HTTP servers can do. One that cannot
            // is told below that it has neither, since the system words
            // were written before anyone could know.
            const unreached: string[] = [];
            const screens = Object.entries(spec.mcp === false ? {} : screenServers(turn.integrations)).flatMap(([what, server]): Record<string, unknown>[] => {
              const name = `bloks_${what}`;
              if (turn.place) {
                const reached = hello?.agentCapabilities?.mcpCapabilities?.http === true ? turn.place.mcp(name, { transport: "stdio", ...server }) : null;
                if (!reached) {
                  unreached.push(what);
                  return [];
                }
                hideHeaders(reached.headers);
                return [{ type: "http", name, url: reached.url, headers: Object.entries(reached.headers).map(([header, value]) => ({ name: header, value })) }];
              }
              return [{ name, command: server.command, args: server.args, env: Object.entries(server.env).map(([key, value]) => ({ name: key, value })) }];
            });
            if (turn.integrations?.computer?.token) hiddenTokens.push(turn.integrations.computer.token);
            if (unreached.length) {
              const what = unreached.map((name) => `your ${name}`).join(" or ");
              screenNote = `\n\nA correction to the above: ${spec.name}, working on ${turn.place!.label}, cannot reach ${what} from there this turn (it takes MCP servers there only over HTTP, and does not say it can), so you have no ${unreached.join(" or ")} tools. Your commands and files are not affected. If a task needs ${unreached.length > 1 ? "them" : "it"}, say so plainly.`;
            }
            const mcpServers = [...connectors, ...attached, ...screens];
            const resumeRpc = spec.resumeMethod ?? "session/load";
            session = null;
            if (cursor) {
              try {
                session =
                  (await within(
                    rpc.request(resumeRpc, { cwd, mcpServers, sessionId: cursor }),
                    "reopening the conversation",
                    spec.name,
                  )) ?? {};
                session.sessionId ??= cursor;
              } catch {
                // the agent forgot this session; start a new one below.
                // Anything still to come about the old one is not this turn's.
                leftBehind.add(cursor);
              }
            }
            // Stopped while the conversation was reopening: a load the stop
            // cut short is not a forgotten session, and the process is on
            // its way out, so it is asked for nothing more (no session/new).
            if (state.stopping) return settle(false, "interrupted");
            // The session has grown past the lane's line. An agent with a
            // /compact of its own (pi) compacts it before the words go; one
            // without, or one whose compaction fails, gets a new session
            // told the bounded story instead of the old one at full size.
            if (session && turn.compactFirst && !(await compactSession(String(session.sessionId)))) {
              if (spec.observeCompaction && state.settled) return;
              if (state.stopping) return settle(false, "interrupted");
              leftBehind.add(String(session.sessionId));
              session = null;
            }
            // a cursor that did not lead back to its session is a new one,
            // and is told the story rather than only the words
            let baseWords = cursor && !session && turn.handoff ? turn.handoff : turn.text;
            let freshSession = !session;
            if (freshSession) {
              session = await within(rpc.request("session/new", { cwd, mcpServers }), "opening a session", spec.name);
            }
            sessionId = session?.sessionId ?? null;
            if (!sessionId) throw new Error(`${spec.name} did not open a session`);
            if (!turn.place) noteSessionPlan(session);
            const startupInfo = session?._meta?.piAcp?.startupInfo;
            if (typeof startupInfo === "string" && startupInfo.trim()) state.banner = startupInfo;

            // the agent knows its own model list better than we do
            let model = turn.model;
            let namedEffort: Effort | undefined;
            let swappedFrom: string | null = null;
            // A model the agent will not switch to must not quietly become
            // a turn on whatever model it already had: say so and stop
            // before anything is sent or spent.
            const selectModel = async () => {
              const catalog = updateCatalog(session);
              const resolved = resolveTurnModel(model, catalog, spec, models.default);
              model = resolved.model;
              namedEffort = resolved.namedEffort;
              if (resolved.swappedFrom) swappedFrom = resolved.swappedFrom;
              if (model && model !== catalog?.default && catalog?.options.some((entry) => entry.id === model)) {
                const option = configOption(session);
                try {
                  if (option) {
                    const changed = await within(rpc.request("session/set_config_option", { sessionId, configId: String(option.id), value: model }), "selecting the model", spec.name);
                    session = { ...session, ...changed };
                    if (spec.effortOption && configOption(session)?.currentValue !== model) throw new Error("the agent did not confirm the selected model");
                  } else {
                    await within(rpc.request("session/set_model", { sessionId, modelId: model }), "selecting the model", spec.name);
                  }
                } catch (e) {
                  throw new Error(`${spec.name} could not switch to ${model} (${(e as Error).message}), so the message was not sent. Pick another model, or try again.`);
                }
              }
            };
            await selectModel();
            if (spec.effortOption && !freshSession && !turn.effort && !namedEffort) {
              const option = configOption(session, spec.effortOption);
              const nativeDefault = defaultEfforts.get(configOption(session)?.currentValue);
              // Command Code cannot reset an explicit effort to provider
              // default. Reopen with the story, rather than keep the override.
              if (spec.effortDefault !== undefined && nativeDefault === spec.effortDefault && option && option.currentValue !== nativeDefault && !selectValues(option).some((entry) => entry.value === nativeDefault)) {
                if (!turn.handoff) throw new Error(`${spec.name} needs a conversation handoff to restore its default reasoning effort, so the message was not sent. Start a new conversation.`);
                leftBehind.add(String(sessionId));
                session = await within(rpc.request("session/new", { cwd, mcpServers }), "restoring the default reasoning effort", spec.name);
                sessionId = session?.sessionId ?? null;
                if (!sessionId) throw new Error(`${spec.name} did not open a session`);
                if (!turn.place) noteSessionPlan(session);
                freshSession = true;
                baseWords = turn.handoff;
                await selectModel();
              }
            }
            const getSession = () => session;
            const mergeSession = (changed: any) => (session = { ...session, ...changed });
            const fullAuto = (config.fullAuto && !turn.untrusted) || fullAccess;
            await applyPermissionMode(spec, rpc, getSession, mergeSession, sessionId, fullAuto, (e) => {
              if (state.stopping) return;
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                message: `${spec.name} did not accept full access (${(e as Error).message}), so it may ask before acting.`,
              });
            });
            if (state.stopping) return settle(false, "interrupted");

            if (spec.effortOption) {
              if (freshSession) rememberDefaultEffort(session);
              const currentModelId = configOption(session)?.currentValue;
              if (!freshSession && !turn.effort && !namedEffort && !turn.place && catalogReady && !defaultEfforts.has(currentModelId)) {
                await catalogReady;
              }
              await applyEffortOption(spec, rpc, getSession, mergeSession, sessionId, {
                freshSession,
                turnEffort: turn.effort,
                namedEffort,
                swappedFrom,
                defaultEfforts,
              });
              updateCatalog(session);
            }

            const activeModel = model ?? configOption(session)?.currentValue ?? models.default;
            if (swappedFrom && !turn.person) {
              const activeLabel = models.options.find((o) => o.id === activeModel)?.label ?? activeModel;
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                message: `${spec.name} no longer offers ${swappedFrom} on this account, so this turn runs on ${activeLabel}. Pick one of the models it offers now in this agent's settings.`,
              });
            }

            emit({
              ...base(threadId, turnId),
              type: "session.started",
              sessionId,
              model: activeModel,
            });

            // Stopped while the session was opening, before the agent had
            // been told anything: there is nothing to cancel yet, so not
            // sending is the only way it does not start.
            if (state.stopping) {
              settle(false, "interrupted");
              return;
            }
            state.live = true;
            const prepared = turn.preparation?.freeze().commit();
            const words = prepared?.text ? `${baseWords}\n\n${prepared.text}` : baseWords;
            if (prepared?.images.length && hello?.agentCapabilities?.promptCapabilities?.image === true) {
              pictures = [...pictures, ...pictureBlocks(prepared.images)];
            }
            let result: any;
            // where the reply starts in what the turn has said
            let replyFrom = 0;
            try {
              const pending = rpc.request("session/prompt", {
                sessionId,
                prompt: [{ type: "text", text: turn.system ? `${turn.system}${screenNote}\n\n${words}` : words }, ...pictures],
              });
              turn.preparation?.withoutSteering?.();
              result = await pending;
              prepared?.settle("accepted");
            } catch (error) {
              const next = spec.continuation?.(error);
              if (!next || state.stopping || state.settled || exited || asks.size ||
                  prepared?.text || prepared?.images.length || !turn.takeRetry?.(next.reason)) {
                prepared?.settle("uncertain");
                turn.preparation?.unavailable();
                throw error;
              }
              prepared?.settle("accepted");
              // Tools from the first attempt cannot make silence an answer,
              // nor can what it said before them ("Let me check").
              state.tools = 0;
              replyFrom = state.text.length;
              result = await rpc.request("session/prompt", {
                sessionId, prompt: [{ type: "text", text: next.text }],
              });
            } finally {
              if (!turn.place && !state.stopping) void runPlanProbe(true);
            }
            turn.preparation?.unavailable();
            const usage = result?.usage;
            if (usage) {
              emit({
                ...base(threadId, turnId),
                type: "thread.token-usage.updated",
                input: usageInputTokens(spec, usage),
                output: usage.outputTokens ?? 0,
              });
            }
            // stopped: what the reply came back as says nothing more, and
            // a short or empty one is the stop, not the model failing
            if (state.stopping) return settle(false, "interrupted");
            const reason = String(result?.stopReason ?? "end_turn");
            const ended = reason === "end_turn" || reason === "max_tokens";
            // A turn can end "well" having failed: pi-acp answers end_turn
            // after the provider refused (a daily limit, an empty balance)
            // and keeps the reason. Taken at its word, that was a turn
            // with no reply, no error, and no backup asked.
            const failed = ended && sessionId ? spec.turnError?.(sessionId, startedAt) : null;
            if (failed) {
              emit({ ...base(threadId, turnId), type: "runtime.error", message: `${spec.name} could not answer: ${providerWords(failed)}` });
              settle(false, failed.slice(0, 400));
              return;
            }
            // Or the provider's error came through as the whole reply.
            const reply = state.text.slice(replyFrom);
            if (ended && !state.tools && isErrorReply(reply)) {
              const said = reply.trim();
              state.text = state.text.slice(0, replyFrom);
              emit({ ...base(threadId, turnId), type: "runtime.error", message: `${spec.name} could not answer: ${providerWords(said)}` });
              settle(false, said.slice(0, 400));
              return;
            }
            // A turn that said nothing and did nothing is never an answer.
            // Silence reads as the message being ignored, so say so, with
            // whatever the agent's stderr gave as the reason.
            if (ended && !state.tools && !reply.trim()) {
              state.deciding = true;
              await stderrCaughtUp();
              state.deciding = false;
              if (state.settled) return;
              const why = stderrReason();
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                message: why
                  ? `${spec.name} could not answer: ${providerWords(why)}`
                  : `${spec.name} ended the turn without a reply. Its model may have failed without saying why: check the provider ${spec.name} is set up with, then send this again.`,
              });
              settle(false, why ? why.slice(0, 400) : "empty_turn");
              return;
            }
            settle(ended, reason === "end_turn" ? null : reason, true);
          } catch (e) {
            if (state.settled) return;
            // whatever a request to a process being stopped came back with,
            // the turn was stopped; it did not fail
            if (state.stopping) return settle(false, "interrupted");
            // what went wrong is often in the error's data, not its message
            const data = (e as any)?.data;
            const detail = [data?.details, data?.message].find((d): d is string => typeof d === "string" && d.trim().length > 0);
            const message = (e as Error).message;
            emit({
              ...base(threadId, turnId),
              type: "runtime.error",
              message: detail && !message.includes(detail.trim()) ? `${message}: ${providerWords(detail)}` : message,
            });
            settle(false, "rpc_error");
          }
        })();

        return { turnId };
      };

      const installedVersion = async (): Promise<string | null> => {
        if (spec.probePath && !onPath(cli)) return null;
        if (spec.kind === "pi") return await readPiVersion() || basename(cli);
        return spec.probePath ? basename(cli) : readVersion(cli);
      };
      const piSignedIn = async (refresh: Promise<void> | undefined): Promise<boolean | undefined> => {
        // Give an initial lookup or a changed profile a short chance to
        // finish. A slow probe reports again through onCatalogChange.
        const pending = refresh ?? (piAuthenticated === undefined ? catalogReady : undefined);
        if (pending) await within(pending, "checking the model catalog", spec.name, 750).catch(() => {});
        return piAuthenticated;
      };
      const hasLocalSignIn = () => {
        const hasKey = (spec.keyEnv ?? []).some((k) => input.environment[k] || process.env[k]);
        if (hasKey) return true;
        if (ownSetup) return existsSync(join(isolatedOpencodePaths().opencodeDataDir, "auth.json"));
        return (spec.authFiles ?? []).some((file) => existsSync(join(homedir(), file)));
      };
      const signedInState = async (): Promise<boolean | undefined> => {
        const refresh = freshenCatalog();
        if (spec.kind === "pi") return piSignedIn(refresh);
        if (hasLocalSignIn()) return true;
        if (spec.signInCheck) return askSignedIn();
        const canCheckAuth = Boolean(spec.keyEnv?.length || spec.authFiles?.length || ownSetup);
        return spec.signInOptional || !canCheckAuth ? undefined : false;
      };
      const snapshot = async (): Promise<ProviderSnapshot> => {
        widenPath();
        const reported = await installedVersion();
        if (!reported) return { state: "unavailable", reason: `\`${cli}\` CLI not found` };
        const version = `${spec.name} ${reported}`;
        const old = tooOld(spec, reported);
        if (old) return { state: "unavailable", reason: old, version };
        return { state: "available", version, authenticated: await signedInState() };
      };

      // The sign-in check is another process, and the engines are looked
      // at whenever a screen asks, so its answer is kept a little while.
      let signInSeen: { at: number; value: boolean | undefined } | null = null;
      const askSignedIn = async (): Promise<boolean | undefined> => {
        const check = spec.signInCheck!;
        if (signInSeen && Date.now() - signInSeen.at < SIGN_IN_TTL_MS) return signInSeen.value;
        const value = await new Promise<boolean | undefined>((resolve) => {
          const launch = launchSpec(cli, check.args);
          execFile(
            launch.command,
            launch.args,
            { timeout: 8_000, windowsHide: true, windowsVerbatimArguments: launch.windowsVerbatimArguments, env: childEnv() },
            // a check that failed outright still printed why, often enough
            (_err, stdout, stderr) => resolve(signInFromOutput(check, `${stdout}\n${stderr}`)),
          );
        });
        signInSeen = { at: Date.now(), value };
        return value;
      };

      return {
        instanceId,
        driverKind: spec.kind,
        displayName: input.displayName ?? spec.name,
        enabled: input.enabled,
        models,
        snapshot,
        catalogReady,
        ...(spec.reprobeCatalog
          ? {
              refreshCatalog: () => runCatalogProbe(true),
              onCatalogChange: (listener: () => void) => {
                catalogListeners.add(listener);
                return () => catalogListeners.delete(listener);
              },
            }
          : {}),
        ...(spec.planUsage
          ? {
              planUsage: (account = MAIN_ACCOUNT) => {
                if (account !== MAIN_ACCOUNT) return null;
                if (models.checkedAt || latestPlan) void runPlanProbe(false);
                return latestPlan;
              },
            }
          : {}),
        adapter: {
          provider: spec.kind,
          // images: handed the turn's pictures, which go on only to an
          // agent whose initialize says it takes them (pictureBlocks)
          capabilities: {
            sessionModelSwitch: "in-session", compactsFirst: true, images: true,
            ...(spec.continuation ? { inSessionRetry: true } : {}),
            ...(spec.efforts ? { efforts: spec.efforts } : {}),
            screens: spec.mcp === false ? NO_SCREENS : ALL_SCREENS,
          },
          sendTurn,
          interruptTurn: async (threadId) => active.get(threadId)?.interrupt(),
          respondToRequest: async (threadId, requestId, decision) => {
            const finish = active.get(threadId)?.asks.get(requestId);
            if (!finish) throw new Error("no such pending request");
            finish(decision.behavior, decision.message);
          },
          hasSession: (threadId) => active.has(threadId),
          stopAll: async () => {
            await Promise.all([...active.values()].map((turn) => (spec.groupCleanup ? turn.interrupt() : Promise.resolve(turn.stop()))));
          },
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        dispose: async () => {
          disposed = true;
          const turns = [...active.values()];
          for (const turn of turns) {
            if (spec.groupCleanup) void turn.interrupt();
            else turn.stop();
          }
          listeners.clear();
          catalogListeners.clear();
          await engines.end();
          await Promise.all(turns.map((turn) => turn.cleanup?.()));
        },
      };
    },
  };
}

/** Every ACP agent Bloks knows how to launch. */
export const ACP_SPECS: readonly AcpSpec[] = [
  {
    kind: "commandcode",
    name: "Command Code",
    // The full name works on Windows too, where cmd is the system shell.
    command: "command-code",
    args: ["acp"],
    install: "npm i -g --prefix ~/.local command-code",
    signIn: "run `command-code login` in a terminal",
    keyEnv: ["COMMAND_CODE_API_KEY"],
    authFiles: [".commandcode/auth.json"],
    authMethod: "command-code-cli",
    permissionModes: { default: "default", fullAuto: "bypass" },
    effortOption: "effort",
    effortDefault: "default",
    efforts: EFFORTS,
    questionRequests: true,
    probeModels: true,
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto" }],
    },
  },
  {
    kind: "devin",
    name: "Devin",
    command: "devin",
    args: ["acp"],
    install:
      process.platform === "win32"
        ? "irm https://static.devin.ai/cli/setup.ps1 | iex"
        : "curl -fsSL https://cli.devin.ai/install.sh | bash",
    signIn: "run `devin auth login` in a terminal",
    // `devin acp` reads this before the login `devin auth login` stored
    keyEnv: ["WINDSURF_API_KEY"],
    // where that login lives on macOS/Linux and on Windows; one moved by
    // XDG_DATA_HOME is for the CLI itself to report
    authFiles: [".local/share/devin/credentials.toml", "AppData/Roaming/devin/credentials.toml"],
    signInCheck: { args: ["auth", "status"], signedOut: /not logged in/i, signedIn: /logged in/i },
    // "accept-edits" (its "Code" mode) is where a new ACP session starts;
    // it asks before shell commands, like Claude Code's acceptEdits here
    permissionModes: { default: "accept-edits", fullAuto: "bypass" },
    effortOption: "thought_level",
    // Devin's no-thinking level is Off here
    effortValues: { off: "none" },
    efforts: EFFORTS,
    // Devin's anchor says Medium even when its separate selector is Max.
    // Only the lead's words go; a Fusion sidekick keeps its level.
    modelLabel: (label) => {
      const split = label.indexOf(" + ");
      const lead = split < 0 ? label : label.slice(0, split);
      return lead.replace(/ (?:No Thinking|None|Low|Medium|High|XHigh|Max)(?: Thinking)?$/, "") + (split < 0 ? "" : label.slice(split));
    },
    // the account's plan and team settings decide its models
    probeModels: true,
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto" }],
    },

    // A retryable empty response can follow completed tools. Continue
    // where they left off, without sending the request or pictures again.
    continuation(error) {
      if (!(error instanceof RpcResponseError) || error.code !== -32021 || !("data" in error)) return;
      const data = error.data as Record<string, unknown> | null;
      if (data?.["cognition.ai/errorKind"] !== "empty_response" || data["cognition.ai/retryable"] !== true) return;
      return {
        reason: "The model ended its turn without a response",
        text: "Continue from where you stopped. Check what is already done before repeating any action.",
      };
    },

    // What Devin says of a compaction comes as an ordinary message, just
    // after the notification that it is over. It is not the reply.
    statusText: /^(?:Context compacted|Compaction cancell?ed|Nothing to compact)\.?$/,

    // The /compact response acknowledges the command. The work can
    // start later, and a prompt before it finishes cancels it.
    observeCompaction(sessionId) {
      let heard = false;
      let finish!: (ok: boolean) => void;
      const result = new Promise<boolean>((resolve) => { finish = resolve; });
      let timer: ReturnType<typeof setTimeout> | undefined;
      return {
        notify({ method, params }) {
          if (method !== "_cognition.ai/compaction" || params?.sessionId !== sessionId) return;
          const status = params.status;
          if (typeof status !== "string" || !["started", "completed", "failed", "canceled", "cancelled"].includes(status)) return;
          heard = true;
          clearTimeout(timer);
          if (status !== "started") finish(status === "completed");
        },
        completed() {
          // Nothing to compact can be silent. Never report success on
          // silence, or start the grace timer if we already heard back.
          if (!heard) {
            timer = setTimeout(() => finish(false), 2_000);
            timer.unref();
          }
          return result;
        },
        dispose() {
          clearTimeout(timer);
          finish(false);
        },
      };
    },
  },
  {
    kind: "opencode",
    name: "OpenCode",
    command: "opencode",
    args: ["acp"],
    install: "npm i -g --prefix ~/.local opencode-ai",
    signIn: "run `opencode auth login` to connect a provider",
    // it manages its own provider credentials; nothing of ours to pass
    authFiles: [".local/share/opencode/auth.json"],
    // OpenCode Zen's free models need no provider at all
    signInOptional: true,
    // placeholder until session/new reports the real catalog, which for
    // opencode depends entirely on which providers are connected
    probeModels: true,
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto" }],
    },
  },
  {
    kind: "grokCli",
    name: "Grok CLI",
    command: "grok",
    // The permission mode is stated on every run: the CLI's own config
    // file can flip it to auto-approve, and a session that never asks is
    // something the user should have chosen in Bloks, not inherited from
    // a dotfile.
    args: [],
    turnArgs: ({ fullAuto, model, effort }) => [
      "--permission-mode",
      fullAuto ? "bypassPermissions" : "default",
      ...(model ? ["-m", model] : []),
      ...(effort ? ["--reasoning-effort", effort] : []),
      "agent",
      "stdio",
    ],
    // What it has always been given. Its own models differ (some have
    // xhigh, some stop at high) and the ACP catalog does not say which.
    efforts: ["low", "medium", "high"],
    install: "curl -fsSL https://x.ai/cli/install.sh | bash",
    signIn: "run `grok login` in a terminal",
    // it binds the grok.com subscription; an inherited API key would move
    // the bill to pay-as-you-go without anyone deciding that
    scrubEnv: ["XAI_API_KEY"],
    authFiles: [".grok/auth.json"],
    // asked at startup, so a new Grok shows up without a Bloks release
    probeModels: true,
    models: {
      default: "grok-4.7",
      options: [
        { id: "grok-4.7", label: "Grok 4.7" },
        { id: "grok-4.6", label: "Grok 4.6" },
        { id: "grok-4.5", label: "Grok 4.5" },
        { id: "grok-build-0.1", label: "Grok Build 0.1" },
      ],
    },
  },
  {
    kind: "cursor",
    name: "Cursor",
    // The Cursor CLI, never the editor: `cursor` opens a window, and
    // `agent`, the newer name the installer also writes, is too common a
    // word to trust as a sign that this is Cursor's. `acp` is the
    // documented (if hidden) subcommand that speaks ACP over stdio.
    command: "cursor-agent",
    args: ["acp"],
    install: "curl https://cursor.com/install -fsS | bash",
    signIn: "run `cursor-agent login` in a terminal",
    // a key saved for agents in Bloks under Cursor's own names is used;
    // otherwise the CLI's own login is
    keyEnv: ["CURSOR_API_KEY", "CURSOR_AUTH_TOKEN"],
    // its login lives in the keychain, so ask the CLI itself
    signInCheck: {
      args: ["status"],
      signedOut: /not (?:logged|signed) in|logged out|unauthenticated|no (?:active )?(?:login|session)/i,
      signedIn: /logged in|signed in|authenticated/i,
    },
    // Cursor's documented ACP flow authenticates between initialize and
    // session/new
    authMethod: "cursor_login",
    // the models a Cursor account can use differ by plan, and the
    // session says which
    probeModels: true,
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto" }],
    },
  },
  {
    kind: "cline",
    name: "Cline",
    command: "cline",
    args: ["--acp"],
    mcp: false,
    // Nothing is approved without asking in ACP mode unless this says so;
    // only the person's Full auto in Bloks does.
    turnArgs: ({ fullAuto }) => (fullAuto ? ["--auto-approve", "true"] : []),
    // the first release Bloks is known to work with over ACP
    minVersion: "3.0.68",
    install: "npm i -g --prefix ~/.local cline",
    signIn: "run `cline auth` in a terminal",
    keyEnv: ["CLINE_API_KEY"],
    authFiles: [".cline/data/settings/providers.json"],
    // Cline can also sign in inside the session, and keeps that login
    // where no documented file shows it, so no file is "unknown", not
    // "signed out"
    signInOptional: true,
    // whichever provider Cline is set up with decides its catalog
    probeModels: true,
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto" }],
    },
  },
  {
    kind: "geminiCli",
    name: "Gemini CLI",
    command: "gemini",
    args: ["--acp"],
    install: "npm i -g --prefix ~/.local @google/gemini-cli",
    signIn: "connect a Gemini key in Settings or run `gemini` to sign in with Google",
    // if a Gemini key is connected in Bloks the CLI picks it up, so one
    // credential covers both the chat engine and the agent
    keyEnv: ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
    authFiles: [".gemini/oauth_creds.json"],
    probeModels: true,
    models: {
      default: "auto",
      options: [
        { id: "auto", label: "Auto" },
        { id: "gemini-3.1-pro-preview", label: "Gemini 3.1 Pro" },
        { id: "gemini-3.8-flash", label: "Gemini 3.8 Flash" },
        { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite" },
      ],
    },
  },
  {
    kind: "pi",
    name: "Pi",
    // pi-acp --version starts a session. Check the adapter on PATH and
    // ask Pi itself for the version used by the engine updater.
    command: "pi-acp",
    versionCli: () => process.env.PI_ACP_PI_COMMAND || "pi",
    args: [],
    mcp: false,
    probePath: true,
    // pi serves whatever providers its own settings connect, so the
    // catalog is pi's, not ours to guess
    probeModels: true,
    install: "npm i -g --prefix ~/.local --ignore-scripts @earendil-works/pi-coding-agent pi-acp",
    signIn: "connect a provider with `pi-acp --terminal-login`",
    // Workplace sign-in checks and copies need Pi's default sign-in file.
    authFiles: [".pi/agent/auth.json"],
    minVersion: "0.84.3",
    reprobeCatalog: true,
    catalogFiles: () => {
      const configured = process.env.PI_CODING_AGENT_DIR;
      const dir = configured?.startsWith("~/") ? join(homedir(), configured.slice(2))
        : configured || join(homedir(), ".pi", "agent");
      return ["auth.json", "models.json", "settings.json"].map((file) => join(dir, file));
    },
    effortOption: "thought_level",
    efforts: EFFORTS,
    keepResumedEffort: true,
    // pi-acp's word that pi is retrying a failed request, and that it
    // stopped; neither is the reply
    statusText: /^(?:Retrying(?: \(attempt \d+\/\d+, waiting \d+s\))?\.\.\.|Retry finished, resuming\.)$/,
    turnError: (sessionId, since) => piTurnError(sessionId, since),
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto", efforts: [] }],
    },
  },
  {
    kind: "omp",
    name: "Oh My Pi",
    command: "omp",
    args: ["acp"],
    // The person's OMP configuration may default to yolo. Let Bloks
    // decide approvals unless the owner explicitly chose Full Access.
    turnArgs: ({ fullAccess }) => ["--approval-mode", fullAccess ? "yolo" : "always-ask"],
    formElicitation: true,
    minVersion: "19.4.0",
    install: installCommand("omp")!,
    signIn: "run `omp login` in a terminal to connect a model provider",
    // The credential database can exist even when no account is connected.
    // OMP can instead say whether it has usable models without sharing keys.
    signInCheck: {
      args: ["models", "--json", "--no-extensions"],
      signedOut: /"models"\s*:\s*\[\s*\]/,
      signedIn: /"models"\s*:\s*\[\s*\{/,
    },
    probeModels: true,
    reprobeCatalog: true,
    effortOption: "thought_level",
    effortDefault: "auto",
    efforts: EFFORTS,
    keepResumedEffort: true,
    models: {
      default: "auto",
      options: [{ id: "auto", label: "Auto" }],
    },
  },
  {
    kind: "antigravity",
    name: "Antigravity",
    command: "agy",
    args: ["acp"],
    turnArgs: ({ fullAuto, fullAccess }) => (fullAuto || fullAccess ? ["--dangerously-skip-permissions"] : []),
    efforts: ["low", "medium", "high", "xhigh"],
    effortOption: "thought_level",
    permissionModes: { default: "default" },
    resumeMethod: "session/resume",
    minVersion: "1.5.13",
    probeModels: true,
    groupCleanup: true,
    stallWatch: true,
    keepResumedEffort: true,
    addCachedReads: true,
    reprobeCatalog: true,
    planName: antigravityPlanName,
    planUsage: {
      args: ["-p", "/usage", "--output-format", "json"],
      parse: parseAntigravityPlanUsage,
    },
    signIn: "run `agy` once to sign in with Google",
    install: installCommand("antigravity") ?? "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    unlistedModel: resolveAntigravityModel,
    models: ANTIGRAVITY_FALLBACK_MODELS,
  },
];
