import { expect, test } from "bun:test";
import { receiverSource } from "./receiver-source";

test("a player is told of a skill going up under a key of that skill, so the client shows only the newest", () => {
  const source = receiverSource().replaceAll("\r\n", "\n");
  const start = source.indexOf("function tellSkill("), end = source.indexOf("\n}\n", start) + 3;
  const code = new Bun.Transpiler({ loader: "ts" }).transformSync(`function make({ sendPacket, packetManager }: any) {\n${source.slice(start, end)}\nreturn tellSkill; }`);
  const sent: any[] = [];
  const tellSkill = new Function(`${code}\nreturn make;`)()({ sendPacket: (_wt: any, packet: any) => sent.push(packet), packetManager: { notify: (data: any) => data } });
  tellSkill({ wt: {} }, { profession: "Cooking", skill: 4 });
  tellSkill({ wt: {} }, { profession: "Cooking", skill: 5 });
  tellSkill({}, { profession: "Cooking", skill: 6 }); // no longer connected: told nothing
  expect(sent).toEqual([4, 5].map((skill) => ({ message: `Your skill in Cooking is now ${skill}.`, about: "skill:Cooking" })));
});
