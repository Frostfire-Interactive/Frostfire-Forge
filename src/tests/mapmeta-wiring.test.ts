import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { receiverSource } from "./receiver-source";

const read = (file: string) => readFileSync(join(import.meta.dir, "..", "socket", file), "utf8");
const receiver = receiverSource();
const server = read("server.ts");

describe("map metadata kept by the client, wired in", () => {
  test("every LOAD_MAP goes through loadMapPacket", () => {
    expect(receiver).not.toContain("packetManager.loadMap(");
    expect(receiver.match(/sendPacket\(wt, loadMapPacket\(wt, mapMetadata, null\)\)/g)?.length).toBe(2);
  });

  test("only a page that names its kept maps in AUTH is taken to keep any", () => {
    expect(receiver).toContain(`if (parsedMessage && typeof parsedMessage === "object" && "mapMeta" in parsedMessage) wt.data.mapMeta = heldMapMeta(parsedMessage.mapMeta);`);
  });
});

describe("backed-up stream queues, wired in", () => {
  test("the server's look every 10 s reports through backedUpQueues and keeps what it saw for the next look", () => {
    expect(server).toContain("const { backedUp, over } = backedUpQueues(queuesOverLine, now);");
    expect(server).toContain("queuesOverLine = over;");
    expect(server).not.toContain("if (bytes > 256 * 1024)");
  });
});
