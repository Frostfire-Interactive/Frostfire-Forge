// Kinds of crafting station as the profession editor saves and deletes them.
import query from "../../controllers/sqldatabase";
import { mapsWithStation, recipes } from "../crafting";
import { forgetStationKinds, readStationKind, stationIdFrom, stationKind, stationKinds, type StationKind } from "../stationkinds";
import { listed, lower, refuse, usedWords, writeRow, type Outcome } from "./records";

export type StationKindView = StationKind & {
  /** The maps it stands on. */
  maps: string[];
};

export async function stationKindViews(): Promise<StationKindView[]> {
  return Promise.all((await stationKinds()).map(async (kind) => ({ ...kind, maps: await mapsWithStation(kind.id) })));
}

export async function saveStationKind(raw: any, by: string): Promise<Outcome> {
  const held = await stationKind(raw?.id);
  if (raw?.id && !held) return refuse("That station does not exist.");
  const read = readStationKind(raw);
  if (!read.ok) return read;
  const all = await stationKinds();
  if (all.some((other) => other.id !== held?.id && lower(other.label) === lower(read.kind.label))) return refuse(`Another station is called ${read.kind.label}.`);
  try {
    if (held) await writeRow("crafting_stations", held.id, read.kind, by);
    else await writeRow("crafting_stations", null, { id: stationIdFrom(read.kind.label, all.map((kind) => kind.id)), ...read.kind }, by);
  } finally {
    await forgetStationKinds();
  }
  return { ok: true, maps: held ? await mapsWithStation(held.id) : [] };
}

export async function deleteStationKind(id: unknown): Promise<Outcome> {
  const kind = await stationKind(id);
  if (!kind) return refuse("That station does not exist.");
  const used = usedWords(kind.label, listed("recipe", (await recipes()).filter((recipe) => recipe.station === kind.id).map((recipe) => recipe.name)), listed("map", await mapsWithStation(kind.id)));
  if (used) return refuse(used);
  try {
    await query("DELETE FROM crafting_stations WHERE id = ?", [kind.id]);
  } finally {
    await forgetStationKinds();
  }
  return { ok: true };
}
