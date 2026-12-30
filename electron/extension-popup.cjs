// The one thing an extension's popup is told that Electron does not tell
// it: which tab is the person's (GitHub 510).
//
// In Chrome a popup hangs over a tab, and asks for it with
// chrome.tabs.query({ active: true, currentWindow: true }). Here it is a
// window of its own (extension-windows.mjs), and Electron counts a tab as
// active only while its page has the keyboard, which it never has while
// the popup is open. So the answer was always nobody, and a password
// manager's fill button had no page to fill.
//
// This is that answer and nothing else. It runs before the popup's own
// scripts, in the popup window alone, and replaces the one call for the
// one question. The main process names the tab: the one in front when the
// person opened the popup, by number. What the extension may then know of
// that tab or do to it is not decided here. Its address and title come
// from Electron's own list, which leaves them out for a site the extension
// has no permission for; and tabs.get, tabs.sendMessage and
// scripting.executeScript stay Electron's own, which hold it to its host
// permissions and to the tabs of its own workspace's browser.
//
// Nothing is left on the page for it to call: the question to the main
// process stays inside the function below.
const { contextBridge, ipcRenderer } = require("electron");

/** Runs in the popup's own page, written out as text to get there, so it
 * uses nothing from around it. */
function answerActiveTab(frontTab) {
  const tabs = globalThis.chrome?.tabs;
  if (typeof tabs?.query !== "function") return;
  const query = tabs.query.bind(tabs);
  /** WINDOW_ID_CURRENT: the window the question comes from. */
  const HERE = -2;
  tabs.query = function (info, callback) {
    const asksActive = info && typeof info === "object" && info.active === true && info.currentWindow !== false && info.lastFocusedWindow !== false;
    if (!asksActive) return callback === undefined ? query(info) : query(info, callback);
    // where it is asked about is answered here, and what the tab must be
    // (an address, a title, playing sound) by Electron's list as before
    const { active, currentWindow, lastFocusedWindow, windowId, highlighted, ...rest } = info;
    const pick = (id, list) =>
      list
        .filter((tab) => id !== null && tab.id === id && (windowId === undefined || windowId === HERE || windowId === tab.windowId))
        .map((tab) => ({ ...tab, active: true, highlighted: true, selected: true }));
    const front = frontTab().catch(() => null);
    if (callback === undefined) return front.then((id) => query(rest).then((list) => pick(id, list)));
    // through the callback form, so a refusal is in chrome.runtime.lastError
    void front.then((id) => query(rest, (list) => callback(list ? pick(id, list) : list)));
  };
}

contextBridge.executeInMainWorld({
  func: answerActiveTab,
  args: [() => ipcRenderer.invoke("extension-popup:front-tab")],
});
