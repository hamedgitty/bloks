// Deliverables in the chat: the card and the viewer.
//
// An artifact message renders as a file card; opening it viewers the
// file in place, because "download it and go look" is not a product.
// What renders natively: HTML in a sandboxed frame, PDFs through the
// browser's own viewer, images, video with the browser's own controls
// (seeking rides on the byte ranges the server answers), CSV/TSV and XLSX
// as tables, markdown drawn the way a reply is, text and JSON as text.
// A link in a reply to a shared file, or to the place the agent saved
// one, opens the same viewer (SharedFileLink below). Formats with no
// honest in-browser renderer (pptx, docx, zip) keep the card and a
// download; agents are told to save an HTML companion for decks, so
// the viewable version exists.
//
// The xlsx parser is imported lazily: it is heavier than every other
// viewer combined and most conversations never open a spreadsheet.
import { useEffect, useRef, useState, useCallback } from "react";
import { Check } from "@/components/icons";
import { X } from "@/components/icons";
import { Download } from "@/components/icons";
import { FileCode } from "@/components/icons";
import { FileImage } from "@/components/icons";
import { FileSpreadsheet } from "@/components/icons";
import { FileText } from "@/components/icons";
import { FileVideo } from "@/components/icons";
import { Presentation } from "@/components/icons";
import { Maximize2 } from "@/components/icons";
import { type Message } from "@/state/store";
import { Markdownish } from "@/components/Markdown";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/cn";
import { modKey } from "@/lib/thisComputer";
import { destination } from "@/lib/attachments";
import { artifactHref, failureActions, failureKind, fileBase, fileTarget, openFailure, tooLargeHere, viewerFor, type FailureKind, type Viewer } from "@/lib/sharedFile";
import { useRequestShare } from "@/lib/shareRequest";
import { formatNumber, t } from "@/lib/i18n";
import { FOLLOW_MS, followAnswer, tagOfEtag, UNSEEN, type Seen, type VersionAnswer } from "@/lib/followFile";
import { usePageVisible } from "@/lib/pageVisible";
import { useDockHost } from "@/components/dock/context";
import { openFramedLink, readFramedLink, withLinkBridge } from "@/lib/framedLinks";
import { NumberedText } from "@/components/dock/NumberedText";

type ArtifactMeta = NonNullable<Message["artifact"]>;

function humanSize(bytes: number): string {
  if (bytes < 1024) return t("artifacts.size.bytes", { n: bytes });
  if (bytes < 1024 * 1024) return t("artifacts.size.kb", { n: formatNumber(bytes / 1024, { maximumFractionDigits: 0 }) });
  return t("artifacts.size.mb", { n: formatNumber(bytes / 1024 / 1024, { minimumFractionDigits: 1, maximumFractionDigits: 1 }) });
}

function kindOf(artifact: ArtifactMeta): { label: string; icon: React.ReactNode; viewer: Viewer } {
  const { mime, name } = artifact;
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  const viewer = viewerFor(mime, name);
  switch (viewer) {
    case "iframe":
      return { label: t("artifacts.kind.webPage"), icon: <FileCode size={18} />, viewer };
    case "pdf":
      return { label: "PDF", icon: <FileText size={18} />, viewer };
    case "image":
      return { label: t("artifacts.kind.image"), icon: <FileImage size={18} />, viewer };
    case "video":
      return { label: t("artifacts.kind.video"), icon: <FileVideo size={18} />, viewer };
    case "table":
    case "sheet":
      return { label: t("artifacts.kind.spreadsheet"), icon: <FileSpreadsheet size={18} />, viewer };
    case "markdown":
      return { label: t("artifacts.kind.markdown"), icon: <FileText size={18} />, viewer };
    case "text":
      return { label: ext === "json" ? "JSON" : t("artifacts.kind.text"), icon: <FileText size={18} />, viewer };
  }
  if (ext === "pptx") return { label: t("artifacts.kind.slides"), icon: <Presentation size={18} />, viewer };
  if (ext === "docx") return { label: t("artifacts.kind.document"), icon: <FileText size={18} />, viewer };
  return { label: t("artifacts.kind.file"), icon: <FileText size={18} />, viewer };
}

/** The file's bytes as text, or a sentence saying why not: a missing file
 * answers JSON with a reason, which is not the file. With the version
 * read, so the viewer knows which one it shows. */
async function fetchText(href: string): Promise<{ text: string; tag: string | null }> {
  const res = await fetch(href, { cache: "no-store" });
  if (!res.ok) {
    const said = await res.json().catch(() => ({}) as { error?: string });
    throw new Error(openFailure(res.status, said.error === "no such file" ? undefined : said.error));
  }
  return { text: await res.text(), tag: tagOfEtag(res.headers.get("etag")) };
}

async function fetchBytes(href: string): Promise<{ bytes: ArrayBuffer; tag: string | null }> {
  const res = await fetch(href, { cache: "no-store" });
  if (!res.ok) throw new Error(openFailure(res.status));
  return { bytes: await res.arrayBuffer(), tag: tagOfEtag(res.headers.get("etag")) };
}

/** The most a shared file can be to open in this window, when it reaches
 * its server through Bloks Cloud and the server says; null otherwise.
 * Asked once a page (destination), so a long conversation of cards asks
 * nothing more. */
function useOpenLimit(): number | null {
  const [limit, setLimit] = useState<number | null>(null);
  useEffect(() => {
    let live = true;
    void destination().then((where) => {
      if (live) setLimit(where.throughCloud ? where.openMaxBytes : null);
    });
    return () => {
      live = false;
    };
  }, []);
  return limit;
}

export function ArtifactCard({ botId, artifact }: { botId: string; artifact: ArtifactMeta }) {
  const [viewing, setViewing] = useState(false);
  // beside the chat, in the dock, where there is one (GitHub 509)
  const host = useDockHost();
  const view = () => (host ? host.openDoc({ botId, ...artifact }) : setViewing(true));
  const kind = kindOf(artifact);
  const href = artifactHref(botId, artifact.name);
  // said on the card rather than after a click on View or Download, both
  // of which would only fail (GitHub 366)
  const tooLarge = tooLargeHere(artifact.size, useOpenLimit());

  return (
    <>
      <div className="flex w-fit max-w-[min(420px,100%)] items-center gap-3 rounded-2xl border bg-card py-2.5 pl-3 pr-2 shadow-[0_1px_3px_var(--shadow-color)]">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-xl bg-brand-soft text-brand-ink">
          {kind.icon}
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-ui font-medium text-foreground" title={artifact.name}>
            {fileBase(artifact.name)}
          </span>
          <span className="block text-small text-muted-foreground">
            {kind.label} · {humanSize(artifact.size)}
          </span>
          {tooLarge && <span className="block text-small text-muted-foreground">{tooLarge}</span>}
        </span>
        {!tooLarge && (
          <span className="flex shrink-0 items-center gap-1">
            {kind.viewer !== "none" && (
              <Button size="sm" variant="secondary" onClick={view}>
                {t("artifacts.view")}
              </Button>
            )}
            <a
              href={`${href}?download`}
              download={fileBase(artifact.name)}
              title={t("artifacts.download")}
              className="flex size-8 items-center justify-center rounded-lg text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Download size={15} />
            </a>
          </span>
        )}
      </div>
      {viewing && <ArtifactViewer botId={botId} artifact={artifact} onClose={() => setViewing(false)} />}
    </>
  );
}

/** Tiny CSV parse, quotes and escaped quotes included. Enough for the
 * files agents actually produce; a malformed row degrades to one cell. */
function parseCsv(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') {
        quoted = false;
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = "";
    } else if (ch === "\n") {
      row.push(cell.replace(/\r$/, ""));
      rows.push(row);
      row = [];
      cell = "";
    } else {
      cell += ch;
    }
  }
  if (cell || row.length) {
    row.push(cell.replace(/\r$/, ""));
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim() !== ""));
}

const MAX_ROWS = 500;

export interface ArtifactNote {
  id: string;
  anchor: { kind: "cell" | "line" | "page"; row?: number; column?: number; index?: number };
  text: string;
  author: string;
  at: number;
  resolved?: boolean;
}

/** Spreadsheet talk, matching the server's own naming exactly. */
function anchorLabel(anchor: ArtifactNote["anchor"]): string {
  if (anchor.kind === "cell") {
    let name = "";
    for (let n = anchor.column ?? 0; ; n = Math.floor(n / 26) - 1) {
      name = String.fromCharCode(65 + (n % 26)) + name;
      if (n < 26) break;
    }
    return `${name}${(anchor.row ?? 0) + 1}`;
  }
  const n = String((anchor.index ?? 0) + 1);
  return anchor.kind === "line" ? t("artifacts.anchor.line", { n }) : t("artifacts.anchor.page", { n });
}

function GridTable({
  rows,
  notes,
  onPin,
  pinning,
}: {
  rows: string[][];
  notes: ArtifactNote[];
  onPin: (row: number, column: number) => void;
  pinning: { row: number; column: number } | null;
}) {
  const shown = rows.slice(0, MAX_ROWS);
  return (
    <div className="overflow-auto">
      <table className="w-full border-collapse text-body">
        <tbody>
          {shown.map((row, r) => (
            <tr key={r} className={cn("border-b", r === 0 && "bg-muted/50")}>
              {row.map((cell, c) => {
                const pinned = notes.filter(
                  (n) => n.anchor.kind === "cell" && n.anchor.row === r && n.anchor.column === c,
                );
                const open = pinned.some((n) => !n.resolved);
                const active = pinning?.row === r && pinning?.column === c;
                return (
                  <td
                    key={c}
                    onClick={() => onPin(r, c)}
                    title={t("artifacts.leaveANoteOnThis")}
                    className={cn(
                      "relative max-w-[320px] cursor-text truncate border-r px-2.5 py-1.5 tabular-nums last:border-r-0",
                      r === 0 ? "font-medium text-foreground" : "text-foreground/90",
                      "hover:bg-accent/60",
                      open && "bg-warning/10",
                      active && "ring-2 ring-inset ring-brand",
                    )}
                  >
                    {cell}
                    {pinned.length > 0 && (
                      <span
                        className={cn(
                          "absolute right-0.5 top-0.5 size-1.5 rounded-full",
                          open ? "bg-warning" : "bg-muted-foreground/40",
                        )}
                      />
                    )}
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > MAX_ROWS && (
        <div className="px-3 py-2 text-small text-muted-foreground">
          {t("artifacts.showingFirstRows", { shown: MAX_ROWS, total: rows.length })}
        </div>
      )}
    </div>
  );
}

export function ArtifactViewer({
  botId,
  artifact,
  onClose,
}: {
  botId: string;
  artifact: ArtifactMeta;
  onClose: () => void;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[85vh] w-full max-w-[900px] flex-col gap-0 overflow-hidden p-0">
        <ArtifactView botId={botId} artifact={artifact} onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}

/**
 * The viewer itself, in a dialog over the chat or in the side dock beside
 * it (dock/FilesPanel.tsx). Docked, it keeps its place while another
 * document is in front, since it stays drawn, and asks after newer
 * versions only while it is the one shown.
 */
export function ArtifactView({
  botId,
  artifact,
  onClose,
  docked = false,
  active = true,
  onExpand,
  line,
}: {
  botId: string;
  artifact: ArtifactMeta;
  onClose: () => void;
  docked?: boolean;
  /** A line to open a text file at, with a number that tells one ask for
   * it from the next (`bloks dock show docs <file> --line`). */
  line?: { at: number; n: number };
  /** Docked: the same file in the larger viewer over the chat. */
  onExpand?: () => void;
  /** Shown now: a docked one behind another asks the server nothing. */
  active?: boolean;
}) {
  const Title = DialogTitle;
  const kind = kindOf(artifact);
  const href = artifactHref(botId, artifact.name);
  const [rows, setRows] = useState<string[][] | null>(null);
  const [text, setText] = useState<string | null>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // A report reads rendered; the source is one click away for copying
  // a section out exactly as the agent wrote it.
  const [source, setSource] = useState(false);
  // Notes pinned to places in this file. They live beside the artifact
  // rather than inside it: writing a note into somebody's spreadsheet
  // would corrupt the thing being discussed.
  const [notes, setNotes] = useState<ArtifactNote[]>([]);
  const [pinning, setPinning] = useState<{ row: number; column: number } | null>(null);
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);
  const notesUrl = `${href}/comments`;
  // a video this browser cannot play, said rather than left as a black box
  const [unplayable, setUnplayable] = useState(false);
  // asking again for the file, never for the agent: nothing here starts a turn
  const [attempt, setAttempt] = useState(0);
  // Following the file while it is open (src/lib/followFile.ts): what is
  // known of it, the version on screen, each quiet read of a newer one,
  // whether it is gone, and when it last changed, for the Updated mark.
  const seen = useRef<Seen>(UNSEEN);
  const [version, setVersion] = useState<string | null>(null);
  const [round, setRound] = useState(0);
  const quietly = useRef(false);
  const [removed, setRemoved] = useState(false);
  const [updated, setUpdated] = useState(0);
  const pageVisible = usePageVisible();
  const visible = pageVisible && active;
  const video = useRef<HTMLVideoElement>(null);
  const resume = useRef<{ at: number; playing: boolean } | null>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  // A link in an HTML page opens as a chat link does, and the page stays
  // where it was (lib/framedLinks.ts, GitHub 562). The host is read when
  // the link comes, not when the viewer opened: the setting can change
  // while it is open.
  const host = useDockHost();
  const hostNow = useRef(host);
  hostNow.current = host;
  useEffect(() => {
    if (kind.viewer !== "iframe") return;
    let last = 0;
    const heard = (e: MessageEvent) => {
      const link = readFramedLink(e, frame.current?.contentWindow);
      if (!link) return;
      // The page's own scripts can post this too, with no click. A click
      // inside the frame gives it focus, so a link is taken only while it
      // has focus, and one a second, so a page cannot open a run of them.
      if (document.activeElement !== frame.current || Date.now() - last < 1000) return;
      last = Date.now();
      openFramedLink(link, hostNow.current?.openLink, (url) => window.open(url, "_blank", "noopener,noreferrer"));
    };
    window.addEventListener("message", heard);
    return () => window.removeEventListener("message", heard);
  }, [kind.viewer]);
  // a picture, a video or a PDF is asked for by URL, so a new version is a
  // new URL, past whatever the browser kept of the old one
  const src = version ? `${href}?v=${encodeURIComponent(version)}.${round}` : href;
  // what the content area shows: nothing of a file that is gone
  const viewer = removed ? null : kind.viewer;

  const loadNotes = useCallback(() => {
    void fetch(notesUrl)
      .then((r) => r.json())
      .then((d) => setNotes(d.comments ?? []))
      .catch(() => {});
  }, [notesUrl]);
  useEffect(loadNotes, [loadNotes]);

  useEffect(() => {
    let alive = true;
    // A newer version is read in place of the one on screen, which stays
    // until it arrives: no loading line, the same elements, so the scroll
    // stays where it was. One that cannot be read now is asked for again
    // at the next look, rather than blanking what is there.
    const refresh = quietly.current;
    quietly.current = false;
    const read = (tag: string | null) => {
      if (!alive) return false;
      if (tag) seen.current = { tag, removed: false };
      if (refresh) {
        setError(null);
        setUpdated(Date.now());
      }
      return true;
    };
    const failed = (e: unknown) => {
      if (!alive) return;
      if (refresh) seen.current = { ...seen.current, tag: "" };
      else setError(e instanceof Error ? e.message : String(e));
    };
    if (!refresh) setError(null);
    if (kind.viewer === "iframe") {
      // fetched and inlined rather than framed by URL: the sandboxed
      // srcdoc keeps a hostile page scriptless-by-origin, and it renders
      // in embedded webviews that refuse subframe navigations
      fetchText(href)
        .then((got) => read(got.tag) && setHtml(got.text))
        .catch(failed);
    } else if (kind.viewer === "table") {
      fetchText(href)
        .then((got) => read(got.tag) && setRows(parseCsv(got.text, artifact.name.endsWith(".tsv") ? "\t" : ",")))
        .catch(failed);
    } else if (kind.viewer === "sheet") {
      Promise.all([fetchBytes(href), import("xlsx")])
        .then(([got, XLSX]) => {
          if (!alive) return;
          const book = XLSX.read(got.bytes, { type: "array" });
          const sheet = book.Sheets[book.SheetNames[0]];
          const grid: string[][] = XLSX.utils.sheet_to_json(sheet, { header: 1, raw: false, defval: "" });
          if (read(got.tag)) setRows(grid);
        })
        .catch(failed);
    } else if (kind.viewer === "text" || kind.viewer === "markdown") {
      fetchText(href)
        .then((got) => read(got.tag) && setText(got.text.slice(0, 200_000)))
        .catch(failed);
    } else if (refresh) {
      // a picture, a video or a PDF reads itself from its new URL
      setUpdated(Date.now());
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [href, attempt, round]);

  // Asks which version the file is while the viewer is open and the
  // window can be seen, at once when it is shown again, and reads it
  // again when that moves. Never takes focus from where the person is.
  useEffect(() => {
    if (!visible || kind.viewer === "none") return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const ask = async () => {
      let answer: VersionAnswer = { status: 0 };
      try {
        const res = await fetch(`${href}?version`, { cache: "no-store" });
        answer = { status: res.status, tag: res.ok ? ((await res.json().catch(() => ({}))) as { tag?: unknown }).tag : undefined };
      } catch {
        // no answer is no news
      }
      if (!live) return;
      const step = followAnswer(seen.current, answer);
      seen.current = step.seen;
      if (step.follow === "removed") {
        video.current?.pause();
        setRemoved(true);
      } else if (step.follow === "reload") {
        if (video.current) resume.current = { at: video.current.currentTime, playing: !video.current.paused };
        quietly.current = true;
        setRemoved(false);
        setVersion(step.seen.tag);
        setRound((n) => n + 1);
      }
      const every = (await destination()).throughCloud ? FOLLOW_MS.throughCloud : FOLLOW_MS.near;
      if (live) timer = setTimeout(() => void ask(), every);
    };
    void ask();
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [href, visible, kind.viewer]);

  // the Updated mark is a moment, not a state
  useEffect(() => {
    if (!updated) return;
    const timer = setTimeout(() => setUpdated(0), 2500);
    return () => clearTimeout(timer);
  }, [updated]);

  return (
    <>
        <div className={cn("flex shrink-0 items-center gap-3 border-b", docked ? "h-10 gap-2 pl-3 pr-1.5" : "h-[52px] pr-11 pl-5")}>
          {!docked && <span className="text-brand-ink">{kind.icon}</span>}
          {docked ? (
            // the tab above names the file; here, what kind it is
            <span className="min-w-0 flex-1 truncate text-small text-muted-foreground" title={artifact.name}>
              {kind.label}
            </span>
          ) : (
            <Title className="min-w-0 flex-1 truncate text-ui" title={artifact.name}>
              {fileBase(artifact.name)}
            </Title>
          )}
          {/* said quietly when a newer version comes in, and to a screen
              reader too, without taking focus from anything */}
          <span
            role="status"
            className={cn(
              "shrink-0 text-caption text-muted-foreground",
              updated > 0 && "animate-fade-in rounded-full bg-muted px-2 py-0.5",
            )}
          >
            {updated > 0 ? t("artifacts.updated") : ""}
          </span>
          {viewer === "markdown" && (
            <button
              onClick={() => setSource((s) => !s)}
              className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-body text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              {source ? t("artifacts.showRendered") : t("artifacts.showSource")}
            </button>
          )}
          {!removed && (
            <a
              href={`${href}?download`}
              download={fileBase(artifact.name)}
              title={t("artifacts.download")}
              aria-label={docked ? t("artifacts.download") : undefined}
              className="flex items-center gap-1.5 rounded-lg px-2 py-1 text-body text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Download size={14} />
              {!docked && t("artifacts.download")}
            </a>
          )}
          {onExpand && (
            <button
              onClick={onExpand}
              title={t("artifacts.openLarger")}
              aria-label={t("artifacts.openLarger")}
              className="flex items-center rounded-lg px-2 py-1 text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
            >
              <Maximize2 size={14} />
            </button>
          )}
        </div>

        <div className="@container min-h-0 flex-1 bg-muted/30">
          {removed && (
            <div role="status" className="flex size-full flex-col items-center justify-center gap-3 px-6 text-center">
              <span className="text-muted-foreground">{kind.icon}</span>
              <div className="max-w-[420px] text-ui text-muted-foreground">{t("artifacts.fileRemoved")}</div>
            </div>
          )}
          {error && !removed && (
            <div className="flex flex-col items-start gap-3 p-6">
              <div className="text-body text-destructive">{error}</div>
              <Button size="sm" variant="secondary" onClick={() => setAttempt((n) => n + 1)}>
                {t("common.tryAgain")}
              </Button>
            </div>
          )}
          {viewer === "iframe" &&
            (html !== null ? (
              <iframe
                ref={frame}
                srcDoc={withLinkBridge(html)}
                sandbox="allow-scripts"
                title={artifact.name}
                className="size-full border-0 bg-white"
              />
            ) : (
              !error && <div className="p-6 text-body text-muted-foreground">{t("common.loading")}</div>
            ))}
          {viewer === "pdf" && (
            <iframe src={src} title={artifact.name} className="size-full border-0" />
          )}
          {viewer === "image" && !error && (
            <div className="flex size-full items-center justify-center overflow-auto p-4">
              <img
                key={attempt}
                src={src}
                alt={artifact.name}
                // a newer version caught half written is asked for again
                // at the next look; only the first one failing is an error
                onError={() => (version ? (seen.current = { ...seen.current, tag: "" }) : setError(openFailure(404)))}
                className="max-h-full max-w-full object-contain"
              />
            </div>
          )}
          {viewer === "video" &&
            (unplayable ? (
              <div className="flex size-full flex-col items-center justify-center gap-3 px-6 text-center">
                <span className="text-muted-foreground">{kind.icon}</span>
                <div className="max-w-[420px] text-ui text-muted-foreground">
                  {t("artifacts.thisVideoCantPlayHere")}
                </div>
                <div className="flex gap-2">
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() => {
                      setUnplayable(false);
                      setAttempt((n) => n + 1);
                    }}
                  >
                    {t("common.tryAgain")}
                  </Button>
                  <Button asChild size="sm" variant="secondary">
                    <a href={`${href}?download`} download={fileBase(artifact.name)}>
                      <Download size={13} />
                      {t("artifacts.download")}
                    </a>
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex size-full items-center justify-center bg-black">
                {/* no autoplay: a video starts when the person presses play */}
                <video
                  key={attempt}
                  ref={video}
                  src={src}
                  controls
                  playsInline
                  preload="metadata"
                  // a newer version picks up where the old one was, and
                  // plays on only if it was playing
                  onLoadedMetadata={(e) => {
                    const was = resume.current;
                    resume.current = null;
                    if (!was) return;
                    e.currentTarget.currentTime = Math.min(was.at, e.currentTarget.duration || was.at);
                    if (was.playing) void e.currentTarget.play().catch(() => {});
                  }}
                  onError={() => setUnplayable(true)}
                  className="max-h-full max-w-full"
                />
              </div>
            ))}
          {(viewer === "table" || viewer === "sheet") &&
            (rows ? (
              <div className="flex size-full min-h-0 flex-col @2xl:flex-row">
                <div className="min-h-0 min-w-0 flex-1 overflow-auto bg-background">
                  <GridTable
                    rows={rows}
                    notes={notes}
                    pinning={pinning}
                    onPin={(row, column) => {
                      setPinning({ row, column });
                      setDraft("");
                    }}
                  />
                </div>
                {/* Side by side when there is room, stacked when there is
                    not: 260px of notes beside a table on a phone leaves
                    about a hundred pixels of spreadsheet, which is neither
                    a table nor a comment thread. */}
                <div className="flex max-h-[45%] w-full shrink-0 flex-col border-t bg-card @2xl:max-h-none @2xl:w-[260px] @2xl:border-l @2xl:border-t-0">
                  <div className="flex items-center justify-between border-b px-3 py-2">
                    <span className="text-small font-semibold text-foreground">{t("artifacts.notes")}</span>
                    {notes.some((n) => !n.resolved) && (
                      <button
                        disabled={sending}
                        onClick={() => {
                          setSending(true);
                          void fetch(`${notesUrl}/send`, { method: "POST" })
                            .then(() => onClose())
                            .catch(() => {})
                            .finally(() => setSending(false));
                        }}
                        className="rounded-lg bg-primary px-2 py-1 text-small font-medium text-primary-foreground transition-opacity hover:opacity-90 disabled:opacity-60"
                      >
                        {sending ? t("artifacts.sending") : t("artifacts.sendToAgent")}
                      </button>
                    )}
                  </div>
                  <div className="min-h-0 flex-1 overflow-y-auto p-2">
                    {pinning && (
                      <div className="mb-2 rounded-xl border border-brand/40 bg-brand-soft p-2">
                        <div className="mb-1 text-caption font-semibold text-foreground">
                          {anchorLabel({ kind: "cell", row: pinning.row, column: pinning.column })}
                        </div>
                        <textarea
                          autoFocus
                          rows={3}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Escape") setPinning(null);
                            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                              e.currentTarget.blur();
                              if (!draft.trim()) return;
                              void fetch(notesUrl, {
                                method: "POST",
                                headers: { "content-type": "application/json" },
                                body: JSON.stringify({
                                  text: draft.trim(),
                                  anchor: { kind: "cell", row: pinning.row, column: pinning.column },
                                }),
                              })
                                .then(loadNotes)
                                .catch(() => {});
                              setPinning(null);
                              setDraft("");
                            }
                          }}
                          placeholder={t("artifacts.whatIsWrongHere")}
                          className="w-full resize-none rounded-lg border border-input bg-background px-2 py-1.5 text-small outline-none"
                        />
                        <div className="mt-1 text-caption text-muted-foreground">
                          {t("artifacts.enterSavesEscapeCancels", { mod: modKey() })}
                        </div>
                      </div>
                    )}
                    {notes.length === 0 && !pinning && (
                      <div className="px-1 py-3 text-small leading-relaxed text-muted-foreground">
                        {t("artifacts.clickACellToLeave")}
                      </div>
                    )}
                    {notes.map((note) => (
                      <div
                        key={note.id}
                        className={cn(
                          "mb-1.5 rounded-xl border p-2",
                          note.resolved ? "opacity-50" : "bg-background",
                        )}
                      >
                        <div className="flex items-center justify-between">
                          <span className="rounded bg-muted px-1 text-caption font-semibold tabular-nums text-muted-foreground">
                            {anchorLabel(note.anchor)}
                          </span>
                          <div className="flex gap-0.5">
                            <button
                              title={note.resolved ? t("artifacts.reopen") : t("artifacts.markDone")}
                              onClick={() =>
                                void fetch(`${notesUrl}/${note.id}`, {
                                  method: "PATCH",
                                  headers: { "content-type": "application/json" },
                                  body: JSON.stringify({ resolved: !note.resolved }),
                                })
                                  .then(loadNotes)
                                  .catch(() => {})
                              }
                              className="rounded p-0.5 text-muted-foreground hover:text-foreground"
                            >
                              <Check size={12} />
                            </button>
                            <button
                              title={t("common.remove")}
                              onClick={() =>
                                void fetch(`${notesUrl}/${note.id}`, { method: "DELETE" })
                                  .then(loadNotes)
                                  .catch(() => {})
                              }
                              className="rounded p-0.5 text-muted-foreground hover:text-destructive"
                            >
                              <X size={12} />
                            </button>
                          </div>
                        </div>
                        <div className="mt-1 text-small leading-relaxed text-foreground">
                          {note.text}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            ) : (
              !error && <div className="p-6 text-body text-muted-foreground">{t("common.loading")}</div>
            ))}
          {viewer === "markdown" &&
            (text !== null ? (
              line ? (
                <NumberedText text={text} line={line.at} nonce={line.n} />
              ) : source ? (
                <pre className="size-full overflow-auto whitespace-pre-wrap bg-background p-5 font-mono text-body leading-relaxed text-foreground">
                  {text}
                </pre>
              ) : (
                <div className="size-full overflow-auto bg-background">
                  <div className="mx-auto max-w-[720px] px-6 py-6 text-ui leading-relaxed text-foreground">
                    <Markdownish text={text} />
                  </div>
                </div>
              )
            ) : (
              !error && <div className="p-6 text-body text-muted-foreground">{t("common.loading")}</div>
            ))}
          {viewer === "text" &&
            (text !== null ? (
              line ? (
                <NumberedText text={text} line={line.at} nonce={line.n} />
              ) : (
                <pre className="size-full overflow-auto whitespace-pre-wrap bg-background p-5 font-mono text-body leading-relaxed text-foreground">
                  {text}
                </pre>
              )
            ) : (
              !error && <div className="p-6 text-body text-muted-foreground">{t("common.loading")}</div>
            ))}
          {/* the notes rail */}
          {viewer === "none" && (
            <div className="flex size-full flex-col items-center justify-center gap-3 text-center">
              <span className="text-muted-foreground">{kind.icon}</span>
              <div className="text-ui text-muted-foreground">
                {t("artifacts.noPreviewForThisFile")}
              </div>
              <Button asChild size="sm" variant="secondary">
                <a href={`${href}?download`} download={fileBase(artifact.name)}>
                  <Download size={13} />
                  {t("artifacts.downloadName", { name: fileBase(artifact.name) })}
                </a>
              </Button>
            </div>
          )}
        </div>
    </>
  );
}

type Opening =
  | { phase: "idle" }
  | { phase: "opening" }
  | { phase: "open"; botId: string; artifact: ArtifactMeta }
  | { phase: "failed"; message: string; kind: FailureKind };

/**
 * A link in a reply that is a file rather than a page: the route a shared
 * file is served at, or the path the agent saved it to. Either way the
 * server says what it is (GET /api/artifacts/resolve), and it opens in the
 * same viewer as the file's card. A path that is not a shared file says
 * so and how to get it shared, instead of being a link that does nothing:
 * in the owner's own chat, Request share writes the ask into the composer
 * for them to send (GitHub 543). Try again is only for a way there that
 * failed for now; asking again for a file nobody shared changes nothing.
 */
export function SharedFileLink({
  href,
  children,
  className,
}: {
  href: string;
  children: React.ReactNode;
  className?: string;
}) {
  const [opening, setOpening] = useState<Opening>({ phase: "idle" });
  const host = useDockHost();
  const requestShare = useRequestShare();
  const target = fileTarget(href);
  const open = useCallback(async () => {
    setOpening({ phase: "opening" });
    try {
      const res = await fetch(`/api/artifacts/resolve?path=${encodeURIComponent(href)}`);
      const body = await res.json().catch(() => ({}) as Record<string, unknown>);
      if (!res.ok || !body.artifact) {
        const kind = failureKind(res.ok ? 404 : res.status, body);
        setOpening({
          phase: "failed",
          kind,
          message: kind === "not-shared" ? t("sharedFile.notShared") : openFailure(res.status, typeof body.error === "string" ? body.error : undefined),
        });
        return;
      }
      const found = { botId: String(body.botId), artifact: body.artifact as ArtifactMeta };
      if (host) {
        host.openDoc({ botId: found.botId, ...found.artifact });
        setOpening({ phase: "idle" });
      } else {
        setOpening({ phase: "open", ...found });
      }
    } catch {
      setOpening({ phase: "failed", kind: "temporary", message: openFailure(0) });
    }
  }, [href, host]);
  const actions = opening.phase === "failed" ? failureActions(opening.kind, Boolean(requestShare)) : null;

  return (
    <>
      <button
        type="button"
        // words of the reply drawn as a button, so a copy keeps them
        data-copy="keep"
        onClick={() => void open()}
        disabled={opening.phase === "opening"}
        title={t("artifacts.openName", { name: target?.kind === "artifact" ? fileBase(target.name) : href })}
        className={cn(
          "inline cursor-pointer text-left underline decoration-dotted underline-offset-2 [overflow-wrap:anywhere] hover:opacity-80 disabled:cursor-progress disabled:opacity-60",
          className,
        )}
      >
        {children}
      </button>
      {opening.phase === "open" && (
        <ArtifactViewer botId={opening.botId} artifact={opening.artifact} onClose={() => setOpening({ phase: "idle" })} />
      )}
      {opening.phase === "failed" && (
        <Dialog open onOpenChange={(isOpen) => !isOpen && setOpening({ phase: "idle" })}>
          <DialogContent className="max-w-[420px] gap-3 p-5">
            <DialogTitle className="text-ui">{t("artifacts.couldntOpenThisFile")}</DialogTitle>
            <div className="text-body leading-relaxed text-muted-foreground">
              {opening.message}
              {opening.kind === "not-shared" && ` ${actions?.requestShare ? t("sharedFile.requestShareHint") : t("sharedFile.askToShare")}`}
            </div>
            <div className="break-all font-mono text-small text-muted-foreground/80">{href}</div>
            <div className="flex justify-end gap-2">
              {actions?.tryAgain && (
                <Button size="sm" variant="secondary" onClick={() => void open()}>
                  {t("common.tryAgain")}
                </Button>
              )}
              {actions?.requestShare && requestShare && (
                <Button
                  size="sm"
                  variant="secondary"
                  onClick={() => {
                    // into the composer only: the owner reads it and sends it
                    requestShare(href);
                    setOpening({ phase: "idle" });
                  }}
                >
                  {t("sharedFile.requestShare")}
                </Button>
              )}
              <Button size="sm" onClick={() => setOpening({ phase: "idle" })}>
                {t("common.close")}
              </Button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </>
  );
}
