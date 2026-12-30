// The room's workstation dock (GitHub 522, 523): whose tools a room's side
// dock shows, which conversation they are read from, and the dot on each
// face. These walk what is remembered, what never moves on its own, and
// what a room must not show.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  chatKey,
  chooseAgent,
  chosenAgent,
  closeTab,
  dock,
  hideDock,
  isRoomKey,
  MAX_PLACES,
  mayReveal,
  mayShow,
  parseDock,
  placeIn,
  REVEAL_WIDTH,
  roomAgentKey,
  roomKey,
  showPanel,
  toggleDock,
  type DockState,
} from "../src/lib/dock.ts";
import { agentStatus, laneInRoom, rowsOfAgent, stepInRow } from "../src/lib/roomDock.ts";
import { memberCan } from "../server/member-access.ts";
import type { Message } from "../src/state/reducer.ts";

const empty = (): DockState => ({ places: {}, width: 480 });
const row = (over: Partial<Message>): Message => ({ id: Math.random().toString(36).slice(2), role: "bot", at: 1, ...over }) as Message;

describe("whose tools a room's dock shows", () => {
  test("the room itself until the person picks, and each agent keeps its own tabs", () => {
    let s = showPanel(empty(), roomKey("r"), "topic", 1);
    assert.equal(chosenAgent(placeIn(s, roomKey("r")), ["a", "b"]), null);
    s = chooseAgent(s, "r", "a", 2);
    assert.equal(chosenAgent(placeIn(s, roomKey("r")), ["a", "b"]), "a");
    const a = roomAgentKey("r", "a");
    assert.equal(placeIn(s, a).open, true, "the dock stays open");
    assert.equal(placeIn(s, a).panel, null, "on its list: nothing is opened for the person");
    s = showPanel(s, a, "terminal", 3);
    s = chooseAgent(s, "r", "b", 4);
    assert.deepEqual(placeIn(s, roomAgentKey("r", "b")).tabs, []);
    s = chooseAgent(s, "r", "a", 5);
    assert.equal(placeIn(s, a).panel, "terminal", "back where it was left");
    s = chooseAgent(s, "r", null, 6);
    assert.equal(chosenAgent(placeIn(s, roomKey("r")), ["a", "b"]), null);
    assert.equal(placeIn(s, roomKey("r")).panel, "topic");
  });

  test("an agent hidden with its dock comes back open, on the tab last there", () => {
    const a = roomAgentKey("r", "a");
    let s = chooseAgent(empty(), "r", "a", 1);
    s = showPanel(showPanel(s, a, "changes", 2), a, "terminal", 3);
    s = hideDock(s, a, 4);
    assert.equal(placeIn(toggleDock(s, a, ["changes", "terminal"], 5), a).panel, "terminal");
    s = closeTab(chooseAgent(s, "r", "a", 6), a, "terminal", 7);
    assert.equal(placeIn(s, a).panel, "changes");
  });

  test("remembered per room, and only for an agent still in it", () => {
    let s = chooseAgent(empty(), "r", "a", 1);
    s = chooseAgent(s, "other", "b", 2);
    const back = parseDock(JSON.stringify(s.places), null);
    assert.equal(chosenAgent(placeIn(back, roomKey("r")), ["a", "b"]), "a");
    assert.equal(chosenAgent(placeIn(back, roomKey("other")), ["a", "b"]), "b");
    assert.equal(chosenAgent(placeIn(back, roomKey("r")), ["b"]), null, "one who left gives the dock back to the room");
  });

  test("a stored choice that is not an agent's id, or not a room's, is dropped", () => {
    const back = parseDock(
      JSON.stringify({
        [roomKey("r")]: { open: true, panel: "docs", tabs: ["docs"], docs: [], agent: "../x" },
        [roomAgentKey("r", "a")]: { open: true, panel: "docs", tabs: ["docs"], docs: [], agent: "a" },
        [chatKey("a", "l")]: { open: true, panel: "docs", tabs: ["docs"], docs: [], agent: "a" },
      }),
      null,
    );
    for (const place of Object.values(back.places)) assert.equal(place.agent, undefined);
  });

  test("a room and all its agents' tools count as one conversation remembered", () => {
    let s = empty();
    for (let i = 0; i < MAX_PLACES - 1; i++) s = showPanel(s, chatKey("bot", `l${i}`), "docs", i + 1);
    for (let i = 0; i < 12; i++) s = chooseAgent(s, "r", `a${i}`, 1000 + i);
    assert.equal(placeIn(s, chatKey("bot", "l0")).open, true, "twelve agents push no chat out");
    s = showPanel(s, chatKey("bot", "late"), "docs", 2000);
    assert.equal(placeIn(s, chatKey("bot", "l0")).at, 0, "one more conversation does");
    assert.equal(placeIn(s, roomAgentKey("r", "a0")).at, 1000, "and a room's agents stay with it");
  });

  test("nothing an agent does opens or changes it", () => {
    const key = roomAgentKey("r", "a");
    assert.equal(isRoomKey(key), true);
    assert.equal(mayReveal(key, placeIn(empty(), key), "browser", { width: REVEAL_WIDTH + 500, typingInDock: false }), false);
    assert.equal(mayShow(key, placeIn(empty(), key), { width: REVEAL_WIDTH + 500, typingInDock: false, turn: "t" }), false);
    dock.chooseAgent("room-live", "a");
    dock.setCurrent(roomAgentKey("room-live", "a"));
    const before = dock.get();
    assert.equal(dock.reveal("computer", REVEAL_WIDTH + 500), false);
    assert.equal(dock.ask({ botId: "b", threadId: "lane", panel: "docs" }, REVEAL_WIDTH + 500), false);
    assert.equal(dock.get(), before);
  });
});

describe("which conversation an agent's tools are read from", () => {
  const bot = { id: "a", threadId: "first", activeTaskId: "open", tasks: [{ id: "first" }, { id: "open" }, { id: "busy", room: "r" }] };

  test("the one speaking in the room now, or the one open on the agent", () => {
    assert.equal(laneInRoom(bot, { id: "r" }), "busy");
    assert.equal(laneInRoom(bot, { id: "elsewhere" }), "open");
    assert.equal(laneInRoom({ id: "a", threadId: "first" }, { id: "r" }), "first");
  });

  test("a shared room reads only the agent's conversation there, never one of its private ones", () => {
    const sharing = { since: 1, history: "join", collaboratorsInvite: false, activityDetail: false, tools: "conversation" } as const;
    assert.equal(laneInRoom(bot, { id: "r", sharing, lanes: { a: "shared" } }), "shared");
    assert.equal(laneInRoom(bot, { id: "r", sharing, lanes: { b: "theirs" } }), null, "none yet is none, not the open one");
    assert.equal(laneInRoom(bot, { id: "r", sharing }), null);
  });

  test("an agent's rows of a room are what people said and what it did itself", () => {
    const rows = [row({ id: "1", role: "user" }), row({ id: "2", from: "a" }), row({ id: "3", from: "b" })];
    assert.deepEqual(rowsOfAgent(rows, "a").map((m) => m.id), ["1", "2"]);
  });
});

describe("the dot on a face", () => {
  const working = { id: "a", tasks: [{ room: "r" }] };
  const quiet = { id: "a", tasks: [{}] };
  const card = (over: object) => row({ from: "a", kind: "options", card: { title: "Approval needed", options: ["Allow", "Deny"], requestId: "q", ...over } as Message["card"] });

  test("blue while it takes a turn in this room, and only this one", () => {
    assert.equal(agentStatus([], working, "r", null), "working");
    assert.equal(agentStatus([], working, "other", null), null, "its work elsewhere is not this room's");
    assert.equal(agentStatus([], quiet, "r", null), null);
  });

  test("orange while a card of its waits, until it is answered, put away or past answering", () => {
    assert.equal(agentStatus([card({})], quiet, "r", null), "waiting");
    assert.equal(agentStatus([card({})], working, "r", null), "waiting", "over working");
    for (const over of [{ answered: "Allow" }, { dismissed: true }, { closed: "gone" }, { cutOff: true }, { withdrawn: true }]) {
      assert.equal(agentStatus([card(over)], quiet, "r", null), null, JSON.stringify(over));
    }
    assert.equal(agentStatus([{ ...card({}), from: "b" }], quiet, "r", null), null, "another agent's card is that agent's");
  });

  test("orange when it wants the browser back, or a page's dialog holds it", () => {
    assert.equal(agentStatus([], working, "r", { control: { by: "person", waiting: { botId: "a" } }, tabs: [] }), "waiting");
    assert.equal(agentStatus([], working, "r", { control: { by: "person", waiting: { botId: "b" } }, tabs: [] }), "working");
    assert.equal(agentStatus([], working, "r", { control: { by: "agent", botId: "a" }, tabs: [{ dialog: {} }] }), "waiting");
    assert.equal(agentStatus([], quiet, "r", { control: { by: "person", waiting: { botId: "a" } }, tabs: [] }), null, "asked for from another conversation");
  });
});

describe("the row by keyboard", () => {
  test("arrows go around, Home and End to the ends, and other keys nowhere", () => {
    assert.equal(stepInRow("ArrowRight", 0, 13), 1);
    assert.equal(stepInRow("ArrowRight", 12, 13), 0);
    assert.equal(stepInRow("ArrowLeft", 0, 13), 12);
    assert.equal(stepInRow("Home", 7, 13), 0);
    assert.equal(stepInRow("End", 7, 13), 12);
    assert.equal(stepInRow("Enter", 7, 13), null);
    assert.equal(stepInRow("ArrowRight", 0, 0), null);
  });
});

test("every route an agent's tools are read from refuses a member of the room", () => {
  const inRoom = (roomId: string) => (roomId === "r" ? ("collaborator" as const) : null);
  for (const [method, path] of [
    ["GET", "/api/bots/a/terminals"],
    ["POST", "/api/bots/a/terminals"],
    ["GET", "/api/bots/a/artifacts"],
    ["GET", "/api/bots/a/computer"],
    ["POST", "/api/bots/a/computer/provision"],
    ["GET", "/api/threads/lane/changes"],
    ["GET", "/api/threads/lane/changes/diff"],
    ["GET", "/api/threads/lane/changes/git"],
    ["GET", "/api/bots/a/tasks/lane/trace"],
    ["GET", "/api/jobs"],
    ["GET", "/api/browser"],
    ["POST", "/api/browser/do"],
  ]) {
    assert.equal(memberCan(method, path, inRoom, () => true).ok, false, `${method} ${path}`);
  }
});
