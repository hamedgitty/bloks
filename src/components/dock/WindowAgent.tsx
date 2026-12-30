// The agent a side dock window is about, kept up to date without the
// app's store.
//
// A window with one panel in it (DockWindow.tsx) must not run the app's
// own store beside the main window's: that one shows notifications, takes
// deep links and says what the person has read, and two of them would do
// each twice. So this asks for the agent on a timer, while the window can
// be seen, and nothing else happens here. The computer's panel reads the
// store it is drawn under, so it is given one that holds this one agent
// and does the three things that panel asks for (`PanelStore`).
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, PanelStore, type Bot, type Message } from "@/state/store";
import { initialState, type Action, type AppState } from "@/state/reducer";
import { usePageVisible } from "@/lib/pageVisible";
import { toast } from "@/components/ui/toast";
import { t } from "@/lib/i18n";

/** How often the agent is asked for again while the window can be seen. */
const ASK_MS = 4_000;
/** How much of its conversation the desktop's own chat shows. */
const CHAT_TAIL = 40;

export interface WindowAgent {
  /** Null until it has answered. */
  bot: Bot | null;
  /** There is no such agent, or it was archived. */
  missing: boolean;
  /** Set something of it here and on the server. */
  patch: (patch: Partial<Bot>) => void;
}

/** One agent's record, asked for on a timer. A panel that asks for what it
 * shows itself needs only the name, and asks once (`live` false). */
export function useWindowAgent(botId: string, live: boolean): WindowAgent {
  const [bot, setBot] = useState<Bot | null>(null);
  const [missing, setMissing] = useState(false);
  const visible = usePageVisible();
  // an answer asked for before a change made here would put it back
  const changes = useRef(0);
  const saving = useRef(0);
  const known = useRef(false);
  const looking = !known.current || (live && visible);
  useEffect(() => {
    if (!looking) return;
    let alive = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      const asked = changes.current;
      try {
        const { bots } = (await api("/api/bots?messages=0")) as { bots?: Bot[] };
        if (!alive) return;
        const found = bots?.find((b) => b.id === botId && !b.archivedAt) ?? null;
        setMissing(!found);
        if (found) known.current = true;
        if (asked === changes.current && !saving.current) setBot(found);
      } catch {
        // a server between two starts: what is shown stays, and only a
        // window that never had an agent says it is not here
        if (alive && !known.current) setMissing(true);
      }
      if (alive && live) timer = setTimeout(() => void ask(), ASK_MS);
    };
    void ask();
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [botId, live, looking]);

  const patch = useCallback(
    (next: Partial<Bot>) => {
      changes.current += 1;
      saving.current += 1;
      setBot((now) => (now ? { ...now, ...next } : now));
      api(`/api/bots/${botId}`, { method: "PATCH", body: JSON.stringify(next) })
        .then((r: { bot?: Bot }) => {
          if (r.bot) setBot(r.bot);
        })
        .catch((e: Error) => toast(e.message))
        .finally(() => {
          saving.current -= 1;
        });
    },
    [botId],
  );
  return { bot, missing, patch };
}

/** What the agent's open conversation last said, asked for again only
 * when something happened in it. */
function useLastMessages(bot: Bot | null): Message[] {
  const [messages, setMessages] = useState<Message[]>([]);
  const thread = bot?.threadId;
  const lastAt = bot?.tasks?.find((task) => task.id === thread)?.lastAt;
  const botId = bot?.id;
  useEffect(() => {
    if (!botId || !thread) return;
    let alive = true;
    api(`/api/bots/${botId}/messages?thread=${encodeURIComponent(thread)}&limit=${CHAT_TAIL}`)
      .then((page: { messages?: Message[] }) => alive && setMessages(page.messages ?? []))
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [botId, thread, lastAt]);
  return messages;
}

/** The store the computer's panel is drawn under in a window of its own:
 * this agent, the workspace's settings and its engines. */
export function WindowStore({ agent, children }: { agent: WindowAgent; children: (bot: Bot) => ReactNode }) {
  const [asked, setAsked] = useState<Pick<AppState, "config" | "instances">>({ config: null, instances: [] });
  useEffect(() => {
    let alive = true;
    api("/api/config").then((config) => alive && setAsked((now) => ({ ...now, config })), () => {});
    api("/api/instances").then(({ instances }) => alive && setAsked((now) => ({ ...now, instances })), () => {});
    return () => {
      alive = false;
    };
  }, []);
  const messages = useLastMessages(agent.bot);
  const bot = useMemo(() => (agent.bot ? { ...agent.bot, messages } : null), [agent.bot, messages]);
  const state = useMemo<AppState>(() => ({ ...initialState, ...asked, bots: bot ? [bot] : [], hydrated: true }), [asked, bot]);
  const { patch } = agent;
  const dispatch = useCallback(
    (action: Action) => {
      if (action.type === "updateBot") patch(action.patch as Partial<Bot>);
      else if (action.type === "configStatus") setAsked((now) => ({ ...now, config: action.config }));
      // Settings are the main window's; this one has none to open
      else if (action.type === "toggleAppSettings") toast(t("dock.window.settings"));
    },
    [patch],
  );
  // until the settings are in, which computer this is would be a guess,
  // and the panel sets one up on the strength of it
  if (!bot || !asked.config) return null;
  return (
    <PanelStore state={state} dispatch={dispatch}>
      {children(bot)}
    </PanelStore>
  );
}
