import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

// The permanent look of a class and a subclass (systems/classlooks.ts), and particles that turn with who wears them.

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { default: assetCache } = await import("../services/assetCache");
const { default: classes } = await import("../systems/classes");
const { default: subclasses } = await import("../systems/subclasses");
const { default: spellEffects, getEffectsPayload } = await import("../systems/spelleffects");
const { hasLook, loadLooks, particlesOfLooks, renameInLooks } = await import("../systems/classlooks");
const { bodyOf, bodyOfEffect, styleOf, styleText } = await import("../systems/bodylook");
const { directionsOf } = await import("../systems/particles");

const real = { list: classes.list, save: classes.save, subs: subclasses.list, saveSub: subclasses.save };
afterAll(() => { Object.assign(classes, { list: real.list, save: real.save }); Object.assign(subclasses, { list: real.subs, save: real.saveSub }); });

let saved: any[];
const priest = { id: 2, name: "Priest", description: "Heals.", look: "Halo, Halo Spark", look_style: { name: "", color: "", strength: 0, transparency: 0, edge: "", edge_strength: 0 } };
const shadow = { id: 7, class_id: 1, name: "Shadow", description: "Curses.", passive_name: "Hunger", passive_text: "Curses feed you.", look: "gone,mist", look_style: { name: "Shadow Form", color: "#301060", strength: 60, transparency: 20, edge: "#7a3fe0", edge_strength: 50 } };
beforeEach(async () => {
  saved = [];
  classes.list = async () => [{ id: 1, name: "Mage", look: "" }, priest] as any;
  subclasses.list = async () => [shadow] as any;
  classes.save = subclasses.save = async (row: any) => { saved.push(row); return row; };
  await assetCache.set("particles", [{ name: "Halo" }, { name: "Halo Spark" }, { name: "Mist" }] as any);
  await loadLooks();
});

test("a look is an effect without a time, made of the particles that exist, a color and a transparency, and says nothing of the passive", () => {
  expect(getEffectsPayload({ id: "1", characterClass: 2 })).toEqual([
    { id: "look:class:2", spell: "Priest", kind: "look", permanent: true, duration: 0, remaining: 0, icon: null, particles: [{ name: "Halo" }, { name: "Halo Spark" }], description: ["Changes only how you look."] },
  ] as any);
  const mage = { id: "2", characterClass: 1, subclassId: 7 };
  expect(getEffectsPayload(mage)).toMatchObject([{ id: "look:subclass:7", spell: "Shadow Form", particles: [{ name: "Mist" }], body: { color: "#301060", strength: 60, transparency: 20, edge: "#7a3fe0", edge_strength: 50 }, description: ["Changes only how you look."] }]);
  expect([{ characterClass: 1 }, { characterClass: null }, {}, mage].map(hasLook)).toEqual([false, false, false, true]);
});

test("a color alone is a look, and nothing at all is none", async () => {
  subclasses.list = async () => [{ ...shadow, look: "" }, { ...shadow, id: 8, look: "", look_style: { name: "Named", color: "#301060", strength: 0, transparency: 0, edge: "", edge_strength: 0 } }] as any;
  await loadLooks();
  expect([7, 8].map((subclassId) => hasLook({ subclassId }))).toEqual([true, false]);
});

test("a body is read from text, and nonsense changes nothing", () => {
  expect(styleOf('{"name":" Ghost ","color":"#AABBCC","strength":140,"transparency":99,"edge":"#00FF00","edge_strength":5}')).toEqual({ name: "Ghost", color: "#aabbcc", strength: 100, transparency: 90, edge: "#00ff00", edge_strength: 5, flames: "", flames_light: "", flames_light2: "", flames_strength: 0, eyes: "", eyes_strength: 0 });
  expect(bodyOf({ flames: "#090328", flames_light: "#2C1AD6", flames_strength: 90 })).toMatchObject({ flames: "#090328", flames_light: "#2c1ad6", flames_light2: "#2c1ad6", flames_strength: 90 });
  expect(bodyOf(styleOf({ eyes: "#54F028", eyes_strength: 100 }))).toMatchObject({ color: "", eyes: "#54f028", eyes_strength: 100 });
  expect(bodyOfEffect({ type: "visual", body_eyes: "#54f028", body_eyes_strength: 40 })).toMatchObject({ eyes: "#54f028", eyes_strength: 40 });
  for (const none of [null, { eyes: "#54f028", eyes_strength: 0 }, undefined, "", "{", 5, { color: "red", strength: 50 }]) expect(bodyOf(styleOf(none))).toBeNull();
  expect(styleText(styleOf(null))).toBeNull();
  expect(bodyOfEffect({ type: "visual", body_color: "#000000", body_strength: 80 })).toEqual({ color: "#000000", strength: 80, transparency: 0, edge: "", edge_strength: 0 });
  expect(bodyOfEffect({ type: "visual", body_edge: "#8040ff", body_edge_strength: 30 })).toEqual({ color: "", strength: 0, transparency: 0, edge: "#8040ff", edge_strength: 30 });
  expect(bodyOfEffect({ type: "visual", duration: 1 })).toBeNull();
});

test("clients are sent the particles of every look, each once", () => {
  expect(particlesOfLooks()).toEqual([{ name: "Halo" }, { name: "Halo Spark" }, { name: "Mist" }] as any);
});

test("nothing a player sends takes a look off", () => {
  const p = { id: "1", characterClass: 2 };
  expect(spellEffects.cancelEffect(p, "look:class:2")).toBe(false);
  expect(hasLook(p)).toBe(true);
});

test("a particle with another name keeps its place in the looks", async () => {
  expect(await renameInLooks("Halo", "Ring")).toBe(1);
  expect(saved).toMatchObject([{ id: 2, look: "Ring,Halo Spark" }]);
});

test("where a particle sits each way: from the table, from the editor, and never from nonsense", () => {
  const ways = { up: null, left: { x: -4, y: -30 } };
  expect(directionsOf(ways)).toEqual(ways);
  expect(directionsOf(JSON.stringify(ways))).toEqual(ways);
  expect(directionsOf({ down: { x: "3.6", y: 99999 } })).toEqual({ down: { x: 4, y: 1000 } });
  for (const none of [null, undefined, "", "{", 5, {}, { sideways: { x: 1, y: 1 } }]) expect(directionsOf(none)).toBeNull();
});
