// One driver for every provider that speaks OpenAI's /chat/completions.
//
// This started as the Grok driver and grew a spec argument, because
// Gemini, Kimi, Llama, DeepSeek, Mistral, Groq, OpenRouter and Ollama all
// answer the same two endpoints. Unlike the CLI drivers this one is
// transcript-replay: the server hands it the folded thread history each
// turn (SendTurnInput.transcript) and it emits token-level content.delta.
//
// Model lists are fetched from GET /models rather than hardcoded. Labs
// rename models faster than anyone ships a release, so a baked-in catalog
// is wrong within weeks; the spec's list is only the fallback for when
// that call cannot be made.
import { execFile } from "node:child_process";

import type {
  DriverCreateInput,
  ModelCatalog,
  ProviderDriver,
  ProviderInstance,
  ProviderSnapshot,
  RuntimeEvent,
  RuntimeEventListener,
  SendTurnInput,
  FrozenPreparation,
} from "../contracts.ts";
import { callMcpTool, listMcpTools, type McpAccess } from "../composio.ts";
import { MemoryChanged, newEventId, newId } from "../contracts.ts";
import { sendableHeaders, type ProviderSpec } from "../providers.ts";
import { CREDITS_KIND, CreditsEmpty, EMPTY_WORDS, serviceWords, type CompatAccess } from "../credits.ts";
import { tagHeaders, type CallTags } from "../bloks-ai.ts";
import { appendNative } from "./native.ts";
import { BOAT_API } from "../boat.ts";
import { callSignature } from "../repeats.ts";
import { PERSON_REPLY_TOOL } from "../person-turn.ts";
import type { TurnImage } from "../attachments.ts";
import { MOVE_TOOL } from "../room-topics.ts";
import { CLOUD_ONLY, NO_SCREENS } from "../screens.ts";
import { clampEffort, type Effort } from "../effort.ts";

export interface CompatConfig {
  url: string;
  apiKeyEnv: string;
  /** The owner switched tools on for this instance. Read only for a spec
   * that leaves them to the owner (ProviderSpec.toolsOptIn). */
  tools?: boolean;
  /** The person says the model behind this URL sees pictures (a custom
   * endpoint's switch), so a turn's attached images go to it as pictures. */
  vision?: boolean;
  /** Headers the host wants beyond the key (a custom endpoint's, GitHub
   * 486), sent on every request to it. Values can be credentials. */
  headers?: Record<string, string>;
  /** The person says the model behind this URL takes a reasoning effort
   * (a custom endpoint's switch), so its agents get the effort picker and
   * a turn is sent the level as `reasoning_effort`. */
  effort?: boolean;
}

/**
 * The levels sent as OpenAI's `reasoning_effort` to a host whose owner
 * says its model takes one. Low, medium and high are the three every
 * server that takes the field agrees on (OpenAI's reasoning models, vLLM
 * and Groq for gpt-oss, Gemini's compatible API, the gateways that pass
 * it on); "none", "minimal" and "xhigh" are each one vendor's, and a
 * model that does not know a level refuses the request outright.
 */
export const COMPAT_EFFORTS: readonly Effort[] = ["low", "medium", "high"];

/** A turn's words with its pictures beside them, in the shape the chat
 * API takes: a text part, then one image part each, sent inline as data
 * URLs since the server at the other end cannot read our disk. llama.cpp
 * takes exactly this when its model was started with a vision projector. */
export function withImages(text: string, images: readonly TurnImage[] | undefined) {
  if (!images?.length) return text;
  return [
    { type: "text", text },
    ...images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.mime};base64,${image.data}` } })),
  ];
}

/** The same messages for the native copy, each picture written as its
 * size. Its bytes say nothing about the wire format, and pictures written
 * whole would fill the file in an afternoon. */
function described(messages: Array<{ role: string; content: unknown }>) {
  return messages.map((m) =>
    Array.isArray(m.content)
      ? {
          ...m,
          content: m.content.map((part: any) =>
            part?.type === "image_url" && typeof part.image_url?.url === "string"
              ? { ...part, image_url: { url: `${part.image_url.url.slice(0, part.image_url.url.indexOf(",") + 1)}(${part.image_url.url.length} characters)` } }
              : part,
          ),
        }
      : m,
  );
}

/** How long a streamed reply may go without a byte before it is treated
 * as dead. Generous: some providers pause while a long tool call is
 * planned, but none go quiet for this long and come back. Tests shorten
 * it through the environment. */
const STREAM_IDLE_MS = Number(process.env.BLOKS_STREAM_IDLE_MS) || 90_000;
/** One round of the tool loop, which does not stream: a whole answer. */
const ROUND_TIMEOUT_MS = 5 * 60_000;

/** How long a fetched model list is trusted before we look again. */
const CATALOG_TTL_MS = 10 * 60_000;
/** How long a model list that could not be had is left before the next
 * look, so a host that refuses it is not asked again on every glance at
 * the picker. Retry in Settings does not wait for it. */
const CATALOG_RETRY_MS = 60_000;
/** How long the model list may take. */
const CATALOG_TIMEOUT_MS = 8_000;

/**
 * A provider's own short words about a request it refused, from the JSON
 * body when there is one: OpenAI's `error.message` (which most gateways
 * copy), Anthropic's, a bare `error` or `message`, FastAPI's `detail`.
 * A page of HTML is nobody's words. One line, and short, since it is
 * shown on a settings row; empty when there is nothing worth showing.
 */
export function providerSaid(body: string): string {
  let said = "";
  const text = (value: unknown) => (typeof value === "string" ? value : "");
  try {
    const parsed = JSON.parse(body) as any;
    const error = parsed?.error;
    const detail = parsed?.detail;
    said =
      text(error) ||
      text(error?.message) ||
      text(parsed?.message) ||
      text(detail) ||
      (Array.isArray(detail) ? text(detail[0]?.msg) : "") ||
      (Array.isArray(parsed?.errors) ? text(parsed.errors[0]?.message) : "");
  } catch {
    said = /^\s*</.test(body) ? "" : body;
  }
  // eslint-disable-next-line no-control-regex
  const line = said.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\s+/g, " ").trim();
  return line.length > 200 ? `${line.slice(0, 199).trimEnd()}…` : line;
}

/** Ends with a full stop unless it already ends a sentence. */
const sentence = (words: string) => (/[.!?…]$/.test(words) ? words : `${words}.`);

/** What a model list that was refused says: the status, then the
 * provider's own words. "HTTP 400. anthropic-version: header is required." */
export function catalogFailure(status: number, body: string): string {
  const said = providerSaid(body);
  return `HTTP ${status}.${said ? ` ${sentence(said)}` : ""}`;
}

/** Turns "meta-llama/llama-4-maverick" into "Llama 4 Maverick". */
function labelFor(id: string): string {
  const free = /:free$/i.test(id);
  const tail = (id.split("/").pop() ?? id).replace(/:free$/i, "");
  const label = tail
    .replace(/[-_]/g, " ")
    .replace(/\b(gpt|ai|llm|fp8|moe)\b/gi, (s) => s.toUpperCase())
    .replace(/\b[a-z]/g, (s) => s.toUpperCase())
    .trim();
  return free ? `${label} (free)` : label;
}

/**
 * Narrows a provider's raw model list to something a picker can hold.
 * OpenRouter alone lists hundreds; without this the rail is unusable.
 */
export function chooseModels(
  spec: ProviderSpec,
  ids: string[],
  /** Ids the provider says can call tools, when it says. An agent needs
   * tools, so a free model that cannot use them is not worth offering. */
  toolCapable?: Set<string>,
  /** When each model was added, in seconds, when the provider says. */
  created?: Map<string, number>,
): ModelCatalog | null {
  const clean = [...new Set(ids.filter((id) => typeof id === "string" && id))]
    // embeddings, images and audio are not chat models
    .filter((id) => !/embed|whisper|tts|guard|moderation|image|vision-only|rerank/i.test(id));
  if (!clean.length) return null;
  // An agent sends tools on every turn, so a model the provider says
  // cannot take them would fail the first message. Only when it says.
  const usable = toolCapable ? clean.filter((id) => toolCapable.has(id)) : clean;
  if (!usable.length) return null;
  // With free slots, free models are listed together after the paid ones
  // rather than scattered through the shortlist. A gateway's routing
  // variant (OpenRouter's ":batch", ":nitro" and the rest) of a model that
  // is listed anyway is the same model twice, and the plain one is the one
  // an agent wants. Named suffixes only: Ollama's "qwen3:8b" is a size.
  const listed = new Set(usable);
  const variant = (id: string) => {
    const m = /^(.+):(batch|nitro|floor|online|thinking|extended|exacto|beta)$/i.exec(id);
    return Boolean(m && listed.has(m[1]));
  };
  const pool = usable.filter((id) => !variant(id) && !(spec.freeSlots && /:free$/i.test(id)));

  const limit = spec.limit ?? 20;
  const ranked = spec.prefer?.length ? byFamily(spec, pool, limit, created) : [];
  const shortlist = ranked.length ? ranked : [...pool].sort().slice(0, limit);

  // keep the configured default if the provider still serves it, so a
  // refresh never silently moves an agent onto a different model
  // Free models, in their own slots after the paid shortlist, preferred
  // families first. They would otherwise never make the cut: the paid
  // flagship of every preferred family ranks ahead of them.
  const rankOf = (id: string) => {
    const r = spec.prefer?.findIndex((re) => re.test(id)) ?? -1;
    return r === -1 ? Number.MAX_SAFE_INTEGER : r;
  };
  const free = spec.freeSlots
    ? usable
        .filter((id) => /:free$/i.test(id))
        .sort((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b))
        .slice(0, spec.freeSlots)
    : [];

  // A key that only reaches free models still gets a picker.
  if (!shortlist.length && !free.length) return null;
  const preferredDefault = shortlist.includes(spec.models.default)
    ? spec.models.default
    : (shortlist[0] ?? free[0]);
  return {
    default: preferredDefault,
    options: [...shortlist, ...free].map((id) => ({ id, label: labelFor(id) })),
  };
}

/**
 * The shortlist for a provider that lists families: every family gets a
 * turn before any family gets a second one. Ranked family by family and
 * cut at the limit, the first family alone filled it: OpenRouter serves
 * dozens of Google models that take tools, so a sign-in that reaches
 * every lab offered Gemini and nothing else.
 *
 * Within a family the models this app names in its own catalog go first,
 * then the newest, so a family's turn goes to its current flagship rather
 * than to whatever sorts first by name. The result reads lab by lab, in
 * the order the spec prefers them.
 */
function byFamily(spec: ProviderSpec, pool: string[], limit: number, created?: Map<string, number>): string[] {
  const prefer = spec.prefer ?? [];
  const named = new Set(spec.models.options.map((o) => o.id));
  const families: string[][] = prefer.map(() => []);
  for (const id of pool) {
    const rank = prefer.findIndex((re) => re.test(id));
    if (rank !== -1) families[rank].push(id);
  }
  for (const family of families) {
    family.sort(
      (a, b) =>
        Number(named.has(b)) - Number(named.has(a)) ||
        (created?.get(b) ?? 0) - (created?.get(a) ?? 0) ||
        a.localeCompare(b),
    );
  }
  const picked = new Set<string>();
  for (let turn = 0; picked.size < limit && families.some((f) => f.length > turn); turn++) {
    for (const family of families) {
      if (picked.size >= limit) break;
      if (turn < family.length) picked.add(family[turn]);
    }
  }
  return families.flatMap((family) => family.filter((id) => picked.has(id)));
}

// ── the tool loop ──────────────────────────────────────────────────────
// API models get tools the same way people do: a list of functions, and a
// conversation that grows as they use them. Two are always offered; the
// computer pair appears when the agent actually has a computer. Iterations
// are non-streaming on purpose: accumulating fragmented tool_call deltas
// is where OpenAI-compatible gateways disagree with each other most, and
// a wrong reassembly silently corrupts arguments.

/** Tokens a response used, and its price when the provider put one in
 * the response itself. */
interface Usage {
  input: number;
  output: number;
  /** Of `input`, what the provider read from its cache, when it says. */
  cached: number;
  cost?: number;
}

/** A turn's price so far, added up over its requests, and the tokens
 * behind them, which price the turn from a list when the provider put
 * no price on it (server/model-prices.ts). */
interface Spent {
  cost: number;
  priced: boolean;
  input: number;
  output: number;
  cached: number;
}

/**
 * What a response's usage says. Some providers price each answer in the
 * response itself (OpenRouter does, as usage.cost, in dollars), and that
 * price is the only one an engine like this has: the rest say tokens and
 * nothing else, and their turns are counted without a price rather than
 * as free (server/usage.ts). Bloks AI's own service is never read for
 * one, whatever it sends: it is an allowance, not a bill.
 */
function readUsage(raw: any, priced: boolean): Usage | null {
  if (!raw || typeof raw !== "object") return null;
  const input = count(raw.prompt_tokens);
  // where each provider says what it read from its cache: OpenAI's shape
  // (xAI and Gemini follow it), DeepSeek's own, and Moonshot's
  const cached = count(raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? raw.cached_tokens);
  const usage: Usage = { input, output: count(raw.completion_tokens), cached: Math.min(input, cached) };
  if (priced && typeof raw.cost === "number" && Number.isFinite(raw.cost) && raw.cost >= 0) usage.cost = raw.cost;
  return usage;
}

/** A token count as a provider wrote it, or nothing. */
const count = (value: unknown) => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);

function addPrice(spent: Spent, usage: Usage | null) {
  if (!usage) return;
  spent.input += usage.input;
  spent.output += usage.output;
  spent.cached += usage.cached;
  if (usage.cost === undefined) return;
  spent.cost += usage.cost;
  spent.priced = true;
}

/** What turn.completed says the turn cost: its price, or null for none. */
const priceOf = (spent: Spent) => (spent.priced ? spent.cost : null);

const MAX_TOOL_ROUNDS = 10;
const ASK_TIMEOUT_MS = 15 * 60_000;
const UNANSWERED =
  "Nobody answered in time. Use your best judgment and continue.";

/**
 * Whether a refused round was refused for its tools. A host whose model
 * cannot call them says so with a 4xx that names them: Ollama's "does
 * not support tools", vLLM's "auto" tool choice that needs a flag, a
 * gateway that will not take a `tool` message. A bad key, an empty
 * balance or a rate limit is another problem and keeps its own words.
 */
/** Whether a refused request was refused for the reasoning effort it
 * carried: a 4xx that names it, as a model that thinks not at all says
 * "reasoning_effort is not supported with this model". */
export function refusedEffort(status: number, body: string): boolean {
  if (status < 400 || status >= 500) return false;
  if (status === 401 || status === 402 || status === 403 || status === 408 || status === 429) return false;
  return /reasoning/i.test(body);
}

export function refusedTools(status: number, body: string): boolean {
  if (status < 400 || status >= 500) return false;
  if (status === 401 || status === 402 || status === 403 || status === 408 || status === 429) return false;
  return /tool|function/i.test(body);
}


/** For the lead of a room whose owner lets it route work into topics, on
 * the turns that may (SendTurnInput.routesTopics): what `bloks topic move`
 * is to an engine with a shell. The workspace holds it to the same rules. */
const MOVE_TO_TOPIC = {
  type: "function",
  function: {
    name: MOVE_TOOL,
    description:
      "Move a person's message from this room's main stream into one of its open topics, or into a new topic opened for it, and wake the agents who work there with it. Only for work that belongs in a topic; the move is said in the room for everyone.",
    parameters: {
      type: "object",
      properties: {
        message_id: { type: "string", description: "The message to move, by the id you were given with it. Leave it out for the one you are answering." },
        topic_id: { type: "string", description: "The open topic it belongs in, by its id. Leave it out to open a new one." },
        new_title: { type: "string", description: "A short title, to open a new topic for it instead" },
        category: { type: "string", description: "For a new topic: the heading it goes under, if the room uses them" },
        agents: { type: "array", items: { type: "string" }, description: "Wake only these agents of the topic's, by name. Leave it out to wake them all." },
      },
    },
  },
};

function toolSchemas(hasComputer: boolean, hasSandbox: boolean) {
  const tools: any[] = [
    {
      type: "function",
      function: {
        name: "ask_user",
        description:
          "Ask the person you work for a question and wait for their answer. Use it for decisions that are genuinely theirs: preferences, missing facts, sign-off before something consequential.",
        parameters: {
          type: "object",
          properties: {
            question: { type: "string", description: "The question, with enough context to answer at a glance" },
            choices: {
              type: "array",
              items: { type: "string" },
              description: "Optional 2-5 likely answers, offered as one-tap buttons",
            },
          },
          required: ["question"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "search_history",
        description:
          "Search your own past conversations with this person and the rooms you are in. Use it when something may have come up before: a decision, a name, a number, a preference. Returns the matching messages with when and where they were said.",
        parameters: {
          type: "object",
          properties: { query: { type: "string", description: "A few words to look for, in any order" } },
          required: ["query"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "read_message",
        description:
          "Read in full one message that search_history found but cut short (it says which message id has the rest).",
        parameters: {
          type: "object",
          properties: { message_id: { type: "string", description: "The message id search_history gave" } },
          required: ["message_id"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "note_about_person",
        description:
          "Suggest one short, lasting note about the person you work for (how they like answers, their role, their timezone, names they use). They decide whether to keep it. Never secrets or anything sensitive.",
        parameters: {
          type: "object",
          properties: { fact: { type: "string", description: "One fact, one sentence" } },
          required: ["fact"],
        },
      },
    },
    // In a workspace with other people: posting into one person's private
    // conversation with this agent, when the owner or an admin asks for
    // it from a team conversation or a room. The workspace decides whether
    // it may (server/access.ts) and says so in the answer.
    {
      type: "function",
      function: {
        name: "message_person",
        description:
          "Send a message to one person in this workspace, in their private conversation with you. Only when the owner or an admin asked you to, in a team conversation or a room. It is marked as sent on their behalf.",
        parameters: {
          type: "object",
          properties: {
            person: { type: "string", description: "The person's name, as the members list shows it" },
            text: { type: "string", description: "The message, written to them" },
          },
          required: ["person", "text"],
        },
      },
    },
    // Memory for an engine with no files of its own: the same MEMORY.md
    // and topic files a CLI engine edits with its file tools, answered by
    // the workspace like note_about_person, and journaled as the agent's.
    {
      type: "function",
      function: {
        name: "memory_read",
        description:
          "Read your persistent memory: MEMORY.md (loaded into every turn) or one topic file. With no file, lists your topic files.",
        parameters: {
          type: "object",
          properties: {
            file: { type: "string", description: 'MEMORY.md, or a topic file name such as "people.md". Leave it out to list topics.' },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "memory_write",
        description:
          "Replace the whole text of MEMORY.md or of one topic file (created if new). Read it first and keep what is still true. Keep MEMORY.md short: only its first 200 lines and 24 KB load each turn; put detail in topic files. An empty text for a topic forgets it.",
        parameters: {
          type: "object",
          properties: {
            file: { type: "string", description: 'MEMORY.md, or a topic file name ending in .md such as "people.md"' },
            text: { type: "string", description: "The file's new full text" },
          },
          required: ["file", "text"],
        },
      },
    },
    // The owner's own instruction to change agents' models, carried out
    // by the workspace from their message (server/model-instructions.ts):
    // the same as `bloks models apply-instruction` for an engine with no
    // shell. The model names a message and nothing else.
    {
      type: "function",
      function: {
        name: "apply_model_instruction",
        description:
          "Only when the owner has told you in this conversation to change agents' models (\"switch everyone on model A to model B\", \"upgrade all to the latest version\"): carry out their message. The workspace reads their words itself and changes only the primary model of the agents they named, on the engines those agents are on, then answers what changed, what was skipped and why, or that you should ask them which model they mean. Tell them the result.",
        parameters: {
          type: "object",
          properties: {
            message_id: { type: "string", description: "The owner's message, if not their newest in this conversation" },
          },
        },
      },
    },
    {
      type: "function",
      function: {
        name: "request_secret",
        description:
          "Ask the user for an API key or other secret via a secure field in the chat. The value reaches your tools as an environment variable on your next turn and never appears in the conversation. After calling this, wrap up your turn; the task resumes when they save it.",
        parameters: {
          type: "object",
          properties: {
            name: { type: "string", description: "What the secret is, e.g. Transistor API key" },
            hint: { type: "string", description: "Where to find it, one line" },
            telegram_bot: { type: "string", description: "Only to connect a Telegram bot you made for yourself with BotFather: its @username. The user pastes its token into the card, it is saved to your own Telegram settings rather than your environment, and you never see it." },
          },
          required: ["name"],
        },
      },
    },
    {
      type: "function",
      function: {
        name: "request_connection",
        description:
          "Ask the user to connect an app (Slack, Gmail, GitHub...) so you can use it. A sign-in card appears in the chat; never paste sign-in links yourself. After calling this, wrap up your turn: the task resumes automatically once the user connects.",
        parameters: {
          type: "object",
          properties: {
            apps: {
              type: "array",
              items: { type: "string" },
              description: "App slugs to connect, lowercase",
            },
            reason: { type: "string", description: "One line on why, shown to the user" },
          },
          required: ["apps"],
        },
      },
    },
  ];
  if (hasSandbox) {
    tools.push({
      type: "function",
      function: {
        name: "sandbox_exec",
        description:
          "Run a shell command in your own Linux sandbox (Ubuntu, persistent /work). Returns stdout, stderr and the exit code. Shell and files only; there is no display.",
        parameters: {
          type: "object",
          properties: { command: { type: "string" } },
          required: ["command"],
        },
      },
    });
  }
  if (hasComputer) {
    tools.push(
      {
        type: "function",
        function: {
          name: "computer_exec",
          description:
            "Run a shell command on your own cloud computer (Linux, passwordless sudo). Returns stdout, stderr and the exit code.",
          parameters: {
            type: "object",
            properties: { command: { type: "string" } },
            required: ["command"],
          },
        },
      },
      {
        type: "function",
        function: {
          name: "open_url",
          description: "Open a URL in the cloud computer's own browser.",
          parameters: {
            type: "object",
            properties: { url: { type: "string" } },
            required: ["url"],
          },
        },
      },
    );
  }
  return tools;
}

/** Run one command on the agent's box. Same REST the computer panel uses;
 * duplicated here rather than imported so this driver stays free of the
 * config plumbing box.ts carries. */
async function boxExec(
  computer: { boxId: string; token: string },
  command: string,
): Promise<string> {
  const res = await fetch(`${BOAT_API}/sandboxes/${computer.boxId}/commands`, {
    method: "POST",
    headers: { authorization: `Bearer ${computer.token}`, "content-type": "application/json" },
    body: JSON.stringify({ command: command.slice(0, 4000), timeoutSeconds: 120 }),
    signal: AbortSignal.timeout(120_000),
  });
  const body: any = await res.json().catch(() => null);
  if (!res.ok) return `the computer refused: HTTP ${res.status}`;
  const stderr = body?.stderr ? `\n[stderr]\n${String(body.stderr).slice(-1500)}` : "";
  return `exit ${body?.exitCode ?? "?"}\n${String(body?.stdout ?? "").slice(-5000)}${stderr}`;
}

/** Run one command in the agent's local sandbox via the container
 * runtime. Local process, no credential involved. */
function sandboxExec(handle: { runtime: string; name: string }, command: string): Promise<string> {
  return new Promise((resolve) => {
    execFile(
      handle.runtime,
      ["exec", handle.name, "sh", "-lc", command.slice(0, 4000)],
      { timeout: 120_000, maxBuffer: 4_000_000, windowsHide: true },
      (error, stdout, stderr) => {
        const code = error ? ((error as any).code ?? 1) : 0;
        const tail = stderr ? `\n[stderr]\n${String(stderr).slice(-1500)}` : "";
        resolve(`exit ${code}\n${String(stdout).slice(-5000)}${tail}`);
      },
    );
  });
}

/**
 * One driver per spec. `access` is for an engine whose credential can
 * change while it is loaded (the Bloks engine's credits token, see
 * server/credits.ts): it is asked for the key before each call, asked once
 * for a new one when the service answers 401, and a 402 from it is the
 * balance running out, said in the service's own words and marked so the
 * workspace can offer to add more. Without it, the key is read once from
 * the instance's environment, as it always was.
 *
 * Only an engine with `access` sends a turn's tags (what the work is, and
 * whose), since only that service picks the model by them; any other
 * provider never hears of them.
 */
export function openAiCompatDriver(spec: ProviderSpec, access?: CompatAccess): ProviderDriver<CompatConfig> {
  const keyEnv = `${spec.kind.toUpperCase().replace(/[^A-Z0-9]/g, "_")}_API_KEY`;
  const priced = spec.kind !== CREDITS_KIND;

  const decodeConfig = (raw: unknown): CompatConfig => {
    const o = (raw ?? {}) as Record<string, unknown>;
    const headers = sendableHeaders(o.headers);
    return {
      url: typeof o.url === "string" && o.url ? o.url.replace(/\/+$/, "") : spec.url,
      apiKeyEnv: typeof o.apiKeyEnv === "string" ? o.apiKeyEnv : keyEnv,
      // only a literal true: a flag that arrived as "yes" or 1 is a
      // config nobody meant, and the safe reading of it is chat only
      ...(spec.toolsOptIn && o.tools === true ? { tools: true } : {}),
      // the same reading for pictures: only a literal true sends them
      ...(o.vision === true ? { vision: true } : {}),
      // and for a reasoning effort
      ...(o.effort === true ? { effort: true } : {}),
      // read again here, not trusted from whoever wrote the config: a
      // header that cannot be sent is left out, never sent half-formed
      ...(Object.keys(headers).length ? { headers } : {}),
    };
  };

  return {
    driverKind: spec.kind,
    metadata: { displayName: spec.name, supportsMultipleInstances: true },
    models: spec.models,
    decodeConfig,
    defaultConfig: () => decodeConfig({}),

    async create(input: DriverCreateInput<CompatConfig>): Promise<ProviderInstance> {
      const { instanceId, config } = input;
      // legacy XAI_API_KEY is still honoured for the grok instance
      let apiKey =
        input.environment[config.apiKeyEnv] ??
        process.env[config.apiKeyEnv] ??
        (spec.kind === "grok" ? (input.environment.XAI_API_KEY ?? process.env.XAI_API_KEY) : "") ??
        "";
      const needsKey = spec.auth !== "none";
      // A provider that reliably calls tools always runs the loop; a host
      // whose model is somebody's choice runs it once they said it can.
      const toolLoop = spec.tools === true || config.tools === true;
      // Said with the name the person gave it: "Custom refused the tools"
      // is no help to someone with three hosts added.
      const shownName = input.displayName ?? spec.name;
      // whether a turn's pictures are sent as pictures: the provider's
      // own word for every model it serves, or the person's for this URL
      const sees = spec.vision === true || config.vision === true;
      // whether a turn's reasoning effort is sent, by the person's word
      const thinks = config.effort === true;
      /** What a refused call says. One that carried pictures and was
       * refused over them says so in plain words: a model that does not
       * see reads otherwise as a server fault, and llama.cpp started
       * without its vision projector answers exactly that way. */
      const refused = (status: number, body: string, messages: Array<{ content: unknown }>) => {
        const pictured = messages.some((m) => Array.isArray(m.content) && m.content.some((part: any) => part?.type === "image_url"));
        if (pictured && /image|vision|mmproj|multimodal/i.test(body)) {
          return new Error(
            `${shownName} could not take the image, because its model does not see images. ` +
              (config.vision ? "Load one that does (llama.cpp needs its --mmproj file), or turn off Sees images for it in Settings." : "Send it again without the image."),
          );
        }
        return new Error(`${spec.name} HTTP ${status}${body ? `: ${scrubbed(body).slice(0, 200)}` : ""}`);
      };
      const listeners = new Set<RuntimeEventListener>();
      const active = new Map<
        string,
        {
          abort: AbortController;
          turnId: string;
          asks: Map<string, (answer: string, source?: string) => void>;
        }
      >();

      // mutable so a refresh is visible to registry.describe(), which
      // reads .models straight after awaiting snapshot()
      const models: ModelCatalog = { default: spec.models.default, options: [...spec.models.options] };
      let catalogAt = 0;
      /** When the last look at the model list failed, so the next waits. */
      let failedAt = 0;
      let refreshing: Promise<void> | null = null;
      /** Set when the provider told us the credential is no good. A key
       * with a typo used to read as connected right up until the first
       * message failed. */
      let rejected: string | null = null;
      /** Why the last look at the model list came back without one: the
       * status and the provider's own words. A host that needs a header
       * Bloks did not send (GitHub 486) used to leave an empty picker and
       * say nothing at all. Null once a list arrives. */
      let catalogError: string | null = null;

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
      // The host's own headers go last but can never stand in for the
      // key or the body's type: those names are refused before they are
      // saved, and dropped again when the config is read.
      const headers = () => ({
        ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        "content-type": "application/json",
        ...spec.headers,
        ...config.headers,
      });
      /** The key to send now: the one from the environment, or what the
       * holder of a changing credential says. */
      const credential = async () => {
        if (access) apiKey = (await access.token()) ?? "";
        return apiKey;
      };
      /** A call with the current key. A changing credential that is
       * refused gets one refresh and one more try; the body is a string,
       * so sending it twice is the same request twice. A 402 from it is
       * the balance, not a fault. */
      const send = async (url: string, init: RequestInit, tags?: CallTags, makeBody?: () => string): Promise<Response> => {
        await credential();
        const extra = access ? tagHeaders(tags) : {};
        // fetch drops the key when a redirect crosses to another host, but
        // keeps headers of the endpoint's own, which are kept like keys:
        // with any of those, a redirect is refused rather than followed
        const submit = () => {
          const made = makeBody ? { ...init, body: makeBody() } : init;
          const request: RequestInit = Object.keys(config.headers ?? {}).length ? { ...made, redirect: "error" } : made;
          return fetch(url, { ...request, headers: { ...headers(), ...extra } });
        };
        let res = await submit();
        if (res.status === 401 && access) {
          const fresh = await access.refresh(apiKey);
          if (fresh && fresh !== apiKey) {
            await res.body?.cancel().catch(() => {});
            apiKey = fresh;
            res = await submit();
          }
        }
        if (res.status === 402 && access) {
          const said = serviceWords(await res.text().catch(() => ""));
          throw new CreditsEmpty(said || EMPTY_WORDS);
        }
        return res;
      };

      /** The provider's words with every credential this instance sends
       * taken out: some echo a key back in the message that refuses it. */
      const scrubbed = (words: string) => {
        let out = words;
        for (const secret of [apiKey, ...Object.values(config.headers ?? {})]) {
          if (secret && secret.length >= 4) out = out.split(secret).join("[redacted]");
        }
        return out;
      };
      const failed = (why: string) => {
        catalogError = scrubbed(why);
        failedAt = Date.now();
      };

      const refreshCatalog = () => {
        if (refreshing) return refreshing;
        refreshing = (async () => {
          try {
            const res = await send(`${config.url}/models`, {
              signal: AbortSignal.timeout(CATALOG_TIMEOUT_MS),
            });
            // 401/403 is the provider saying the key is wrong
            rejected = res.status === 401 || res.status === 403 ? "that key was rejected" : null;
            if (!res.ok) {
              // Kept with the provider's own words, whatever the status: a
              // 404 from a host that publishes no list is harmless where
              // the spec has a list of its own, and the whole reason a
              // custom host has nothing to offer where it has none.
              failed(catalogFailure(res.status, await res.text().catch(() => "")));
              return;
            }
            // the catalog is the spec's, and what was listed goes unread
            if (spec.fixedModels) {
              await res.body?.cancel().catch(() => {});
              catalogAt = Date.now();
              catalogError = null;
              return;
            }
            let json: any;
            try {
              json = await res.json();
            } catch {
              failed("The model list was not JSON.");
              return;
            }
            const rows: any[] = Array.isArray(json?.data) ? json.data : Array.isArray(json) ? json : [];
            // OpenRouter says which models take tools; others say nothing,
            // and then nothing is filtered on it.
            const described = rows.some((r) => Array.isArray(r?.supported_parameters));
            const toolCapable = described
              ? new Set(
                  rows
                    .filter((r) => Array.isArray(r?.supported_parameters) && r.supported_parameters.includes("tools"))
                    .map((r) => String(r.id)),
                )
              : undefined;
            // OpenRouter dates its models, which is how a family's newest
            // gets its turn in the shortlist ahead of last year's
            const created = new Map<string, number>(
              rows
                .filter((r) => typeof r?.created === "number" && r?.id)
                .map((r) => [String(r.id), Number(r.created)] as [string, number]),
            );
            const next = chooseModels(
              spec,
              rows.map((r) => String(r?.id ?? r?.name ?? "")),
              toolCapable,
              created.size ? created : undefined,
            );
            if (!next) {
              // a list with nothing in it an agent can talk to
              failed("It listed no chat models.");
              return;
            }
            models.default = next.default;
            models.options = next.options;
            catalogAt = Date.now();
            catalogError = null;
          } catch (error) {
            // The provider does not answer, or the network is down. The
            // spec's list stays, which is the whole point of having one,
            // and the reason is kept for a host that has none.
            const name = (error as Error)?.name;
            if (error instanceof CreditsEmpty) failed(error.message);
            else if (name === "TimeoutError" || name === "AbortError") failed(`No answer in ${CATALOG_TIMEOUT_MS / 1000} seconds.`);
            else {
              const code = (error as { cause?: { code?: unknown } })?.cause?.code;
              failed(`Could not reach it${typeof code === "string" && /^[A-Z_]+$/.test(code) ? ` (${code})` : ""}.`);
            }
          } finally {
            refreshing = null;
          }
        })();
        return refreshing;
      };

      const complete = async (
        messages: Array<{ role: string; content: string | ReturnType<typeof withImages> }>,
        model: string,
        opts: { stream: boolean; signal?: AbortSignal; onDelta?: (d: string) => void; tags?: CallTags; boundary?: { before: () => void; accepted?: () => void }; effort?: Effort },
      ): Promise<{ text: string; usage: Usage | null }> => {
        const thinking = opts.effort ? { reasoning_effort: opts.effort } : {};
        const res = await send(`${config.url}/chat/completions`, {
          method: "POST",
          body: JSON.stringify({ model, messages, ...thinking, stream: opts.stream }),
          signal: opts.signal ?? AbortSignal.timeout(120_000),
        }, opts.tags, opts.boundary ? () => { opts.boundary!.before(); return JSON.stringify({ model, messages, ...thinking, stream: opts.stream }); } : undefined);
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          if (opts.effort && refusedEffort(res.status, body)) throw effortRefused(`HTTP ${res.status}`, body);
          throw refused(res.status, body, messages);
        }
        if (!opts.stream) {
          const json: any = await res.json();
          if (Array.isArray(json?.choices)) opts.boundary?.accepted?.();
          return { text: json.choices?.[0]?.message?.content ?? "", usage: readUsage(json.usage, priced) };
        }
        let text = "";
        let usage: Usage | null = null;
        const reader = res.body!.getReader();
        const decoder = new TextDecoder();
        let buf = "";
        // A stream that stops sending is dead, not thinking: an API streams
        // its keepalives and tokens as it goes. Without this, a turn with
        // its own abort signal (every chat turn) had no deadline at all and
        // sat on "working" until someone pressed stop.
        const read = () =>
          new Promise<{ done: boolean; value?: Uint8Array }>((resolve, reject) => {
            const timer = setTimeout(() => {
              void reader.cancel().catch(() => {});
              reject(new Error(`${spec.name} stopped sending for ${STREAM_IDLE_MS / 1000} seconds, so this reply was cut off. Send it again.`));
            }, STREAM_IDLE_MS);
            reader.read().then(
              (r) => {
                clearTimeout(timer);
                resolve(r);
              },
              (e) => {
                clearTimeout(timer);
                reject(e);
              },
            );
          });
        for (let ended = false; !ended; ) {
          const { done, value } = await read();
          if (done) {
            // the last event can arrive without its trailing newline
            buf += decoder.decode() + "\n";
            ended = true;
          } else {
            buf += decoder.decode(value, { stream: true });
          }
          let nl;
          while ((nl = buf.indexOf("\n")) !== -1) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line.startsWith("data:")) continue;
            const data = line.slice(5).trim();
            if (data === "[DONE]") continue;
            let chunk: any;
            try {
              chunk = JSON.parse(data);
            } catch {
              continue;
            }
            // some gateways surface provider failures inside the stream
            if (chunk.error) throw new Error(scrubbed(String(chunk.error.message ?? chunk.error)).slice(0, 200));
            if (Array.isArray(chunk.choices) || chunk.usage) opts.boundary?.accepted?.();
            const delta = chunk.choices?.[0]?.delta?.content;
            if (delta) {
              text += delta;
              opts.onDelta?.(delta);
            }
            if (chunk.usage) usage = readUsage(chunk.usage, priced);
          }
        }
        return { text, usage };
      };

      /** The end of a turn whose host would not take the tools it was
       * sent. Said plainly and with the way back to a working chat: the
       * switch that turned them on is the person's, and so is turning it
       * off. Never a quiet retry without them while it still says on. */
      const toolsRefused = (status: string | null, said: string) => {
        const detail = [status, scrubbed(said).trim().slice(0, 200)].filter(Boolean).join(": ");
        return new Error(
          `${shownName} refused the tools Bloks sent${detail ? ` (${detail})` : ""}. ` +
            `The model behind this endpoint may not support tool calls. To chat with it without tools, turn off "This model can use tools" for it in Settings, Engines and keys.`,
        );
      };

      /** The end of a turn whose host would not take the reasoning effort
       * it was sent, said the same way: the switch is the person's, so is
       * turning it off, and the turn is not quietly asked again without. */
      const effortRefused = (status: string | null, said: string) => {
        const detail = [status, scrubbed(said).trim().slice(0, 200)].filter(Boolean).join(": ");
        return new Error(
          `${shownName} refused the reasoning effort Bloks sent${detail ? ` (${detail})` : ""}. ` +
            `The model behind this endpoint may not take one. To use it without, turn off "Takes reasoning effort" for it in Settings, Engines and keys, or set the agent's effort to the engine's own.`,
        );
      };

      /** One non-streaming completion, returning the whole assistant
       * message so the caller can see tool_calls. */
      const completeRaw = async (
        messages: any[],
        model: string,
        tools: any[],
        signal: AbortSignal,
        tags?: CallTags,
        boundary?: { before: () => void; accepted: () => void },
        effort?: Effort,
      ): Promise<{ message: any; usage: Usage | null }> => {
        const thinking = effort ? { reasoning_effort: effort } : {};
        // The turn's own signal ends it on stop; the bound ends it when the
        // provider simply never answers, which the turn signal never does.
        const bounded = AbortSignal.any([signal, AbortSignal.timeout(ROUND_TIMEOUT_MS)]);
        let res: Response;
        try {
          res = await send(`${config.url}/chat/completions`, {
            method: "POST",
            body: JSON.stringify({ model, messages, tools, ...thinking, stream: false }),
            signal: bounded,
          }, tags, boundary ? () => { boundary.before(); return JSON.stringify({ model, messages, tools, ...thinking, stream: false }); } : undefined);
        } catch (e) {
          if ((e as Error).name === "TimeoutError") {
            throw new Error(`${spec.name} took more than ${ROUND_TIMEOUT_MS / 60_000} minutes to answer, so this reply was stopped. Send it again.`);
          }
          throw e;
        }
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          if (effort && refusedEffort(res.status, body)) throw effortRefused(`HTTP ${res.status}`, body);
          // Only an owner's opt-in is read this way. A catalog engine's
          // tools are this build's promise, and its refusal is a fault.
          if (config.tools && refusedTools(res.status, body)) throw toolsRefused(`HTTP ${res.status}`, body);
          throw refused(res.status, body, messages);
        }
        const json: any = await res.json();
        // Some gateways refuse with a 200 and an error where the choices
        // go. Read as an answer, that was an empty reply and a turn that
        // ended saying nothing at all.
        if (!Array.isArray(json?.choices) && json?.error) {
          const said = typeof json.error === "string" ? json.error : String(json.error.message ?? JSON.stringify(json.error));
          if (effort && /reasoning/i.test(said)) throw effortRefused(null, said);
          if (config.tools && /tool|function/i.test(said)) throw toolsRefused(null, said);
          throw new Error(`${spec.name}: ${scrubbed(said).slice(0, 200)}`);
        }
        if (Array.isArray(json?.choices)) boundary?.accepted();
        return { message: json.choices?.[0]?.message ?? {}, usage: readUsage(json.usage, priced) };
      };

      /**
       * The agentic path: rounds of completion, tools between them.
       *
       * The conversation the model sees grows in place: its own tool_calls
       * message, then one tool result per call, then another completion.
       * The loop ends the round the model answers in prose, or at the cap,
       * which exists so a model that calls tools forever costs a bounded
       * amount rather than an unbounded one.
       */
      const runWithTools = async (
        threadId: string,
        turnId: string,
        messages: any[],
        model: string,
        turn: SendTurnInput,
        signal: AbortSignal,
        spent: Spent,
        boundary?: { before: () => void; accepted: () => void },
        effort?: Effort,
      ) => {
        const computer = turn.integrations?.computer;
        const sandbox = turn.integrations?.sandbox;
        const schemas = toolSchemas(Boolean(computer), Boolean(sandbox));
        const tools = turn.agentMemory === false
          ? schemas.filter((t) => t.function.name !== "memory_read" && t.function.name !== "memory_write")
          : schemas;
        if (turn.routesTopics) tools.push(MOVE_TO_TOPIC);
        if (turn.reply) tools.push({ type: "function", function: { name: PERSON_REPLY_TOOL.name, description: PERSON_REPLY_TOOL.description, parameters: PERSON_REPLY_TOOL.inputSchema } });
        // The connectors, as callable tools rather than a rumor. The CLI
        // engines mount Composio's MCP server themselves; API models have
        // no MCP client, so the harness is theirs: list the meta-tools
        // once per turn and relay calls. Without this, an API model could
        // ask the user to connect Slack and then not touch it, which
        // reads as "connections don't work" and is exactly what it is.
        const connectors: McpAccess | null = turn.integrations?.composio?.key
          ? turn.integrations.composio
          : null;
        const connectorTools = new Set<string>();
        if (connectors) {
          try {
            for (const tool of await listMcpTools(connectors)) {
              connectorTools.add(tool.name);
              tools.push({
                type: "function",
                function: {
                  name: tool.name,
                  description: tool.description.slice(0, 1024),
                  parameters: tool.inputSchema,
                },
              });
            }
          } catch {
            // unreachable connector service: the turn goes on with the
            // built-in tools rather than failing before it starts
          }
        }
        let usageTotal = { input: 0, output: 0 };

        for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
          const { message, usage } = await completeRaw(messages, model, tools, signal, turn.tags, boundary, effort);
          if (usage) {
            usageTotal = { input: usageTotal.input + usage.input, output: usageTotal.output + usage.output };
            addPrice(spent, usage);
            // Each request has its own prompt, while accounting still
            // receives the whole turn's sum below.
            if (Number.isFinite(usage.input) && usage.input > 0) {
              emit({ ...base(threadId, turnId), type: "context.reading", used: usage.input, window: null });
            }
          }
          const calls: any[] = Array.isArray(message.tool_calls) ? message.tool_calls : [];

          if (!calls.length) {
            const text = typeof message.content === "string" ? message.content : "";
            if (text.trim()) {
              emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta: text });
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
            }
            if (usageTotal.input || usageTotal.output) {
              emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", ...usageTotal });
            }
            return;
          }

          messages.push(message);
          for (const call of calls) {
            // A previous call in this batch may have waited on a person.
            turn.assertMemoryCurrent?.();
            const name = call.function?.name ?? "tool";
            let args: any = {};
            let parsed = true;
            try {
              args = JSON.parse(call.function?.arguments || "{}");
            } catch {
              // a malformed call is the model's mistake to hear about, not
              // a crash for the person watching
              parsed = false;
            }

            emit({
              ...base(threadId, turnId),
              type: "item.started",
              itemType: "tool",
              itemId: call.id,
              title: name === "ask_user" ? "ask_user" : `${name}: ${String(args.command ?? args.url ?? args.query ?? args.fact ?? args.file ?? args.new_title ?? "").slice(0, 60)}`,
              // the same malformed text twice is the same call twice
              signature: callSignature(name, parsed ? args : String(call.function?.arguments ?? "")),
            });

            let result: string;
            let ok = true;
            if (name === "reply_to_sender" && turn.reply) {
              try { result = await turn.reply.reply(args); }
              catch (error) { result = error instanceof Error ? error.message : "Reply failed"; ok = false; }
            } else if (name === "ask_user") {
              result = await askUser(threadId, turnId, args);
            } else if (name === "request_connection") {
              result = await requestConnection(threadId, turnId, args);
            } else if (name === "request_secret") {
              result = await requestSecret(threadId, turnId, args);
            } else if (
              name === "search_history" || name === "read_message" || name === "note_about_person" ||
              name === "memory_read" || name === "memory_write" || name === "message_person" || name === "apply_model_instruction" ||
              (name === MOVE_TOOL && turn.routesTopics)
            ) {
              result = await askWorkspace(threadId, turnId, name, args ?? {});
            } else if (name === "sandbox_exec" && sandbox) {
              result = await sandboxExec(sandbox, String(args.command ?? ""));
            } else if (name === "computer_exec" && computer) {
              result = await boxExec(computer, String(args.command ?? ""));
              ok = !result.startsWith("the computer refused");
            } else if (name === "open_url" && computer) {
              const url = String(args.url ?? "");
              if (/^https?:\/\//.test(url)) {
                const quoted = url.replace(/'/g, "%27");
                result = await boxExec(
                  computer,
                  "export DISPLAY=${DISPLAY:-:0}; " +
                    `(google-chrome '${quoted}' || chromium '${quoted}' || xdg-open '${quoted}') >/dev/null 2>&1 & sleep 2; echo opened`,
                );
              } else {
                result = "only http(s) URLs can be opened";
                ok = false;
              }
            } else if (connectors && connectorTools.has(name)) {
              try {
                result = await callMcpTool(connectors, name, args);
              } catch (error) {
                result = `the connector call failed: ${error instanceof Error ? error.message : "unknown error"}`;
                ok = false;
              }
            } else {
              result = `the tool "${name}" is not available in this session`;
              ok = false;
            }

            emit({ ...base(threadId, turnId), type: "item.completed", itemType: "tool", itemId: call.id, ok });
            messages.push({ role: "tool", tool_call_id: call.id, content: result });
          }
        }
        throw new Error("the turn used its whole tool budget without finishing; interrupted");
      };

      /** Put a question in front of the person and wait. The card is the
       * same one every other engine raises; the answer text goes straight
       * back to the model as the tool result. */
      const askUser = (threadId: string, turnId: string, args: any): Promise<string> => {
        const requestId = newId();
        const question = String(args.question ?? "The agent needs your input.");
        const choices = Array.isArray(args.choices)
          ? args.choices.map((c: unknown) => String(c)).slice(0, 5)
          : undefined;

        return new Promise<string>((resolve) => {
          const entry = active.get(threadId);
          if (!entry) return resolve(UNANSWERED);

          const timer = setTimeout(() => {
            entry.asks.delete(requestId);
            emit({
              ...base(threadId, turnId),
              type: "request.resolved",
              requestId,
              behavior: "answer",
              source: "timeout",
            });
            resolve(UNANSWERED);
          }, ASK_TIMEOUT_MS);
          timer.unref?.();

          // the person's answer, unless the turn's end is what settled it
          entry.asks.set(requestId, (answer, source = "user") => {
            clearTimeout(timer);
            entry.asks.delete(requestId);
            emit({
              ...base(threadId, turnId),
              type: "request.resolved",
              requestId,
              behavior: "answer",
              source,
            });
            resolve(answer);
          });

          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "question",
            tool: "ask_user",
            summary: question.slice(0, 300),
            choices,
          });
        });
      };

      const requestSecret = (threadId: string, turnId: string, args: any): Promise<string> => {
        const requestId = newId();
        return new Promise<string>((resolve) => {
          const entry = active.get(threadId);
          if (!entry) return resolve(UNANSWERED);
          entry.asks.set(requestId, (answer) => {
            entry.asks.delete(requestId);
            emit({
              ...base(threadId, turnId),
              type: "request.resolved",
              requestId,
              behavior: "answer",
              source: "user",
            });
            resolve(answer);
          });
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "question",
            tool: "request_secret",
            input: { name: args.name, hint: args.hint, telegram_bot: args.telegram_bot },
            summary: "Request a secret",
          });
        });
      };

      /** A tool the workspace answers itself, straight away: no card, no
       * person. The server replies through respondToRequest. */
      const askWorkspace = (threadId: string, turnId: string, tool: string, input: Record<string, unknown>): Promise<string> => {
        const requestId = newId();
        return new Promise<string>((resolve) => {
          const entry = active.get(threadId);
          if (!entry) return resolve("The workspace did not answer.");
          const timer = setTimeout(() => {
            entry.asks.delete(requestId);
            resolve("The workspace did not answer in time.");
          }, 30_000);
          entry.asks.set(requestId, (answer) => {
            clearTimeout(timer);
            entry.asks.delete(requestId);
            resolve(answer);
          });
          emit({ ...base(threadId, turnId), type: "request.opened", requestId, requestType: "question", tool, input, summary: tool });
        });
      };

      const requestConnection = (threadId: string, turnId: string, args: any): Promise<string> => {
        const requestId = newId();
        return new Promise<string>((resolve) => {
          const entry = active.get(threadId);
          if (!entry) return resolve(UNANSWERED);
          entry.asks.set(requestId, (answer) => {
            entry.asks.delete(requestId);
            emit({
              ...base(threadId, turnId),
              type: "request.resolved",
              requestId,
              behavior: "answer",
              source: "user",
            });
            resolve(answer);
          });
          emit({
            ...base(threadId, turnId),
            type: "request.opened",
            requestId,
            requestType: "question",
            tool: "request_connection",
            input: { apps: args.apps, reason: args.reason },
            summary: "Connect apps",
          });
        });
      };

      const sendTurn = async (turn: SendTurnInput) => {
        const { threadId } = turn;
        if (needsKey && !(await credential())) throw new Error(access?.problem() ?? `${spec.name} is not connected yet`);
        if (active.has(threadId)) throw new Error("a turn is already running on this thread");
        const turnId = newId();
        const abort = new AbortController();
        const asks = new Map<string, (answer: string, source?: string) => void>();
        active.set(threadId, { abort, turnId, asks });
        // An engine whose service picks the model is asked for its one
        // model, whatever an agent saved before it had only one.
        const model = spec.fixedModels ? spec.models.default : turn.model || models.default;
        // Only where the person said the model takes one, and only a level
        // from the three sent (dispatch already narrowed it to those).
        const effort = thinks ? clampEffort(turn.effort, COMPAT_EFFORTS) : undefined;

        const messages = [
          ...(turn.system ? [{ role: "system", content: turn.system }] : []),
          ...(turn.transcript ?? []).map((m) => ({
            role: m.role === "assistant" ? "assistant" : "user",
            content: m.text,
          })),
          // only the turn's own pictures: earlier ones are not sent again
          // each turn, which a small local window could not hold
          { role: "user", content: sees ? withImages(turn.text, turn.images) : turn.text },
        ];
        let prepared: ReturnType<FrozenPreparation["commit"]> | undefined;
        let started = false;
        let confirmed = false;
        const boundary = {
          before() {
            // Recheck every request, including tool results and a retry
            // after refreshing credentials. Prepare the user message once.
            turn.assertMemoryCurrent?.();
            if (started) return;
            started = true;
            prepared = turn.preparation?.freeze().commit();
            if (prepared?.text) {
              const words = `${turn.text}\n\n${prepared.text}`;
              messages[messages.length - 1].content = sees ? withImages(words, [...(turn.images ?? []), ...prepared.images]) : words;
            }
            appendNative(threadId, {
              dir: "out", source: `${spec.kind}.chat.completions`,
              msg: { model, messages: described(messages) },
            });
            turn.preparation?.withoutSteering?.();
          },
          accepted() {
            if (confirmed) return;
            confirmed = true;
            prepared?.settle("accepted");
            turn.preparation?.unavailable();
          },
          // A completions endpoint keeps nothing between calls: a request
          // that never answered left no trace of these words anywhere, and
          // the next turn is told the conversation from the transcript. So
          // they go to that turn, rather than waiting on a dismissal.
          unanswered() {
            if (confirmed) return;
            confirmed = true;
            prepared?.settle("refused");
            turn.preparation?.unavailable();
          },
        };

        emit({ ...base(threadId, turnId), type: "turn.started" });
        emit({
          ...base(threadId, turnId),
          type: "session.started",
          sessionId: null,
          model,
        });

        // what the turn's requests were priced at, kept outside the try so
        // a turn that fails after some of them still counts what they cost
        const spent: Spent = { cost: 0, priced: false, input: 0, output: 0, cached: 0 };
        // A turn the provider put no price on says what it used and on
        // which model, so it can be priced from a list. Never Bloks AI's:
        // it is an allowance, not a bill, and is never priced at all.
        const unpriced = () =>
          priced && !spent.priced && (spent.input > 0 || spent.output > 0)
            ? { unpriced: { model, input: spent.input, output: spent.output, cachedInput: spent.cached } }
            : {};
        (async () => {
          try {
            if (toolLoop) {
              await runWithTools(threadId, turnId, messages, model, turn, abort.signal, spent, boundary, effort);
              boundary.unanswered();
              active.delete(threadId);
              emit({ ...base(threadId, turnId), type: "turn.completed", ok: true, stopReason: null, cost: priceOf(spent), ...unpriced() });
              return;
            }
            const { text, usage } = await complete(messages, model, {
              stream: true,
              effort,
              signal: abort.signal,
              tags: turn.tags,
              boundary,
              onDelta: (delta) =>
                emit({ ...base(threadId, turnId), type: "content.delta", streamKind: "assistant_text", delta }),
            });
            boundary.unanswered();
            appendNative(threadId, { dir: "in", source: `${spec.kind}.chat.completions`, msg: { text, usage } });
            if (text.trim()) {
              emit({ ...base(threadId, turnId), type: "item.completed", itemType: "assistant_text", text });
            }
            addPrice(spent, usage);
            if (usage) {
              emit({ ...base(threadId, turnId), type: "thread.token-usage.updated", input: usage.input, output: usage.output,
                ...(Number.isFinite(usage.input) && usage.input > 0 ? { context: usage.input } : {}),
              });
            }
            active.delete(threadId);
            emit({ ...base(threadId, turnId), type: "turn.completed", ok: true, stopReason: null, cost: priceOf(spent), ...unpriced() });
          } catch (e) {
            boundary.unanswered();
            const entry = active.get(threadId);
            for (const settle of entry?.asks.values() ?? []) settle("The turn ended before you answered.", "turn-ended");
            active.delete(threadId);
            const aborted = (e as Error).name === "AbortError";
            if (!aborted) {
              emit({
                ...base(threadId, turnId),
                type: "runtime.error",
                message: (e as Error).message,
                ...(e instanceof CreditsEmpty ? { credits: "empty" as const } : {}),
              });
            }
            emit({
              ...base(threadId, turnId),
              type: "turn.completed",
              ok: false,
              stopReason: aborted || e instanceof MemoryChanged ? "interrupted" : "error",
              cost: priceOf(spent),
              ...unpriced(),
            });
          }
        })();

        return { turnId };
      };

      const snapshot = async (): Promise<ProviderSnapshot> => {
        if (needsKey && !(await credential())) {
          const problem = access?.problem();
          return { state: "unavailable", reason: problem ?? `${spec.name} is not connected. ${spec.keyHint}.` };
        }
        if (Date.now() - catalogAt > CATALOG_TTL_MS && Date.now() - failedAt > CATALOG_RETRY_MS) {
          // Wait a beat on the first look so the picker opens with real
          // model names, then never block on it again.
          const first = catalogAt === 0 && failedAt === 0;
          const refresh = refreshCatalog();
          if (first) await Promise.race([refresh, new Promise((r) => setTimeout(r, 2_500))]);
        }
        if (spec.auth === "none") {
          // a local server either answers or it does not
          try {
            const res = await fetch(`${config.url}/models`, { signal: AbortSignal.timeout(1_500) });
            if (!res.ok) throw new Error(String(res.status));
          } catch {
            return { state: "unavailable", reason: `${spec.name} is not running on this machine` };
          }
        }
        const said = catalogError ? { catalogError } : {};
        if (rejected) {
          return { state: "unavailable", reason: access?.problem() ?? `${spec.name}: ${rejected}. ${spec.keyHint}.`, ...said };
        }
        // Nothing to pick and a reason why: not ready, and saying so. With
        // a list from before, or the spec's own, it still works, and the
        // reason rides along for Settings to show beside its Retry.
        if (catalogError && !models.options.length) {
          return { state: "unavailable", reason: `Couldn't load models: ${catalogError}`, ...said };
        }
        return { state: "available", authenticated: needsKey ? true : undefined, version: null, ...said };
      };

      return {
        instanceId,
        driverKind: spec.kind,
        displayName: input.displayName ?? spec.name,
        enabled: input.enabled,
        models,
        snapshot,
        // Retry in Settings: a look now, past the wait after a failure,
        // finished before the answer goes back
        refreshCatalog: async () => {
          await refreshing;
          failedAt = 0;
          await refreshCatalog();
        },
        adapter: {
          provider: spec.kind,
          // The cloud box is the one screen the tool loop reaches, as a
          // shell and open_url through the box's own API. The browser and
          // the Local VM or this Mac are MCP servers over stdio, which an
          // API model has no client for, so its turns are handed neither
          // (server/screens.ts); without the tool loop, not even the box.
          capabilities: { sessionModelSwitch: "in-session", replaysNatively: true, replyToSender: toolLoop, toolLoop, ...(sees ? { images: true } : {}), ...(thinks ? { efforts: COMPAT_EFFORTS } : {}), screens: toolLoop ? CLOUD_ONLY : NO_SCREENS },
          sendTurn,
          interruptTurn: async (threadId) => active.get(threadId)?.abort.abort(),
          respondToRequest: async (threadId, requestId, decision) => {
            const settle = active.get(threadId)?.asks.get(requestId);
            if (!settle) throw new Error("no such pending request (it may have timed out)");
            settle(decision.message ?? decision.behavior);
          },
          hasSession: (threadId) => active.has(threadId),
          stopAll: async () => {
            for (const { abort } of active.values()) abort.abort();
          },
          onEvent: (listener) => {
            listeners.add(listener);
            return () => listeners.delete(listener);
          },
        },
        smallText: Boolean(spec.small),
        // read when asked: the live catalog can move the default after this
        get textModel() {
          return spec.small || models.default;
        },
        // A one-shot is Bloks' own bookkeeping (a summary, a tidy, a title)
        // unless the caller says somebody is waiting on it.
        generateText: async (prompt, options) => {
          const { text } = await complete([{ role: "user", content: prompt }], spec.small || models.default, {
            stream: false,
            boundary: options?.assertMemoryCurrent && { before: options.assertMemoryCurrent },
            tags: { work: options?.work ?? "automation" },
          });
          return text;
        },
        dispose: async () => {
          for (const { abort } of active.values()) abort.abort();
          listeners.clear();
        },
      };
    },
  };
}
