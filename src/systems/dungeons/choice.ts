import parties from "../parties";
import { ensureColumn } from "../columns";
import { dungeonCharacters } from "./characterstate";
import { DUNGEON_MODES, MODE_LABELS, asMode, type DungeonMode } from "./modes";
import type { DungeonDef, DungeonSize } from "./types";

/** The difficulty and the raid size that players go into dungeons and raids with: their own, and in a party the party's, which its leader sets. */
export interface DungeonChoice {
    dungeon: DungeonMode; raid: DungeonMode;
    /** Null until it is chosen: the smallest there is. */
    size: number | null;
}

/** The dungeon_choice column: JSON text. What is missing or unreadable is normal. */
export function parseChoice(raw: string | null | undefined): DungeonChoice {
    let value: any = null;
    try { value = JSON.parse(raw || "null"); } catch { /* as if none was made */ }
    const size = Number(value?.size);
    return { dungeon: asMode(value?.dungeon) ?? "normal", raid: asMode(value?.raid) ?? "normal", size: Number.isInteger(size) && size > 0 ? size : null };
}

/** The hardest of `open` that is not above `wanted`: a dungeon without the difficulty chosen opens at the next one below. */
export const modeWithin = (open: readonly DungeonMode[], wanted: DungeonMode): DungeonMode =>
    DUNGEON_MODES.slice(0, DUNGEON_MODES.indexOf(wanted) + 1).findLast((mode) => mode === "normal" || open.includes(mode)) ?? "normal";
/** The largest of `sizes` that is not above `wanted`, else the smallest. */
export function sizeWithin<Size extends number>(sizes: readonly Size[], wanted: number | null): Size {
    const sorted = [...sizes].sort((a, b) => a - b);
    return sorted.findLast((size) => wanted !== null && size <= wanted) ?? sorted[0]!;
}

const modesOf = (def: Pick<DungeonDef, "modes">): DungeonMode[] => DUNGEON_MODES.filter((mode) => mode === "normal" || def.modes?.[mode].enabled);

/** What a dungeon or raid opens at for a choice. */
export const choiceFor = (def: Pick<DungeonDef, "type" | "sizes" | "modes">, choice: DungeonChoice): { mode: DungeonMode; size: DungeonSize } =>
    ({ mode: modeWithin(modesOf(def), choice[def.type]), size: sizeWithin(def.sizes, choice.size) });

export interface ModeOption { mode: DungeonMode; label: string }
/** What there is to choose from: the difficulties that a dungeon or a raid has, and the sizes of the raids. */
export interface ChoiceOptions { dungeon: ModeOption[]; raid: ModeOption[]; sizes: number[] }
export function optionsIn(defs: ReadonlyArray<Pick<DungeonDef, "type" | "sizes" | "modes" | "enabled">>): ChoiceOptions {
    const open = defs.filter((def) => def.enabled);
    const modes = (type: DungeonDef["type"]): ModeOption[] => {
        const there = new Set(open.filter((def) => def.type === type).flatMap(modesOf));
        return DUNGEON_MODES.filter((mode) => there.has(mode)).map((mode) => ({ mode, label: MODE_LABELS[mode] }));
    };
    return { dungeon: modes("dungeon"), raid: modes("raid"), sizes: [...new Set(open.filter((def) => def.type === "raid").flatMap((def) => def.sizes))].sort((a, b) => a - b) };
}

/** A choice with what a client asks to change; null when it asks for something that is not there, or for nothing new. */
export function changedChoice(choice: DungeonChoice, options: ChoiceOptions, asked: { dungeon?: unknown; raid?: unknown; size?: unknown }): DungeonChoice | null {
    const next = { ...choice };
    for (const type of ["dungeon", "raid"] as const) {
        if (asked[type] === undefined) continue;
        const option = options[type].find(({ mode }) => mode === asked[type]);
        if (!option) return null;
        next[type] = option.mode;
    }
    if (asked.size !== undefined) {
        if (!options.sizes.includes(asked.size as number)) return null;
        next.size = asked.size as number;
    }
    return next.dungeon === choice.dungeon && next.raid === choice.raid && next.size === choice.size ? null : next;
}

/** What everyone is told of a change, a sentence for each thing that is another now. */
export function choiceNotice(before: DungeonChoice, now: DungeonChoice): string {
    return [
        now.dungeon !== before.dungeon && `Dungeon difficulty set to ${MODE_LABELS[now.dungeon]}.`,
        now.raid !== before.raid && `Raid difficulty set to ${MODE_LABELS[now.raid]}.`,
        now.size !== before.size && `Raid size set to ${now.size} players.`,
    ].filter(Boolean).join(" ");
}

/** The columns of a database made before there was a choice. */
export async function ensureDungeonChoice(): Promise<void> {
    for (const table of ["dungeon_characters", "parties"]) await ensureColumn(table, "dungeon_choice", "VARCHAR(80)");
}

/** The choice that counts for a player. A new party begins with its leader's, and keeps it when another leads. */
export async function choiceOf(username: string): Promise<DungeonChoice> {
    const partyId = await parties.getPartyId(username);
    if (partyId === null) return parseChoice(await dungeonCharacters.choice(username));
    const kept = await parties.getDungeonChoice(partyId);
    if (kept) return parseChoice(kept);
    const own = parseChoice(await dungeonCharacters.choice((await parties.getPartyLeader(partyId)) ?? username));
    await parties.setDungeonChoice(partyId, JSON.stringify(own));
    return own;
}

/** Keeps a player's choice, and their party's with it: `username` leads it, or has none. */
export async function keepChoice(username: string, choice: DungeonChoice): Promise<void> {
    const text = JSON.stringify(choice), partyId = await parties.getPartyId(username);
    await dungeonCharacters.setChoice(username, text);
    if (partyId !== null) await parties.setDungeonChoice(partyId, text);
}
