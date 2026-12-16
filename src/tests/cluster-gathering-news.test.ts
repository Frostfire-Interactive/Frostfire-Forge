import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

const source = readFileSync(new URL("../systems/gathering/index.ts", import.meta.url), "utf8");
const transpiler = new Bun.Transpiler({ loader: "ts" });

function cut(start: string, until: RegExp): string {
  const at = source.indexOf(start);
  if (at < 0) throw new Error(`Not found in the source: ${start}`);
  const rest = source.slice(at);
  const end = rest.search(until);
  if (end < 0) throw new Error(`No end found for: ${start}`);
  return rest.slice(0, end);
}
const fn = (header: string) => cut(header, /\n}\r?\n/) + "\n}";
const withNames = (names: string[], code: string): ((given: Record<string, any>) => any) =>
  new Function(`"use strict";\n${transpiler.transformSync(`function make({ ${names.join(", ")} }: any) { ${code} }`)}\nreturn make;`)();

test("a change in the editor here is carried out here and told to the region, and a reload that fails is logged", async () => {
  const make = withNames(["reloadAreas", "tellPeers", "log"], `${fn("async function areasChangedHere(")}\n${fn("export async function areasChanged(").replace("export ", "")}\nreturn areasChanged;`);
  for (const fails of [false, true]) {
    const told: any[] = [], errors: string[] = [];
    let reloads = 0;
    await make({
      reloadAreas: async () => { reloads++; if (fails) throw new Error("no database"); },
      tellPeers: (...news: any[]) => { told.push(news); },
      log: { error: (message: string) => errors.push(message) },
    })("boss");
    expect(reloads).toBe(1);
    expect(told).toEqual([["gathering-areas", { by: "boss" }]]);
    expect(errors).toHaveLength(fails ? 1 : 0);
  }
});

test("news from another node: the areas, rule sets and activities are read again, then given to the spawner", async () => {
  const install = withNames(["onPeerNews", "areasChangedHere", "forgetActivities", "forgetAreas"], cut(`onPeerNews("gathering-areas",`, /\n}\);\r?\n/) + "\n});");
  let news: () => unknown = () => {};
  const done: string[] = [];
  install({
    onPeerNews: (name: string, run: any) => { if (name === "gathering-areas") news = run; },
    forgetActivities: async () => { done.push("forget"); },
    forgetAreas: async () => { done.push("forget"); },
    areasChangedHere: async () => { done.push("reload"); },
  });
  await news();
  expect(done).toEqual(["forget", "forget", "reload"]);
});
