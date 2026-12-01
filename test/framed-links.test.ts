// A link inside an HTML artifact (GitHub 562): the sandboxed frame says
// the address instead of leaving for it, the viewer takes it only from its
// own frame and only for the web, and it opens where a chat link would.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

import { FRAMED_LINK, LINK_BRIDGE_JS, openFramedLink, readFramedLink, withLinkBridge } from "../src/lib/framedLinks.ts";

type Posted = { type: string; url: string; outside: boolean };

/**
 * The bridge running in a frame of its own, with only what it touches. A
 * srcdoc page is lent the address of the page that frames it, the app's,
 * unless it names a <base> of its own.
 */
function frameWithBridge(base: string | null = null) {
  const listeners: Record<string, ((e: unknown) => void)[]> = {};
  const posted: Posted[] = [];
  const location = { hash: "" };
  const window = {
    addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] ??= []).push(fn),
  };
  vm.runInNewContext(LINK_BRIDGE_JS, {
    window,
    location,
    document: {
      baseURI: base ?? "http://127.0.0.1:5173/chat/alex",
      querySelector: (sel: string) => (sel === "base[href]" && base ? {} : null),
    },
    // copied out, as a message is: the frame's objects are of its own realm
    parent: { postMessage: (data: Posted, origin: string) => (assert.equal(origin, "*"), posted.push({ ...data })) },
    URL,
  });
  const click = (
    attrs: Record<string, string> | null,
    init: { type?: string; button?: number; metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; defaultPrevented?: boolean } = {},
  ) => {
    const anchor = attrs && { getAttribute: (name: string) => attrs[name] ?? null };
    // the click lands on something inside the link, as it usually does
    const target = { closest: (sel: string) => (sel === "a" ? anchor : null) };
    const event = {
      target,
      button: init.button ?? 0,
      metaKey: !!init.metaKey,
      ctrlKey: !!init.ctrlKey,
      shiftKey: !!init.shiftKey,
      altKey: !!init.altKey,
      defaultPrevented: !!init.defaultPrevented,
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const fn of listeners[init.type ?? "click"] ?? []) fn(event);
    return event.defaultPrevented;
  };
  return { posted, click, location };
}

test("a web link in the page is said to the viewer, and the frame stays where it is", () => {
  const frame = frameWithBridge();
  assert.equal(frame.click({ href: "https://example.com/docs?q=1" }), true);
  assert.deepEqual(frame.posted, [{ type: FRAMED_LINK, url: "https://example.com/docs?q=1", outside: false }]);
  // one that asked for a new window is the same link
  assert.equal(frame.click({ href: "http://example.org/", target: "_blank" }), true);
  assert.equal(frame.posted[1].url, "http://example.org/");
  // and so is one drawn in SVG
  assert.equal(frame.click({ "xlink:href": "https://example.net/" }), true);
  assert.equal(frame.posted[2].url, "https://example.net/");
});

test("⌘, Ctrl, Shift, Alt and the middle button ask for the person's own browser", () => {
  const frame = frameWithBridge();
  frame.click({ href: "https://example.com/" }, { metaKey: true });
  frame.click({ href: "https://example.com/" }, { ctrlKey: true });
  frame.click({ href: "https://example.com/" }, { shiftKey: true });
  frame.click({ href: "https://example.com/" }, { altKey: true });
  frame.click({ href: "https://example.com/" }, { type: "auxclick", button: 1 });
  assert.deepEqual(frame.posted.map((p) => p.outside), [true, true, true, true, true]);
});

test("what is not a web link stays the page's own", () => {
  const frame = frameWithBridge();
  for (const href of ["mailto:a@example.com", "javascript:alert(1)", "data:text/html,hi", "file:///etc/hosts", "about:blank"]) {
    assert.equal(frame.click({ href }), false, href);
  }
  // a page that took the click itself keeps it
  assert.equal(frame.click({ href: "https://example.com/" }, { defaultPrevented: true }), true);
  // not a link at all, a link with no address, the right button
  assert.equal(frame.click(null), false);
  assert.equal(frame.click({}), false);
  assert.equal(frame.click({ href: "https://example.com/" }, { type: "auxclick", button: 2 }), false);
  assert.deepEqual(frame.posted, []);
});

test("a place in the page is moved to inside the page, not loaded from the app's address", () => {
  const frame = frameWithBridge();
  assert.equal(frame.click({ href: "#results" }), true);
  assert.equal(frame.location.hash, "results");
  assert.equal(frame.click({ href: "#" }), true);
  assert.equal(frame.location.hash, "");
  // the middle button on one asks for nothing
  assert.equal(frame.click({ href: "#results" }, { type: "auxclick", button: 1 }), false);
  assert.equal(frame.location.hash, "");
  assert.deepEqual(frame.posted, []);
});

test("a path with no site of its own is held still rather than opening the app's pages", () => {
  const frame = frameWithBridge();
  for (const href of ["next.html", "/api/files", "../up", "?q=1"]) {
    assert.equal(frame.click({ href }), true, href);
  }
  assert.equal(frame.posted.length, 0);
  // one with its own site is still a web link
  frame.click({ href: "//example.com/x" });
  assert.equal(frame.posted[0].url, "http://example.com/x");
});

test("a page with its own base resolves its links against it", () => {
  const frame = frameWithBridge("https://example.com/guide/");
  frame.click({ href: "part-2.html" });
  assert.equal(frame.posted[0].url, "https://example.com/guide/part-2.html");
});

test("the bridge goes after the page, so a doctype stays first", () => {
  const page = "<!doctype html><html><body><a href=\"https://example.com\">x</a></body></html>";
  const framed = withLinkBridge(page);
  assert.ok(framed.startsWith(page));
  assert.ok(framed.endsWith(`<script>${LINK_BRIDGE_JS}</script>`));
});

test("the viewer takes a link only from its own frame, and only to the web", () => {
  const own = {};
  const said = (data: unknown, source: unknown = own) => readFramedLink({ source, data }, own);
  assert.deepEqual(said({ type: FRAMED_LINK, url: "https://example.com/a" }), { url: "https://example.com/a", outside: false });
  assert.deepEqual(said({ type: FRAMED_LINK, url: "http://example.com", outside: true }), { url: "http://example.com/", outside: true });
  // another frame, the app's own window, or a viewer with no frame yet
  assert.equal(said({ type: FRAMED_LINK, url: "https://example.com" }, {}), null);
  assert.equal(said({ type: FRAMED_LINK, url: "https://example.com" }, null), null);
  assert.equal(readFramedLink({ source: null, data: { type: FRAMED_LINK, url: "https://example.com" } }, null), null);
  assert.equal(readFramedLink({ source: undefined, data: { type: FRAMED_LINK, url: "https://example.com" } }, undefined), null);
  // anything but the web, however it is spelled
  for (const url of ["javascript:alert(1)", "JavaScript:alert(1)", "file:///etc/hosts", "data:text/html,hi", "blob:https://example.com/x", "bloks://x", "about:srcdoc", "/api/files", "not a url"]) {
    assert.equal(said({ type: FRAMED_LINK, url }), null, url);
  }
  // messages that are not this one
  assert.equal(said(null), null);
  assert.equal(said("https://example.com"), null);
  assert.equal(said({ type: "other", url: "https://example.com" }), null);
  assert.equal(said({ type: FRAMED_LINK, url: 42 }), null);
  assert.equal(said({ type: FRAMED_LINK, url: `https://example.com/${"a".repeat(9000)}` }), null);
  // only a real true asks for outside
  assert.equal(said({ type: FRAMED_LINK, url: "https://example.com", outside: "yes" })?.outside, false);
});

test("it opens where a chat link opens: the dock's browser, or the person's own", () => {
  const seen: string[] = [];
  const dock = (url: string) => seen.push(`dock ${url}`);
  const outside = (url: string) => seen.push(`outside ${url}`);
  openFramedLink({ url: "https://example.com/", outside: false }, dock, outside);
  // the person chose their own browser, or this page has none it can drive
  openFramedLink({ url: "https://example.com/", outside: false }, null, outside);
  openFramedLink({ url: "https://example.com/", outside: false }, undefined, outside);
  // ⌘-click
  openFramedLink({ url: "https://example.com/", outside: true }, dock, outside);
  assert.deepEqual(seen, ["dock https://example.com/", "outside https://example.com/", "outside https://example.com/", "outside https://example.com/"]);
});

test("the viewer frames the page with the bridge, keeps its sandbox, and asks the chat's opener", () => {
  const source = readFileSync(new URL("../src/components/Artifacts.tsx", import.meta.url), "utf8");
  assert.match(source, /srcDoc=\{withLinkBridge\(html\)\}\s+sandbox="allow-scripts"\s/);
  // nothing wider: the app's origin, popups or top navigation for an artifact
  assert.doesNotMatch(source, /allow-same-origin|allow-popups|allow-top-navigation/);
  assert.match(source, /readFramedLink\(e, frame\.current\?\.contentWindow\)/);
  assert.match(source, /openFramedLink\(link, hostNow\.current\?\.openLink,/);
  // the chat's opener is the one that honours the setting (GitHub 539)
  for (const view of ["ChatView", "RoomView"]) {
    const chat = readFileSync(new URL(`../src/components/${view}.tsx`, import.meta.url), "utf8");
    assert.match(chat, /openLink: linksOpenInDock\(browserWhere, chatLinksIn\)/, view);
  }
});
