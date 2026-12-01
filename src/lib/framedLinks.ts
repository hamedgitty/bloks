// A web link inside an HTML artifact (GitHub 562).
//
// The page is drawn in a sandboxed srcdoc frame (components/Artifacts.tsx)
// that may run its scripts and nothing else. Left alone, a link in it
// takes the frame itself to the site, which nearly always refuses to be
// framed, and the viewer goes blank with no way back; a link that wants a
// new window, or a ⌘-click, is simply dropped, since the frame may not open
// one. Granting popups or the app's origin would hand the page more than a
// link needs, so the frame keeps its sandbox and says the address instead:
// a few lines carried in with the page post it to the viewer, and the
// viewer opens it the way a link in a chat opens (lib/chatLinks.ts).

/** What the frame posts, and the only thing the viewer listens for. */
export const FRAMED_LINK = "bloks:framed-link";

/**
 * Carried at the end of the page, where the parser still puts it in the
 * body and a doctype at the top keeps the page out of quirks mode. It
 * listens on the way back up, so a page that handles its own link (a tab
 * strip, a router) and says so with preventDefault keeps it.
 *
 * A srcdoc page has no address of its own to resolve against: the browser
 * lends it the app's. So a place in the page (#section) would load the
 * app's own address into the frame rather than scroll, and is moved to by
 * its fragment here instead, which stays inside the page. A path with no
 * <base> to give it a site points at nothing the page meant and is held
 * still; with one, it is the web link it reads as. Anything but the web
 * (mailto:, javascript:) is left to the frame, whose sandbox decides.
 *
 * ⌘, Ctrl, Shift, Alt or the middle button ask for the person's own
 * browser, as they do on a link in a reply. The parent's origin is not
 * known from an opaque frame, hence "*": the address is all that crosses,
 * and the page had it already.
 */
export const LINK_BRIDGE_JS = `(function () {
  function follow(e) {
    if (e.defaultPrevented || (e.button !== 0 && e.button !== 1)) return;
    var at = e.target;
    var a = at && at.closest ? at.closest("a") : null;
    if (!a) return;
    var raw = a.getAttribute("href") || a.getAttribute("xlink:href");
    if (!raw) return;
    if (raw.charAt(0) === "#") {
      if (e.button !== 0) return;
      e.preventDefault();
      location.hash = raw.slice(1);
      return;
    }
    var sited = /^([a-z][a-z0-9+.-]*:|\\/\\/)/i.test(raw) || document.querySelector("base[href]");
    if (!sited) {
      e.preventDefault();
      return;
    }
    var url;
    try { url = new URL(raw, document.baseURI); } catch (err) { return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    e.preventDefault();
    var outside = e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button === 1;
    parent.postMessage({ type: "${FRAMED_LINK}", url: url.href, outside: !!outside }, "*");
  }
  window.addEventListener("click", follow);
  window.addEventListener("auxclick", follow);
})();`;

/** The page as the frame is given it: the artifact, then the bridge. */
export function withLinkBridge(html: string): string {
  return `${html}\n<script>${LINK_BRIDGE_JS}</script>`;
}

export interface FramedLink {
  url: string;
  /** asked for the person's own browser, whatever the setting says */
  outside: boolean;
}

/**
 * A message the viewer will act on: from its own frame and no other
 * (another frame, an extension, the page itself can all post to this
 * window), shaped as the bridge shapes it, and an http(s) address once
 * parsed here again, since nothing the frame says is taken on its word.
 */
export function readFramedLink(
  message: { source: unknown; data: unknown },
  frame: unknown,
): FramedLink | null {
  if (!frame || message.source !== frame) return null;
  const data = message.data as { type?: unknown; url?: unknown; outside?: unknown } | null;
  if (!data || typeof data !== "object" || data.type !== FRAMED_LINK) return null;
  if (typeof data.url !== "string" || data.url.length > 8192) return null;
  let url: URL;
  try {
    url = new URL(data.url);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return { url: url.href, outside: data.outside === true };
}

/**
 * Where it goes: the chat's opener when there is one, which is null where
 * the person chose their own browser or this page has no browser that can
 * open it (a phone, a workspace's server without one); otherwise outside,
 * which the desktop shell hands to the default browser and a plain
 * browser opens as a tab.
 */
export function openFramedLink(
  link: FramedLink,
  openLink: ((url: string) => void) | null | undefined,
  openOutside: (url: string) => void,
): void {
  if (openLink && !link.outside) openLink(link.url);
  else openOutside(link.url);
}
