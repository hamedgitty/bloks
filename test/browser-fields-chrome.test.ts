// What a person has typed into a page's private fields, as both browsers
// an agent can have read it back, on the Chrome installed on this machine
// rather than a fake one: the Bloks browser's snapshot and picture
// (server/browser-core.mjs) and the agent's own Chrome's
// (server/page-script.ts, server/browser-proxy.ts).
//
// It starts a real headless Chrome, so it runs only when asked:
// BLOKS_REAL_CHROME=1, with a Chrome, Chromium, Brave or Edge where
// server/cdp.ts chromePath looks. The rule itself is tested everywhere in
// test/app-browser-electron.test.ts and test/browser-page.test.ts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { coverFields, runOnTab, type TabHandle } from "../server/browser-core.mjs";
import { chromePath, launch, listTargets, Session } from "../server/cdp.ts";

const skip = !process.env.BLOKS_REAL_CHROME ? "set BLOKS_REAL_CHROME=1 to run on this machine's Chrome" : !chromePath() ? "no Chrome on this machine" : false;

const PAGE = `<!doctype html><title>Pay</title><form>
<label>Email <input name="email" value="me@x.test"></label>
<label>Password <input type="password" value="hunter2hunter2"></label>
<label>Shown <input type="text" autocomplete="current-password" value="shownsecret"></label>
<label>Card number <input id="card" name="field_9" value="4242 4242 4242 4242"></label>
<label>Reference <input name="ref" value="4111111111111111"></label>
<label>CVC <input name="field_3" style="color: red;" value="737"></label>
<label>Month <select autocomplete="cc-exp-month"><option>10<option selected>11</select></label>
<input name="ccnum" value="5555 5555 5555 4444">
</form>`;

/** The card form as most shops have it: in a frame, their own or the
 * payment company's. */
const FRAMED = (elsewhere: string) => `<!doctype html><title>Pay</title>
<iframe id="own" src="/card" style="width: 300px;"></iframe>
<iframe id="theirs" title="Secure payment input frame" src="${elsewhere}/card"></iframe>
<iframe id="map" title="Map" src="${elsewhere}/map"></iframe>`;
const CARD = `<!doctype html><label>Card number <input id="card" name="field_9" value="4242 4242 4242 4242"></label>`;

const SECRETS = /hunter2|shownsecret|4242|4111|737|5555|"11" selected|value="11"/;

test("neither browser says what a private field holds, and a picture leaves the page as it was", { skip }, async (t) => {
  const site = createServer((req, res) => {
    const { port } = site.address() as AddressInfo;
    const body = req.url === "/framed" ? FRAMED(`http://localhost:${port}`) : req.url === "/card" ? CARD : req.url === "/map" ? "A map" : PAGE;
    res.setHeader("content-type", "text/html").end(body);
  });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  t.after(() => site.close());
  const url = `http://127.0.0.1:${(site.address() as AddressInfo).port}/`;
  const profile = mkdtempSync(join(tmpdir(), "bloks-real-fields-"));
  t.after(() => rmSync(profile, { recursive: true, force: true, maxRetries: 5 }));
  const port = await launch(profile, undefined, { headless: true });
  const [target] = await listTargets(port);
  const session = new Session(target.webSocketDebuggerUrl);
  await session.open();
  t.after(async () => {
    await session.send("Browser.close").catch(() => {});
    session.close();
  });
  const tab: TabHandle = { cdp: (method, params) => session.send(method, params), url: () => url, title: () => "Pay", load: () => {} };

  const ours = (await runOnTab(tab, { action: "open", url })).text ?? "";
  assert.match(ours, /"Email" value="me@x\.test"/);
  assert.equal(ours.match(/filled in, value hidden/g)?.length, 7, ours);
  assert.doesNotMatch(ours, SECRETS);

  // the picture: dotted out while it is taken, and nothing left behind
  const security = `[...document.querySelectorAll("input,select")].map((el) => getComputedStyle(el).webkitTextSecurity).join()`;
  const styles = `[...document.querySelectorAll("[style]")].map((el) => el.outerHTML).join()`;
  const before = await session.evaluate<string>(styles);
  const uncover = await coverFields(tab);
  assert.equal(await session.evaluate(security), "none,disc,disc,disc,disc,disc,disc,disc");
  await uncover();
  assert.equal(await session.evaluate(security), "none,disc,none,none,none,none,none,none");
  assert.equal(await session.evaluate(styles), before);

  // in frames: the shop's own is dotted out like the page, the payment
  // company's is blurred whole, and any other is let be
  const framed = (await runOnTab(tab, { action: "open", url: `${url}framed` })).text ?? "";
  assert.doesNotMatch(framed, SECRETS);
  const look = `[getComputedStyle(own.contentDocument.getElementById("card")).webkitTextSecurity, ...[own, theirs, map].map((el) => getComputedStyle(el).filter)].join()`;
  const frames = await session.evaluate<string>(styles);
  const clear = await coverFields(tab);
  assert.equal(await session.evaluate(look), "disc,none,blur(12px),none");
  await clear();
  assert.equal(await session.evaluate(look), "none,none,none,none");
  assert.equal(await session.evaluate(styles), frames);
  await runOnTab(tab, { action: "open", url });

  // the agent's own Chrome, through the server its tools come from
  const proxy = spawn(process.execPath, [fileURLToPath(new URL("../server/browser-proxy.ts", import.meta.url))], {
    env: { ...process.env, BLOKS_BROWSER_PROFILE: "", BLOKS_BROWSER_PORT: String(port) },
    stdio: ["pipe", "pipe", "inherit"],
  });
  t.after(() => proxy.kill());
  const said = new Promise<any>((resolve) => {
    let text = "";
    proxy.stdout.on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) resolve(JSON.parse(text.split("\n")[0]));
    });
  });
  proxy.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "browser_snapshot", arguments: {} } })}\n`);
  const theirs = String((await said).result.content[0].text);
  assert.match(theirs, /"Email" value="me@x\.test"/);
  assert.equal(theirs.match(/filled in, value hidden/g)?.length, 6, theirs);
  assert.doesNotMatch(theirs, SECRETS);
});
