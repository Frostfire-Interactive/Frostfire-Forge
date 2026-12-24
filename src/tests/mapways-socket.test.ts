import { beforeEach, describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

const INNER = process.env.MAP_WAYS_INNER === "1";

if (!INNER) {
  test("the way in and party places cases pass in a process of their own (the module stand-ins cannot be undone)", () => {
    const run = Bun.spawnSync([process.execPath, "test", import.meta.path], { env: { ...process.env, MAP_WAYS_INNER: "1" }, stdout: "pipe", stderr: "pipe" });
    const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;
    if (run.exitCode !== 0) console.error(output);
    expect(run.exitCode).toBe(0);
    expect(Number(/(\d+) pass/.exec(output)?.[1] ?? 0)).toBe(5);
  }, 120_000);
} else {
  mock.module("../controllers/sqldatabase", () => ({ ...databaseModule({ default: async () => [] }), drainQueries: async () => {}, setQueryTimeout: () => {} }));
  const portal = { name: "p", kind: "dungeon", dungeonId: 2, mirror: true, target: null, layer: null, position: { x: 100, y: 200 }, size: { width: 32, height: 32 } };
  const zones = [{ name: "The Undervale" }];
  const under = { properties: { name: "under.json", warps: [{ map: "over", x: 1, y: 2, position: { x: 5, y: 6 }, size: { width: 16, height: 16 }, layer: "secret" }], dungeonPortals: [portal] }, map: { data: { width: 1000, height: 900, tilewidth: 16, tileheight: 16, zones } } };
  mock.module("../modules/worldmaps", () => ({ getWorldMap: (map: string) => (map.replace(".json", "") === "under" ? under : undefined), walkPartAt: () => 3 }));
  mock.module("../systems/dungeons/definitions", () => ({ dungeonDefs: { all: async () => [{ id: 2, map: "vault" }], get: async () => null } }));
  mock.module("../systems/npcStreaming", () => ({ readNpcList: async () => [] }));
  mock.module("../systems/worldmapeditor", () => ({ worldMapOf: async (map: string) => ({ map, places: [], zones: true, picture: null }) }));
  mock.module("../socket/receiver", () => ({
    isInteriorMap: (map: string) => map === "inn",
    mapPropertiesCache: [{ name: "under.json", warps: under.properties.warps, dungeonPortals: [portal] }],
    maps: [],
    sendPacket: (wt: any, packets: any[]) => { for (const packet of packets) wt.sent.push(JSON.parse(new TextDecoder().decode(packet))); },
    shownName: (name: string) => name.charAt(0).toUpperCase() + name.slice(1),
  }));
  let every = 2;
  const store = { ...(await import("../systems/gamesettings/store")) };
  mock.module("../systems/gamesettings/store", () => ({ ...store, setting: (key: any) => (key === "partyMapSeconds" ? every : store.setting(key)) }));
  const { default: playerCache } = await import("../services/playermanager");
  const { parentOf, sendPartyPlaces } = await import("../socket/mapways");

  const player = (username: string, map: string, party: string[], x = 10, y = 20) => {
    const made: any = { id: `id-${username}`, username, party, wt: { sent: [] as any[] }, location: { map, position: { x, y, direction: "down" } } };
    playerCache.add(made.id, made);
    return made;
  };
  const placesFor = async (p: any) => { await sendPartyPlaces(p); return p.wt.sent.at(-1); };
  beforeEach(() => { every = 2; for (const name of ["ada", "bo", "cy"]) playerCache.remove(`id-${name}`); });

  describe("the world a dungeon is in", () => {
    test("a copy of the dungeon is in the world its portal is in; a world and a building are in none", async () => {
      expect(await parentOf("vault~a1.json")).toEqual({ map: "under", x: 116, y: 216 });
      expect([await parentOf("under"), await parentOf("inn"), await parentOf("elsewhere")]).toEqual([null, null, null]);
    });
  });

  describe("where the party is", () => {
    test("each other member, in a dungeon also at its entrance; one who is offline is left out", async () => {
      const party = ["ada", "bo", "gone"], ada = player("ada", "under.json", party);
      player("bo", "vault~a1", party, 33, 44);
      expect(await placesFor(ada)).toEqual({ type: "PARTY_PLACES", data: { every: 2000, members: [{ name: "Bo", spots: [{ map: "vault", x: 33, y: 44 }, { map: "under", x: 116, y: 216 }] }] } });
    });

    test("a player who does not have the asker in their own party is not given away", async () => {
      const ada = player("ada", "under", ["ada", "cy"]);
      player("cy", "under", []);
      expect((await placesFor(ada)).data.members).toEqual([]);
    });

    test("with no party the answer is empty", async () => {
      expect((await placesFor(player("ada", "under", []))).data).toEqual({ members: [], every: 2000 });
    });

    test("turned off by the setting, nobody is looked up and the client is told not to ask again", async () => {
      every = 0;
      const ada = player("ada", "under", ["ada", "bo"]);
      player("bo", "under", ["ada", "bo"]);
      expect((await placesFor(ada)).data).toEqual({ members: [], every: 0 });
    });
  });
}
