// The custom properties of a map file, as Tiled keeps them, and the name one of them gives the place.

/** The value of one property, or undefined where the map has none of that name. */
export function propertyOf(properties: unknown, name: string): unknown {
  return Array.isArray(properties) ? properties.find((one: any) => one?.name === name)?.value : undefined;
}

/** A place's name as its "title" property holds it, or null for none. */
export function titleIn(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}
