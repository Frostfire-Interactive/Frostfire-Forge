import { describe, expect, test } from "bun:test";
import { heldMapMeta, loadMapPacket, staticOf } from "../socket/mapmeta";

const decode = (packets: Uint8Array[]) => JSON.parse(new TextDecoder().decode(packets[0]));
const metadata = (spawnX = 10, spawnY = 20) => ({ name: "overworld", spawnX, spawnY, direction: "up", warps: { a: 1 }, tilesets: [{ name: "t" }] });

describe("map metadata kept by the client", () => {
  test("a client that keeps nothing is sent the whole map, with its hash, and is then taken to keep it", () => {
    const wt = { data: { mapMeta: new Map<string, string>() } };
    const sent = decode(loadMapPacket(wt, metadata(), null));
    expect(sent.type).toBe("LOAD_MAP");
    expect(sent.data).toMatchObject({ name: "overworld", spawnX: 10, spawnY: 20, direction: "up", warps: { a: 1 }, tilesets: [{ name: "t" }] });
    expect(sent.data.cached).toBeUndefined();
    expect(wt.data.mapMeta.get("overworld")).toBe(sent.data.metaHash);
  });

  test("a client that keeps the map at its hash is sent the spawn only", () => {
    const part = staticOf(metadata());
    const wt = { data: { mapMeta: new Map([["overworld", part.hash]]) } };
    const sent = decode(loadMapPacket(wt, metadata(30, 40), part));
    expect(sent.data).toEqual({ name: "overworld", spawnX: 30, spawnY: 40, direction: "up", metaHash: part.hash, cached: true });
  });

  test("a changed map has another hash: a client keeping the old one is sent it whole", () => {
    const old = staticOf(metadata());
    const changed = { ...metadata(), warps: { a: 2 } };
    const wt = { data: { mapMeta: new Map([["overworld", old.hash]]) } };
    const sent = decode(loadMapPacket(wt, changed, null));
    expect(sent.data.warps).toEqual({ a: 2 });
    expect(sent.data.metaHash).not.toBe(old.hash);
  });

  test("the spawn is not part of the hash", () => {
    expect(staticOf(metadata(1, 2)).hash).toBe(staticOf(metadata(500, 900)).hash);
  });

  test("the held list from AUTH is checked and bounded", () => {
    expect(heldMapMeta(null).size).toBe(0);
    expect(heldMapMeta(["a"]).size).toBe(0);
    expect([...heldMapMeta({ a: "h1", b: 5, c: "x".repeat(40) })]).toEqual([["a", "h1"]]);
    const many = Object.fromEntries(Array.from({ length: 50 }, (_, i) => [`m${i}`, "h"]));
    expect(heldMapMeta(many).size).toBe(32);
  });
});
