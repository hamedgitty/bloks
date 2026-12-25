// Devin's ACP extensions. Each compaction belongs to one resumed session.
import { EFFORTS } from "../effort.ts";
import { RpcResponseError } from "../harness/jsonrpc-stdio.ts";
import type { AcpSpec } from "./acp.ts";

export const devin: AcpSpec = {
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
};
