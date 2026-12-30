// GitHub 525: the Agents page's places and what a card dropped on one of
// them means (src/lib/agentPlaces.ts). The rules are read twice: on their
// own, and against the real server, so the page never offers a drop the
// server would refuse, nor refuses one it would take.
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { agentsIn, parsePlace, placeNow, planDrop, teamOfPlace, teamPlace, treeLines, type AgentPlace } from "../src/lib/agentPlaces.ts";
import { filterAgents } from "../src/lib/agentFilter.ts";
import { reportingRows, type OrgAgent, type OrgView } from "../src/lib/registry.ts";
import { MAX_MEMBERS } from "../src/lib/roomEdit.ts";
import { startHarness } from "./helpers/server.ts";

const agent = (id: string, lead: string | null = null, reports: string[] = []): OrgAgent => ({
  id,
  name: id[0].toUpperCase() + id.slice(1),
  title: "",
  lead,
  reports,
  contactFor: "",
  rooms: [],
});

// Core has three and Marlow leads it, Pair has two, Full has as many as a
// team can. Ada is in Core and Full, Solo in none.
const crowd = Array.from({ length: MAX_MEMBERS - 1 }, (_, i) => `extra${i}`);
const VIEW: OrgView = {
  leadFirst: false,
  agents: [agent("marlow", null, ["ada", "atlas"]), agent("ada", "marlow", ["pip"]), agent("atlas", "marlow"), agent("pip", "ada"), agent("juno"), agent("quill"), agent("solo"), ...crowd.map((id) => agent(id))],
  tops: ["marlow"],
  unplaced: ["juno", "quill", "solo", ...crowd],
  teams: [
    { id: "core", name: "Core", lead: "marlow", members: ["ada", "atlas", "marlow"] },
    { id: "pair", name: "Pair", lead: "juno", members: ["juno", "quill"] },
    { id: "full", name: "Full", lead: "ada", members: ["ada", ...crowd] },
    { id: "spare", name: "Spare", lead: null, members: ["marlow", "pip", "quill"] },
  ],
};
const drop = (id: string, onto: AgentPlace, over: Partial<Parameters<typeof planDrop>[3]> = {}) =>
  planDrop(VIEW, id, onto, { here: "all", favorite: false, mayJoin: true, max: MAX_MEMBERS, ...over });
const ids = (agents: OrgAgent[]) => agents.map((a) => a.id);

describe("the places", () => {
  test("what was kept is read back, and anything else is everyone", () => {
    for (const place of ["all", "favorites", "none", "archived", "team:core"]) assert.equal(parsePlace(place), place);
    for (const odd of [null, undefined, "", "team:", "team:../x", "starred", 4]) assert.equal(parsePlace(odd), "all");
    assert.equal(teamOfPlace(teamPlace("core")), "core");
    assert.equal(teamOfPlace("favorites"), null);
  });

  test("a team that is gone is no place to be", () => {
    assert.equal(placeNow("team:core", VIEW), "team:core");
    assert.equal(placeNow("team:gone", VIEW), "all");
    assert.equal(placeNow("archived", VIEW), "archived");
  });

  test("a team lists its lead first, favorites keep the sidebar's order, and no team is nobody's", () => {
    assert.deepEqual(ids(agentsIn(VIEW, "team:core", [])), ["marlow", "ada", "atlas"]);
    assert.deepEqual(ids(agentsIn(VIEW, "team:gone", [])), []);
    assert.deepEqual(ids(agentsIn(VIEW, "favorites", ["quill", "archived", "ada"])), ["quill", "ada"]);
    assert.deepEqual(ids(agentsIn(VIEW, "none", [])), ["solo"]);
    assert.equal(agentsIn(VIEW, "all", []).length, VIEW.agents.length);
  });
});

describe("what a drop means", () => {
  test("on Favorites it is a star, once", () => {
    assert.deepEqual(drop("solo", "favorites"), { does: "star" });
    assert.deepEqual(drop("solo", "favorites", { favorite: true }), { does: "nothing", why: "favorite" });
  });

  const move = (id: string, onto: AgentPlace, here: AgentPlace = "all") => {
    const plan = drop(id, onto, { here });
    return plan?.does === "move" ? [plan.from?.id ?? null, plan.to?.id ?? null] : plan;
  };

  test("on a team it leaves the one on screen, or its only one, and joins", () => {
    assert.deepEqual(move("atlas", "team:spare"), ["core", "spare"]);
    assert.deepEqual(move("solo", "team:core"), [null, "core"]);
    // in two teams and dragged from everyone: nothing said which it leaves
    assert.deepEqual(move("ada", "team:spare"), [null, "spare"]);
    assert.deepEqual(move("ada", "team:spare", "team:full"), ["full", "spare"]);
    // a place it is not in says nothing about it
    assert.deepEqual(move("ada", "team:spare", "team:pair"), [null, "spare"]);
  });

  test("a team of two keeps its agent, which joins the other as well", () => {
    assert.deepEqual(move("juno", "team:core"), [null, "core"]);
    assert.deepEqual(move("quill", "team:core", "team:pair"), [null, "core"]);
  });

  test("a team it is in, and a full one, say why not", () => {
    const why = (id: string, onto: AgentPlace, over = {}) => {
      const plan = drop(id, onto, over);
      return plan?.does === "nothing" ? [plan.why, "team" in plan ? plan.team.id : null] : plan;
    };
    assert.deepEqual(why("ada", "team:core"), ["member", "core"]);
    assert.deepEqual(why("solo", "team:full"), ["full", "full"]);
    assert.deepEqual(why("solo", "team:core", { mayJoin: false }), ["solo", null]);
    assert.deepEqual(why("solo", "none"), ["teamless", null]);
    assert.deepEqual(why("juno", "none"), ["small", "pair"]);
  });

  test("on No team it leaves one, never a team of two while there is another", () => {
    assert.deepEqual(move("atlas", "none"), ["core", null]);
    assert.deepEqual(move("quill", "none"), ["spare", null]);
    assert.deepEqual(move("ada", "none", "team:full"), ["full", null]);
  });

  test("everyone, the archived and a team that is gone take nothing", () => {
    for (const place of ["all", "archived", "team:gone"] as const) assert.equal(drop("solo", place), null);
  });
});

test("the lines between the cards join each to its lead and stop at the last", () => {
  const rows = reportingRows(VIEW);
  assert.deepEqual(rows.map((r) => [r.agent.id, r.depth]), [["marlow", 0], ["ada", 1], ["pip", 2], ["atlas", 1]]);
  assert.deepEqual(treeLines(rows, 5), [
    { level: 0, carries: [], below: true },
    { level: 1, carries: [true], below: true },
    { level: 2, carries: [true, false], below: false },
    { level: 1, carries: [false], below: false },
  ]);
  // deeper than the page stands in: drawn beside its lead, joined to nothing
  assert.deepEqual(treeLines(rows, 1)[2], { level: 1, carries: [true], below: false });
  assert.deepEqual(treeLines([], 5), []);
});

test("every drop the page makes the server takes, and every one it refuses the server refuses", async (t) => {
  const h = await startHarness();
  t.after(() => h.stop());
  const make = async (name: string) => (await h.json("/api/bots", { method: "POST", body: JSON.stringify({ name }) })).bot.id as string;
  const post = async (path: string, body: unknown) => {
    const res = await h.fetch(path, { method: "POST", body: JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const org = (): Promise<OrgView> => h.json("/api/registry");
  const names = ["Marlow", "Ada", "Atlas", "Juno", "Quill", "Solo", "Pip", "Nova", "Remy"];
  const id: Record<string, string> = {};
  for (const name of names) id[name] = await make(name);
  const team = async (name: string, members: string[]) => (await post("/api/registry/teams", { name, memberIds: members.map((m) => id[m]) })).body.blok.id as string;
  await team("Core", ["Marlow", "Ada", "Atlas"]);
  await team("Pair", ["Juno", "Quill"]);
  await team("Full", names.slice(1));

  // each agent on each place, from everyone's list and from each team: the
  // move is made and then put back, so every case starts the same
  const places: AgentPlace[] = ["none", ...(await org()).teams.map((one) => teamPlace(one.id))];
  let moved = 0;
  let refused = 0;
  for (const agentId of Object.values(id)) {
    for (const onto of places) {
      for (const here of ["all", ...places] as AgentPlace[]) {
        const view = await org();
        const plan = planDrop(view, agentId, onto, { here, favorite: false, mayJoin: true, max: MAX_MEMBERS });
        const path = `/api/registry/agents/${agentId}/team`;
        const said = `${view.agents.find((a) => a.id === agentId)?.name} on ${onto} from ${here}`;
        if (plan?.does === "move") {
          const [from, to] = [plan.from?.id ?? null, plan.to?.id ?? null];
          const done = await post(path, { from, to });
          assert.equal(done.status, 200, `${said}: ${JSON.stringify(done.body)}`);
          assert.equal((await post(path, { from: to, to: from })).status, 200, `${said}, put back`);
          moved++;
        } else if (plan?.does === "nothing" && "team" in plan) {
          const body = plan.why === "small" ? { from: plan.team.id, to: null } : { from: null, to: plan.team.id };
          assert.equal((await post(path, body)).status, 400, said);
          refused++;
        }
      }
    }
  }
  assert.ok(moved > 10 && refused > 10, `${moved} moved, ${refused} refused`);

  // the star is the pin the sidebar's Favorites reads
  await h.json(`/api/bots/${id.Solo}`, { method: "PATCH", body: JSON.stringify({ section: null, pinned: true }) });
  const bots = (await h.json("/api/bots")).bots;
  assert.deepEqual(filterAgents<any>(bots, "favorites", null).shown.map((b) => b.id), [id.Solo]);
});
