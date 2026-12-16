// The kinds of crafting station there are (a forge, a rune altar, ...): made in the profession editor, each with a name,
// the sprite it is drawn with and its size. Where they stand is in crafting.ts.
import query from "../controllers/sqldatabase";
import { tableCache } from "../services/datacache";

export interface StationKind {
  /** Made from the first name it had and never changed, so recipes and maps keep naming it. */
  id: string;
  label: string;
  /** A sprite of the asset server, or null for the look its id has an icon for. */
  sprite: string | null;
  /** The height (px) it is drawn at; its width follows the picture. */
  size: number;
}

/** A kind of station named by its id: any string, as they are made in the editor. */
export type StationType = string;

export const STATION_LIMITS = { label: 64, id: 32, sprite: 255, sizeMin: 16, sizeMax: 256 };

const kindRows = tableCache<StationKind>("crafting_stations", async () => {
  const found = ((await query("SELECT id, label, sprite, size FROM crafting_stations")) as any[]) || [];
  return found.map((row) => ({
    id: String(row.id),
    label: String(row.label),
    sprite: row.sprite ? String(row.sprite) : null,
    size: Math.min(STATION_LIMITS.sizeMax, Math.max(STATION_LIMITS.sizeMin, Math.round(Number(row.size)) || 0)),
  }));
});

/** Every kind of station, by name. */
export async function stationKinds(): Promise<StationKind[]> {
  return (await kindRows.all()).sort((a, b) => a.label.localeCompare(b.label));
}

export async function stationKind(id: unknown): Promise<StationKind | null> {
  return typeof id === "string" && id ? kindRows.find((kind) => kind.id === id) : null;
}

/** What a station is called: its id when there is no such kind any more. */
export async function stationLabel(id: string): Promise<string> {
  return (await stationKind(id))?.label ?? id;
}

/**
 * What a kind of station is drawn with: its sprite, else the icon named after its id, of the asset server's `icons`. Null
 * when there is neither, and the client draws its letter: the asset server answers any name, with its missing icon.
 */
export function stationPicture(kind: Pick<StationKind, "id" | "sprite">, icons: Array<{ name: string }>): { from: "sprite" | "icon"; name: string } | null {
  if (kind.sprite) return { from: "sprite", name: kind.sprite };
  const icon = icons.find(({ name }) => name.toLowerCase() === kind.id);
  return icon ? { from: "icon", name: icon.name } : null;
}

/** Reads the kinds again: after the editor saved or deleted one. */
export async function forgetStationKinds(): Promise<void> {
  await kindRows.drop();
}

/** The id of a new station called `label`, apart from those `taken`: lower case letters, digits and underscores. */
export function stationIdFrom(label: string, taken: string[]): string {
  const base = label.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, STATION_LIMITS.id) || "station";
  let id = base;
  for (let n = 2; taken.includes(id); n++) {
    const suffix = `_${n}`;
    id = base.slice(0, STATION_LIMITS.id - suffix.length) + suffix;
  }
  return id;
}

/** A kind of station as the editor sends it, checked: what to save, or why not. */
export function readStationKind(raw: any): { ok: true; kind: Omit<StationKind, "id"> } | { ok: false; message: string } {
  const refuse = (message: string) => ({ ok: false as const, message });
  const label = String(raw?.label ?? "").trim();
  if (!label) return refuse("A station needs a name.");
  if (label.length > STATION_LIMITS.label) return refuse(`A station's name is ${STATION_LIMITS.label} characters at most.`);
  const size = Number(raw?.size);
  if (!Number.isInteger(size) || size < STATION_LIMITS.sizeMin || size > STATION_LIMITS.sizeMax) return refuse(`A station is ${STATION_LIMITS.sizeMin} to ${STATION_LIMITS.sizeMax} px.`);
  const sprite = typeof raw?.sprite === "string" ? raw.sprite.trim() : "";
  if (sprite.length > STATION_LIMITS.sprite) return refuse("That sprite's name is too long.");
  return { ok: true, kind: { label, sprite: sprite || null, size } };
}
