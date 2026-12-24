import { expect, test } from "bun:test";
import { receiverSource } from "./receiver-source";

// The client takes an item out of its bag slot the moment it is put on, so a refusal has to bring it back.
const source = receiverSource().replaceAll("\r\n", "\n");
const made = (code: string, names: string[], given: any) =>
  new Function(...names, new Bun.Transpiler({ loader: "ts" }).transformSync(code).replace(/^export /gm, "") + "\nreturn made;")(...names.map((name) => given[name]));

function equip(over: any = {}, given: any = {}) {
  const sent: any[] = [], done: string[] = [];
  const helper = source.slice(source.indexOf("export async function refuseEquipmentChange("));
  const body = source.slice(source.indexOf('case "EQUIP_ITEM": {'), source.indexOf('case "UNEQUIP_ITEM": {'));
  const env = {
    sendPacket: (_wt: any, packet: any) => sent.push(packet),
    packetManager: { notify: (data: any) => data.message, equipment: () => "worn", inventory: () => "bags" },
    getInventorySlots: async () => 20, isTrading: () => false, subscriptionLocked: () => false, blockEquipmentChangeWhileInCombat: async () => false,
    equipment: { equipItem: async () => { done.push("equipped"); return false; } }, listener: { emit: () => done.push("told") }, Events: {}, ...given,
  };
  const run = made(`${helper.slice(0, helper.indexOf("\n}\n") + 3)}\nasync function made(wt: any, currentPlayer: any, data: any) { switch ("EQUIP_ITEM" as string) { ${body} } }`, Object.keys(env), env);
  const bracers = { id: 7, name: "Bracers", type: "equipment", equipment_slot: "wristguards", level_requirement: 4, equipped: false };
  return run({}, { username: "hero", stats: { level: 2 }, equipment: {}, inventory: [bracers], ...over }, { item: "Bracers", slotIndex: 3, id: 7 }).then(() => ({ sent, done }));
}

test("too low a level is said, and the item is shown in the bags again", async () => {
  expect(await equip()).toEqual({ sent: ["You must be level 4 to equip that.", "worn", "bags"], done: [] });
});

test("so are an open trade, a game option that is locked and an item that could not be put on", async () => {
  expect((await equip({}, { isTrading: () => true })).sent).toEqual(["You can't change equipment while trading.", "worn", "bags"]);
  expect((await equip({}, { subscriptionLocked: () => true })).sent).toEqual(["worn", "bags"]);
  expect(await equip({ stats: { level: 4 } })).toEqual({ sent: ["worn", "bags"], done: ["equipped"] });
});
