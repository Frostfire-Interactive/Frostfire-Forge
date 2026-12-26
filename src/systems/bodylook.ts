// How a buff changes the character it is on: colored all over, seen through, and with a soft edge of a color around it.
// From a "visual" spell effect (the BODY_FIELDS of effectrules.ts), or from the look of a class or a subclass, which can have a name too.

export interface Body {
  /** "#rrggbb", or "" for no color. */
  color: string;
  /** Percent: how much of the character takes the color. */
  strength: number;
  /** Percent: 0 is solid. */
  transparency: number;
  /** "#rrggbb" of the edge around the character, or "" for none. */
  edge: string;
  /** Percent: how strong the edge is. */
  edge_strength: number;
  /** "#rrggbb" of the smoke that rises off the lower body, and of the streaks in it. Without `flames` there is none. */
  flames?: string;
  flames_light?: string;
  flames_light2?: string;
  /** Percent: how thick the smoke is. */
  flames_strength?: number;
  /** "#rrggbb" the eyes burn in, with wisps that rise off them. Without `eyes` they stay as they are. */
  eyes?: string;
  /** Percent: how strongly they burn. */
  eyes_strength?: number;
}
export interface LookStyle extends Body {
  /** What the buff is called. "" for the name of the class or the subclass. */
  name: string;
}

/** One is never wholly gone: that is what vanishing is for. */
export const TRANSPARENCY_MAX = 90;
export const isColor = (value: unknown): value is string => /^#[0-9a-f]{6}$/i.test(String(value ?? ""));

const within = (value: unknown, max: number): number => Math.min(max, Math.max(0, Math.round(Number(value) || 0)));

/** What changes on the character, or null when nothing does. */
export function bodyOf(from: Partial<Record<keyof Body, unknown>> | null | undefined): Body | null {
  const strength = isColor(from?.color) ? within(from.strength, 100) : 0, transparency = within(from?.transparency, TRANSPARENCY_MAX);
  const edge_strength = isColor(from?.edge) ? within(from.edge_strength, 100) : 0;
  const flames_strength = isColor(from?.flames) ? within(from.flames_strength, 100) : 0;
  const eyes_strength = isColor(from?.eyes) ? within(from.eyes_strength, 100) : 0;
  if (!strength && !transparency && !edge_strength && !flames_strength && !eyes_strength) return null;
  const light = (value: unknown): string => String(isColor(value) ? value : from!.flames).toLowerCase();
  return {
    color: strength ? String(from!.color).toLowerCase() : "", strength, transparency, edge: edge_strength ? String(from!.edge).toLowerCase() : "", edge_strength,
    ...(flames_strength ? { flames: light(from!.flames), flames_light: light(from!.flames_light), flames_light2: light(from!.flames_light2 || from!.flames_light), flames_strength } : {}),
    ...(eyes_strength ? { eyes: String(from!.eyes).toLowerCase(), eyes_strength } : {}),
  };
}

export const bodyOfEffect = (effect: any): Body | null => bodyOf({
  color: effect?.body_color, strength: effect?.body_strength, transparency: effect?.body_transparency, edge: effect?.body_edge, edge_strength: effect?.body_edge_strength,
  flames: effect?.body_flames, flames_light: effect?.body_flames_light, flames_light2: effect?.body_flames_light2, flames_strength: effect?.body_flames_strength,
  eyes: effect?.body_eyes, eyes_strength: effect?.body_eyes_strength,
});

/** The look_style column, or what an editor sent: text or an object, and nonsense in it left out. */
export function styleOf(raw: unknown): LookStyle {
  let held: any = raw;
  if (typeof raw === "string") try { held = JSON.parse(raw); } catch { held = null; }
  const color = (value: unknown): string => (isColor(value) ? value.toLowerCase() : "");
  return {
    name: String(held?.name ?? "").trim(), color: color(held?.color), strength: within(held?.strength, 100), transparency: within(held?.transparency, TRANSPARENCY_MAX),
    edge: color(held?.edge), edge_strength: within(held?.edge_strength, 100),
    flames: color(held?.flames), flames_light: color(held?.flames_light), flames_light2: color(held?.flames_light2), flames_strength: within(held?.flames_strength, 100),
    eyes: color(held?.eyes), eyes_strength: within(held?.eyes_strength, 100),
  };
}

/** As the column holds it: null when it says nothing. */
export const styleText = (style: LookStyle): string | null =>
  Object.values(style).some(Boolean) ? JSON.stringify(style) : null;
