// Talking to an agent from a canvas, and hearing from one: the strip at
// the foot of the board.
//
// What is written here goes to the agent's own conversation, with the
// canvas and whatever is picked on it named beside the words, so "make
// this shorter" is about something (server/canvases.ts, aboutCanvas). The
// agent answers there and draws here; the strip shows both, without the
// person leaving the board. In the side panel the conversation is right
// beside it, so there the box is only for what is picked.
import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowUp, ChevronDown, Shapes, X } from "@/components/icons";
import { AgentAvatar } from "@/components/Avatar";
import { DropdownMenu, DropdownMenuContent, DropdownMenuLabel, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/toast";
import { useStore, type Bot, type Message } from "@/state/store";
import { isRoomKey } from "@/lib/dock";
import type { CanvasChange } from "@/lib/canvasEvents";
import { cn } from "@/lib/cn";
import { plainText } from "@/lib/preview";
import { t } from "@/lib/i18n";
import { undoAgentChange } from "@/components/library/actions";
import type { Picked } from "./CanvasBoard";

const ASKED_KEY = "bloks-canvas-ask";
/** How long an agent's note about what it did stays, unless held. */
const NOTE_MS = 12_000;

function lastAsked(): string | null {
  try {
    return localStorage.getItem(ASKED_KEY);
  } catch {
    return null;
  }
}

/** Who a canvas asks first: whoever was asked last, then whoever drew most
 * of it, then the agent the person is with. */
export function firstToAsk(bots: readonly Bot[], authors: ReadonlyArray<{ id: string }>, selectedId: string | null): Bot | null {
  const here = bots.filter((b) => !b.archivedAt);
  const find = (id: string | null | undefined) => (id ? here.find((b) => b.id === id) : undefined);
  return find(lastAsked()) ?? find(authors[0]?.id) ?? find(selectedId) ?? here[0] ?? null;
}

/** The newest thing an agent said in answer, after the words it was sent. */
export function answerAfter(messages: readonly Message[], asked: string | null): Message | null {
  const from = asked ? messages.findIndex((m) => m.id === asked) : -1;
  for (let i = messages.length - 1; i > from; i--) {
    const m = messages[i];
    if (m.role === "bot" && m.kind === "text" && m.text?.trim()) return m;
  }
  return null;
}

interface Asked {
  botId: string;
  /** The last message there was when it was asked. */
  after: string | null;
}

export function CanvasAsk({
  canvas,
  picked,
  placeKey,
  change,
  onSeen,
  onShow,
}: {
  canvas: { id: string; name: string; authors: ReadonlyArray<{ id: string; name: string }> };
  picked: Picked;
  /** The conversation this canvas is beside, in the side panel. */
  placeKey?: string;
  /** The last thing an agent did here, until it is put away. */
  change: CanvasChange | null;
  onSeen: () => void;
  onShow: (ids: readonly string[]) => void;
}) {
  const { state, dispatch } = useStore();
  const room = placeKey && isRoomKey(placeKey) ? (state.bloks.find((b) => `room:${b.id}` === placeKey) ?? null) : null;
  const beside = placeKey && !room ? (state.bots.find((b) => placeKey.startsWith(`chat:${b.id}:`)) ?? null) : null;
  const [chosen, setChosen] = useState<string | null>(null);
  const agent = beside ?? state.bots.find((b) => b.id === chosen && !b.archivedAt) ?? firstToAsk(state.bots, canvas.authors, state.selectedId);
  const [text, setText] = useState("");
  const [asked, setAsked] = useState<Asked | null>(null);
  const box = useRef<HTMLTextAreaElement | null>(null);
  const name = room ? room.name : (agent?.name ?? "");

  // as tall as its words, up to a few lines
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.min(el.scrollHeight, 132)}px`;
  }, [text]);

  const send = () => {
    const words = text.trim();
    if (!words || (!room && !agent)) return;
    const replyTo: Message["replyTo"] = {
      author: canvas.name,
      excerpt: picked.ids.length ? picked.words.slice(0, 180) || t("canvas.pickedExcerpt", { count: picked.ids.length }) : t("canvas.wholeCanvas"),
      canvas: { id: canvas.id, ...(picked.ids.length ? { picked: picked.ids } : {}) },
    };
    const onFailed = () => {
      setText((now) => now || words);
      setAsked(null);
    };
    setText("");
    onSeen();
    if (room) dispatch({ type: "sendToRoom", blokId: room.id, text: words, replyTo, onFailed });
    else if (agent) {
      dispatch({ type: "send", botId: agent.id, text: words, replyTo, onFailed });
      try {
        localStorage.setItem(ASKED_KEY, agent.id);
      } catch {
        /* storage refused: it is asked again next time */
      }
      // beside its conversation the answer is already on screen
      if (!beside) setAsked({ botId: agent.id, after: agent.messages.at(-1)?.id ?? null });
    }
  };

  // what the agent asked here did is told with what it said, not twice
  const ours = asked && change?.botId === asked.botId ? change : null;
  const note = change && !ours ? <AgentNote canvasId={canvas.id} change={change} onSeen={onSeen} onShow={onShow} /> : null;
  const showsBox = placeKey ? picked.ids.length > 0 : true;
  if (!room && !agent) return note;
  return (
    <>
      {note}
      {asked && (
        <Answer
          canvasId={canvas.id}
          asked={asked}
          change={ours}
          onSeen={onSeen}
          onShow={onShow}
          onClose={() => {
            setAsked(null);
            onSeen();
          }}
        />
      )}
      {showsBox && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            send();
          }}
          className="pointer-events-auto flex w-full max-w-[540px] items-end gap-1 rounded-2xl border bg-popover p-1.5 shadow-lg shadow-(color:--shadow-color) transition-[border-color] duration-150 focus-within:border-ring/60"
        >
          {placeKey ? null : <WhoToAsk agent={agent!} onChoose={(id) => { setChosen(id); box.current?.focus(); }} />}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-1.5">
            {picked.ids.length > 0 && (
              <span title={picked.words || undefined} className="my-1 ml-1 inline-flex h-6 shrink-0 items-center gap-1 rounded-md bg-brand-soft px-1.5 text-small font-medium text-brand-ink">
                <Shapes size={12} />
                {t("canvas.pickedCount", { count: picked.ids.length })}
              </span>
            )}
            <textarea
              ref={box}
              rows={1}
              value={text}
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  send();
                }
                if (e.key === "Escape") box.current?.blur();
              }}
              aria-label={t("canvas.askLabel")}
              placeholder={picked.ids.length ? t("canvas.askPicked", { name: room ? t("canvas.askRoom") : name }) : t("canvas.askPlaceholder", { name })}
              className="min-w-[8rem] flex-1 resize-none bg-transparent px-1.5 py-1.5 text-body leading-5 text-foreground outline-none placeholder:text-muted-foreground"
            />
          </div>
          <button
            type="submit"
            disabled={!text.trim()}
            aria-label={t("canvas.send")}
            className="flex size-8 shrink-0 items-center justify-center rounded-xl bg-brand-ink text-brand-foreground outline-none transition-[opacity,scale] duration-150 ease-out active:scale-[0.96] disabled:bg-secondary disabled:text-muted-foreground"
          >
            <ArrowUp size={16} />
          </button>
        </form>
      )}
    </>
  );
}

function WhoToAsk({ agent, onChoose }: { agent: Bot; onChoose: (id: string) => void }) {
  const { state } = useStore();
  const bots = useMemo(() => state.bots.filter((b) => !b.archivedAt), [state.bots]);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label={t("canvas.askAgent", { name: agent.name })}
          title={agent.name}
          className="flex h-8 shrink-0 items-center gap-0.5 rounded-xl pl-1 pr-0.5 text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent"
        >
          <AgentAvatar bot={agent} size={24} />
          <ChevronDown size={12} />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" side="top" className="max-h-[320px] overflow-y-auto">
        <DropdownMenuLabel>{t("canvas.askHeading")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup value={agent.id} onValueChange={onChoose}>
          {bots.map((b) => (
            <DropdownMenuRadioItem key={b.id} value={b.id}>
              <AgentAvatar bot={b} size={18} />
              <span className="truncate">{b.name}</span>
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const card = "pointer-events-auto flex w-full max-w-[540px] items-start gap-2.5 rounded-2xl border bg-popover px-3 py-2.5 text-body shadow-lg shadow-(color:--shadow-color)";
const textButton = "rounded-md px-1.5 py-0.5 text-body font-medium text-brand-ink outline-none transition-colors duration-150 hover:bg-brand-soft";

/** What an agent did, in a line. */
function told(change: CanvasChange): string {
  if (change.added.length) return t("canvas.agentAdded", { name: change.by, count: change.added.length });
  if (change.removed && !change.edited.length) return t("canvas.agentRemoved", { name: change.by, count: change.removed });
  return t("canvas.agentChanged", { name: change.by });
}

/** Seeing what an agent did, and having it not have happened. */
function ChangeActions({ canvasId, change, onSeen, onShow }: { canvasId: string; change: CanvasChange; onSeen: () => void; onShow: (ids: readonly string[]) => void }) {
  const touched = [...change.added, ...change.edited];
  const undo = async () => {
    onSeen();
    if (change.change) await undoAgentChange(canvasId, change.change).catch((error: Error) => toast.error(error.message));
  };
  return (
    <>
      {touched.length > 0 && (
        <button type="button" className={textButton} onClick={() => onShow(touched)}>
          {t("canvas.show")}
        </button>
      )}
      {change.change && (
        <button type="button" className={textButton} onClick={() => void undo()}>
          {t("canvas.undo")}
        </button>
      )}
    </>
  );
}

/** What the agent asked from here is doing, then what it did and said. */
function Answer({
  canvasId,
  asked,
  change,
  onSeen,
  onShow,
  onClose,
}: {
  canvasId: string;
  asked: Asked;
  change: CanvasChange | null;
  onSeen: () => void;
  onShow: (ids: readonly string[]) => void;
  onClose: () => void;
}) {
  const { state, dispatch } = useStore();
  const bot = state.bots.find((b) => b.id === asked.botId);
  if (!bot) return null;
  const answer = answerAfter(bot.messages, asked.after);
  // still at it, or not begun yet: either way there is nothing to read
  const working = Boolean(bot.busy) || !answer;
  return (
    <div className={card} role="status">
      <AgentAvatar bot={bot} size={22} className={cn(working && "animate-pulse")} />
      <div className="min-w-0 flex-1">
        <p className={cn("text-pretty", answer ? "line-clamp-4 text-foreground" : "text-muted-foreground")}>{answer?.text ? plainText(answer.text) : change ? told(change) : t("canvas.working", { name: bot.name })}</p>
        <div className="-ml-1.5 mt-0.5 flex flex-wrap items-center">
          {change && <ChangeActions canvasId={canvasId} change={change} onSeen={onSeen} onShow={onShow} />}
          <button type="button" className={textButton} onClick={() => dispatch({ type: "select", id: bot.id })}>
            {t("canvas.openConversation")}
          </button>
        </div>
      </div>
      <Dismiss onClick={onClose} />
    </div>
  );
}

/** What an agent just did to the canvas, with a way to see it and a way to
 * have it not have happened. */
function AgentNote({ canvasId, change, onSeen, onShow }: { canvasId: string; change: CanvasChange; onSeen: () => void; onShow: (ids: readonly string[]) => void }) {
  const { state } = useStore();
  const bot = state.bots.find((b) => b.id === change.botId);
  const [held, setHeld] = useState(false);
  const seen = useRef(onSeen);
  seen.current = onSeen;
  useEffect(() => {
    if (held) return;
    const timer = setTimeout(() => seen.current(), NOTE_MS);
    return () => clearTimeout(timer);
  }, [held, change.n]);
  return (
    <div className="pointer-events-auto flex max-w-full items-center gap-2 rounded-full border bg-popover py-1 pl-1.5 pr-1 text-body shadow-md shadow-(color:--shadow-color)" role="status" onPointerEnter={() => setHeld(true)} onPointerLeave={() => setHeld(false)} onFocus={() => setHeld(true)} onBlur={() => setHeld(false)}>
      {bot && <AgentAvatar bot={bot} size={20} />}
      <span className="min-w-0 truncate text-foreground">{told(change)}</span>
      <span className="flex shrink-0 items-center">
        <ChangeActions canvasId={canvasId} change={change} onSeen={onSeen} onShow={onShow} />
        <Dismiss onClick={onSeen} />
      </span>
    </div>
  );
}

function Dismiss({ onClick }: { onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} aria-label={t("canvas.dismiss")} className="flex size-6 shrink-0 items-center justify-center rounded-full text-muted-foreground outline-none transition-colors duration-150 hover:bg-accent hover:text-foreground">
      <X size={13} />
    </button>
  );
}
