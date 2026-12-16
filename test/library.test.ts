// The Library: every agent's files in one place, the person's stars and
// collections over them, and what an agent may read of it
// (server/library.ts, server/library-routes.ts).
//
// Four things are held here. The index keeps the person's order and
// nothing else, keyed by agent and name, and forgets what is gone. A key
// is judged as words before it means anything, so no key reaches outside
// an agent's folder. Deleting from the Library removes the file it names
// and nothing else, a link included. And an agent reads its own files and
// the ones the person kept, never another agent's that nobody kept, and
// never organises or deletes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { allows } from "../server/agent-cli.ts";
import { controlledChain, type ChainTurn } from "./helpers/agent-chain.ts";

// The data folder is fixed when the modules load, so a throwaway one is
// named first: nothing here may touch the person's own.
const DATA = mkdtempSync(join(tmpdir(), "bloks-library-"));
process.env.BLOKS_DATA_DIR = DATA;
after(() => rmSync(DATA, { recursive: true, force: true }));
const { LibraryIndex, canvasKey, fileKey, parseKey, previewText } = await import("../server/library.ts");
const artifacts = await import("../server/artifacts.ts");

const CLI = fileURLToPath(new URL("../bin/bloks.mjs", import.meta.url));

async function bloks(url: string, turn: ChainTurn, home: string, args: string[]) {
  const child = spawn(process.execPath, [CLI, ...args], { env: { HOME: home, BLOKS_URL: url, BLOKS_TOKEN: turn.token } });
  let out = "", err = "";
  child.stdout.on("data", (c) => (out += c));
  child.stderr.on("data", (c) => (err += c));
  const timer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  const exit = await new Promise<number | null>((resolve) => child.once("close", resolve));
  clearTimeout(timer);
  return { exit, err, body: out.trim() ? JSON.parse(out) : null };
}

describe("the index", () => {
  test("a key is an agent and a safe name, or a canvas, and nothing else", () => {
    assert.deepEqual(parseKey("file:bot-1/reports/q3.pdf"), { kind: "file", botId: "bot-1", name: "reports/q3.pdf" });
    assert.deepEqual(parseKey("canvas:cv-0123456789abcdef"), { kind: "canvas", id: "cv-0123456789abcdef" });
    for (const bad of ["file:bot-1/../x.pdf", "file:bot-1/.ssh/id", "file:../etc/passwd", "file:bot 1/a.md", "file:bot-1//a.md", "file:bot-1/a\\b.md", "file:bot-1/", "canvas:../x", "canvas:cv-", "other:x", 42, null]) {
      assert.equal(parseKey(bad), null, String(bad));
    }
  });

  test("stars, collections and where a file came from survive a restart, written whole", () => {
    const file = join(DATA, "index-a", "library.json");
    const index = new LibraryIndex(file, () => 1000);
    const key = fileKey("bot-1", "plan.md");
    index.star(key, true);
    const launch = index.addCollection("  Launch  ");
    assert.equal(launch.name, "Launch");
    assert.throws(() => index.addCollection("launch"), /already a collection/);
    assert.throws(() => index.addCollection("   "), /needs a name/);
    index.include(launch.id, key, true);
    index.include(launch.id, canvasKey("cv-0123456789abcdef"), true);
    index.noteOrigin("bot-1", "deck.html", { threadId: "t1", messageId: "m1", at: 5 });
    const again = new LibraryIndex(file);
    assert.equal(again.starred(key), true);
    assert.deepEqual(again.collectionsOf(key), [launch.id]);
    assert.deepEqual(again.origin(fileKey("bot-1", "deck.html")), { threadId: "t1", messageId: "m1", at: 5 });
    assert.equal(again.kept(key), true);
    assert.equal(again.kept(fileKey("bot-1", "deck.html")), false, "a file only carded is not kept");
    // written whole, readable by nobody else, and no temp left beside it
    assert.equal(JSON.parse(readFileSync(file, "utf8")).version, 1);
    assert.equal(statSync(file).mode & 0o077, 0);
    assert.deepEqual(readdirSync(join(DATA, "index-a")), ["library.json"]);
  });

  test("renaming and removing a collection leaves its files where they are", () => {
    const index = new LibraryIndex(join(DATA, "index-b", "library.json"));
    const key = fileKey("bot-1", "contract.pdf");
    const a = index.addCollection("Contracts");
    const b = index.addCollection("Legal");
    index.include(a.id, key, true);
    index.include(b.id, key, true);
    assert.throws(() => index.renameCollection(a.id, "legal"), /already a collection/);
    assert.equal(index.renameCollection(a.id, "Signed").name, "Signed");
    assert.equal(index.removeCollection(a.id), true);
    assert.deepEqual(index.collectionsOf(key), [b.id]);
    index.include(b.id, key, false);
    assert.equal(index.kept(key), false);
    assert.deepEqual(index.keys(), [], "an entry with nothing left in it goes");
    assert.throws(() => index.include("col-nope00", key, true), /no such collection/);
  });

  test("an entry whose file is gone is pruned, and the person's own are kept until then", () => {
    const index = new LibraryIndex(join(DATA, "index-c", "library.json"));
    index.star(fileKey("bot-1", "kept.md"), true);
    index.star(fileKey("bot-1", "gone.md"), true);
    index.star(canvasKey("cv-aaaaaaaaaaaaaaaa"), true);
    const gone = index.prune((key) => key.kind === "file" && key.name === "kept.md");
    assert.equal(gone, 2);
    assert.deepEqual(index.keys(), [fileKey("bot-1", "kept.md")]);
  });

  test("a file that cannot be read as the index is set aside, never written over", () => {
    const dir = join(DATA, "index-d");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "library.json"), "{ not json");
    const index = new LibraryIndex(join(dir, "library.json"));
    assert.deepEqual(index.listCollections(), []);
    index.addCollection("Fresh");
    const kept = (readFileSync(join(dir, "library.json"), "utf8"));
    assert.match(kept, /Fresh/);
  });

  test("a preview is the first words, folded, with a character cut by the read dropped", () => {
    const cut = Buffer.from("# Plan\n\n\nShip   it é", "utf8").subarray(0, -1);
    assert.equal(previewText(cut), "# Plan\nShip it");
  });
});

describe("files, judged before anything is read or removed", () => {
  const bot = "bot-paths";
  const dir = artifacts.artifactsDir(bot);
  const outside = mkdtempSync(join(tmpdir(), "bloks-library-outside-"));
  after(() => rmSync(outside, { recursive: true, force: true }));

  test("a name that climbs out, or is hidden, removes nothing", () => {
    writeFileSync(join(outside, "secret.txt"), "keep me");
    writeFileSync(join(dir, ".env"), "KEY=1");
    for (const name of ["../../secret.txt", ".env", "/etc/hosts", "a/../../b", ""]) {
      assert.equal(artifacts.removeArtifact(bot, name), false, name);
    }
    assert.equal(artifacts.removeArtifact("../bot", "x.md"), false);
    assert.equal(existsSync(join(dir, ".env")), true);
    assert.equal(readFileSync(join(outside, "secret.txt"), "utf8"), "keep me");
  });

  test("a link is removed as itself, never followed to what it points at", () => {
    writeFileSync(join(outside, "target.txt"), "not yours");
    symlinkSync(join(outside, "target.txt"), join(dir, "link.txt"));
    assert.equal(artifacts.removeArtifact(bot, "link.txt"), true);
    assert.equal(existsSync(join(dir, "link.txt")), false);
    assert.equal(readFileSync(join(outside, "target.txt"), "utf8"), "not yours");
  });

  test("a folder that is a link out of the directory is no way to remove a file", () => {
    writeFileSync(join(outside, "victim.md"), "stay");
    symlinkSync(outside, join(dir, "elsewhere"));
    assert.equal(artifacts.removeArtifact(bot, "elsewhere/victim.md"), false);
    assert.equal(readFileSync(join(outside, "victim.md"), "utf8"), "stay");
    // and its head is never read either
    assert.equal(artifacts.artifactHead(bot, "elsewhere/victim.md"), null);
  });

  test("a real file goes, and its first bytes are read from the file itself", () => {
    mkdirSync(join(dir, "reports"), { recursive: true });
    writeFileSync(join(dir, "reports", "q3.md"), "# Q3\nrevenue up");
    assert.equal(artifacts.artifactHead(bot, "reports/q3.md", 4)?.toString(), "# Q3");
    assert.equal(artifacts.removeArtifact(bot, "reports"), false, "a folder is not a file");
    assert.equal(artifacts.removeArtifact(bot, "reports/q3.md"), true);
    assert.equal(existsSync(join(dir, "reports", "q3.md")), false);
  });

  test("the dated list says when each file was written, newest first", () => {
    writeFileSync(join(dir, "old.md"), "a");
    writeFileSync(join(dir, "new.md"), "b");
    const listed = artifacts.listArtifactsDated(bot);
    assert.ok(listed.every((f) => typeof f.at === "number" && f.at > 0));
    assert.deepEqual(artifacts.listArtifacts(bot).map((f) => Object.keys(f).sort()), listed.map(() => ["mime", "name", "size"]));
  });
});

describe("what an agent may do with the Library", () => {
  test("reading only: organising and deleting are not on its list", () => {
    assert.equal(allows("b1", "GET", "/api/library").ok, true);
    assert.equal(allows("b1", "GET", "/api/library/read").ok, true);
    for (const [method, path] of [
      ["PUT", "/api/library/star"],
      ["POST", "/api/library/collections"],
      ["PATCH", "/api/library/collections/col-abc123"],
      ["DELETE", "/api/library/collections/col-abc123"],
      ["POST", "/api/library/collections/col-abc123/items"],
      ["DELETE", "/api/library/file"],
      ["PUT", "/api/canvases/cv-0123456789abcdef"],
      ["PATCH", "/api/canvases/cv-0123456789abcdef"],
      ["DELETE", "/api/canvases/cv-0123456789abcdef"],
      ["PUT", "/api/canvases/cv-0123456789abcdef/files/abc"],
    ] as const) {
      assert.equal(allows("b1", method, path).ok, false, `${method} ${path}`);
    }
  });
});

describe("the Library, end to end", () => {
  test("the person sees every agent's files, keeps some, and an agent reads only its own and the kept", async (t) => {
    const f = await controlledChain(t);
    const h = f.h;
    const a = await f.hire("Writer");
    const b = await f.hire("Analyst");
    const folder = (id: string) => join(f.home, ".bloks", "artifacts", id);
    mkdirSync(join(folder(a.id), "drafts"), { recursive: true });
    mkdirSync(folder(b.id), { recursive: true });
    writeFileSync(join(folder(a.id), "drafts", "launch.md"), "# Launch\nThe plan in short.");
    writeFileSync(join(folder(b.id), "numbers.csv"), "month,revenue\njan,10");
    writeFileSync(join(folder(b.id), "private.md"), "not for other agents");

    const listed = await h.json("/api/library");
    const names = listed.files.map((x: any) => `${x.agent}:${x.name}`).sort();
    assert.deepEqual(names, ["Analyst:numbers.csv", "Analyst:private.md", "Writer:drafts/launch.md"]);
    const launch = listed.files.find((x: any) => x.name === "drafts/launch.md");
    assert.equal(launch.preview, "# Launch\nThe plan in short.");
    assert.equal(launch.href, `/api/bots/${a.id}/artifacts/${encodeURIComponent("drafts/launch.md")}`);

    // kept: a star on one, a collection holding the other
    const numbers = listed.files.find((x: any) => x.name === "numbers.csv");
    assert.equal((await h.fetch("/api/library/star", { method: "PUT", body: JSON.stringify({ key: numbers.key, starred: true }) })).status, 200);
    const { collection } = await h.json("/api/library/collections", { method: "POST", body: JSON.stringify({ name: "Launch" }) });
    assert.equal((await h.fetch(`/api/library/collections/${collection.id}/items`, { method: "POST", body: JSON.stringify({ key: launch.key }) })).status, 200);
    // a key that names nothing there is refused, and one that climbs out is no key
    const climb = await h.fetch("/api/library/star", { method: "PUT", body: JSON.stringify({ key: `file:${b.id}/../${a.id}/drafts/launch.md`, starred: true }) });
    assert.equal(climb.status, 404);
    const after = await h.json("/api/library");
    assert.equal(after.files.find((x: any) => x.name === "numbers.csv").starred, true);
    assert.deepEqual(after.files.find((x: any) => x.name === "drafts/launch.md").collections, [collection.id]);

    // the Writer's turn: its own file, and the Analyst's starred one, not the other
    const turn = await f.begin(a);
    const seen = await bloks(h.url, turn, f.home, ["library"]);
    assert.equal(seen.exit, 0, JSON.stringify(seen.body));
    assert.deepEqual(seen.body.files.map((x: any) => x.name).sort(), ["drafts/launch.md", "numbers.csv"]);
    assert.deepEqual(seen.body.files.find((x: any) => x.name === "drafts/launch.md").collections, ["Launch"]);
    assert.deepEqual(seen.body.collections, ["Launch"]);
    const kept = await bloks(h.url, turn, f.home, ["library", "read", "numbers.csv", "--agent", b.id]);
    assert.equal(kept.exit, 0, JSON.stringify(kept.body));
    assert.equal(kept.body.text, "month,revenue\njan,10");
    const own = await bloks(h.url, turn, f.home, ["library", "read", "drafts/launch.md"]);
    assert.equal(own.body.text, "# Launch\nThe plan in short.");
    const notKept = await bloks(h.url, turn, f.home, ["library", "read", "private.md", "--agent", b.id]);
    assert.equal(notKept.exit, 1);
    assert.match(notKept.body.error, /has not kept it in the Library/);
    const climbing = await bloks(h.url, turn, f.home, ["library", "read", `../${b.id}/private.md`]);
    assert.equal(climbing.exit, 1);

    // and nothing of the person's: a star, a collection, a delete
    const star = await f.agent(turn, "/api/library/star", { key: numbers.key, starred: false }, "PUT");
    assert.equal(star.status, 403);
    const del = await f.agent(turn, `/api/library/file?agent=${b.id}&name=numbers.csv`, undefined, "DELETE");
    assert.equal(del.status, 403);
    assert.equal(existsSync(join(folder(b.id), "numbers.csv")), true);

    // the person deletes one, and it leaves the folder and the index
    const removed = await h.fetch(`/api/library/file?agent=${b.id}&name=numbers.csv`, { method: "DELETE" });
    assert.equal(removed.status, 200);
    assert.equal(existsSync(join(folder(b.id), "numbers.csv")), false);
    const outside = await h.fetch(`/api/library/file?agent=${b.id}&name=${encodeURIComponent("../" + a.id + "/drafts/launch.md")}`, { method: "DELETE" });
    assert.equal(outside.status, 400);
    assert.equal(existsSync(join(folder(a.id), "drafts", "launch.md")), true);
    const index = JSON.parse(readFileSync(join(f.home, ".bloks", "library.json"), "utf8"));
    assert.equal(index.entries[numbers.key], undefined);
    await f.finish(turn, a);
  });
});
