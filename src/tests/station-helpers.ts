import type { Database } from "bun:sqlite";

// The kinds of station the crafting tests use. A database starts with none (the developer makes their own), so a test
// that crafts at one makes them itself, after the tables.
export const TEST_STATIONS = [
  { id: "forge", label: "Forge" },
  { id: "anvil", label: "Anvil" },
  { id: "workbench", label: "Workbench" },
  { id: "alchemy_table", label: "Alchemy Table" },
  { id: "loom", label: "Loom" },
  { id: "cooking_fire", label: "Cooking Fire" },
];

export function addStations(db: Database): void {
  for (const { id, label } of TEST_STATIONS) db.run("INSERT OR IGNORE INTO crafting_stations (id, label) VALUES (?, ?)", [id, label]);
}
