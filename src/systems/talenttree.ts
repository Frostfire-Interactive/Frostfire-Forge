import { effectErrors, shapeEffect, TALENT_TYPES, type RuleError } from "./effectrules";
import type { ClassSpell, PassiveRule } from "./subclasses";

// A subclass's talent tree: talents on a grid, joined by lines that lead down. What a tree and a build of it are, which
// builds it allows, and what is wrong with a tree sent by the class editor. Nothing here reads or writes the database.

/** What a talent is: what it does for each rank, and the spells it teaches. */
export interface TalentOption { name: string; text: string; icon: string | null; rules: PassiveRule[]; spells: ClassSpell[] }

export interface TalentNode {
  id: string;
  row: number;
  column: number;
  ranks: number;
  /** The nodes above it that open it: one of them at its last rank is enough. None: it is open from the start. */
  needs: string[];
  /** One talent, or two of which the player has one. */
  options: TalentOption[];
}

/** A row that opens, with all under it, once so many points are spent above it. */
export interface TalentGate { row: number; points: number }

export interface TalentTree { gates: TalentGate[]; nodes: TalentNode[] }

/** A build: the rank and the option taken of each node. */
export type TalentPicks = Record<string, [rank: number, option: number]>;

export const TALENT_ROWS = 12, TALENT_COLUMNS = 9, TALENT_RANKS = 10, TALENT_OPTIONS = 2, TALENT_GATES = 4, TALENT_RULES = 10, TALENT_SPELLS = 10, GATE_POINTS = 1000;
export const TALENT_NAME = 45, TALENT_TEXT = 500;

export const emptyTree = (): TalentTree => ({ gates: [], nodes: [] });

const parsed = (raw: unknown): any => {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return null; }
};
const whole = (value: unknown, least: number, most: number): number => Math.min(most, Math.max(least, Math.floor(Number(value)) || least));
const list = (value: unknown): any[] => (Array.isArray(value) ? value : []);
const text = (value: unknown): string => String(value ?? "").trim();

function toOption(raw: any): TalentOption {
  return {
    name: text(raw?.name), text: text(raw?.text), icon: text(raw?.icon) || null,
    rules: list(raw?.rules).filter((r) => r && typeof r === "object" && typeof r.type === "string" && r.type),
    spells: list(raw?.spells).filter((e) => typeof e?.spell === "string" && e.spell).map((e) => ({ spell: e.spell, level: whole(e.level, 1, 1000) })).sort((a, b) => a.level - b.level),
  };
}

/** A tree from its column or from an editor: what cannot be read is left out, and so is a line to a node that is not above. */
export function parseTree(raw: unknown): TalentTree {
  const value = parsed(raw);
  const nodes: TalentNode[] = [];
  for (const n of list(value?.nodes)) {
    const id = text(n?.id), options = list(n?.options).slice(0, TALENT_OPTIONS).map(toOption);
    if (!id || options.length === 0 || nodes.some((other) => other.id === id)) continue;
    nodes.push({ id, row: whole(n.row, 1, TALENT_ROWS), column: whole(n.column, 1, TALENT_COLUMNS), ranks: whole(n.ranks, 1, TALENT_RANKS), needs: list(n.needs).map(String), options });
  }
  const rowOf = new Map(nodes.map((n) => [n.id, n.row]));
  for (const n of nodes) n.needs = [...new Set(n.needs)].filter((id) => (rowOf.get(id) ?? Infinity) < n.row);
  const gates = list(value?.gates).map((g) => ({ row: whole(g?.row, 2, TALENT_ROWS), points: whole(g?.points, 1, GATE_POINTS) })).sort((a, b) => a.row - b.row);
  return { gates, nodes: nodes.sort((a, b) => a.row - b.row || a.column - b.column) };
}

/** A tree with the fields of its rules shaped, as it is written down. */
export const shapeTree = (raw: unknown): TalentTree => {
  const tree = parseTree(raw);
  for (const n of tree.nodes) for (const o of n.options) o.rules = o.rules.map((rule) => shapeEffect<PassiveRule>(TALENT_TYPES, rule));
  return tree;
};

export function parsePicks(raw: unknown): TalentPicks {
  const value = parsed(raw);
  const out: TalentPicks = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return out;
  for (const [id, pick] of Object.entries(value)) {
    const [rank, option] = list(pick).map(Number);
    if (Number.isInteger(rank) && rank > 0) out[id] = [rank, Number.isInteger(option) && option > 0 ? option : 0];
  }
  return out;
}

export const spent = (picks: TalentPicks): number => Object.values(picks).reduce((sum, [rank]) => sum + rank, 0);

/** The points spent above a row. */
const spentAbove = (tree: TalentTree, picks: TalentPicks, row: number): number =>
  tree.nodes.reduce((sum, n) => sum + (n.row < row ? picks[n.id]?.[0] ?? 0 : 0), 0);

/** Whether a node can have points with the rest of the build as it is. */
export function isOpen(tree: TalentTree, picks: TalentPicks, node: TalentNode): boolean {
  if (tree.gates.some((g) => node.row >= g.row && spentAbove(tree, picks, g.row) < g.points)) return false;
  return node.needs.length === 0 || node.needs.some((id) => (picks[id]?.[0] ?? 0) >= (tree.nodes.find((n) => n.id === id)?.ranks ?? Infinity));
}

/** What a tree allows of a build with so many points: from the top down, without what is not open, not there or not paid for. */
export function allowedPicks(tree: TalentTree, picks: TalentPicks, points: number): TalentPicks {
  const out: TalentPicks = {};
  const wanted = tree.nodes.filter((n) => picks[n.id]);
  let left = points;
  for (let more = true; more;) {
    more = false;
    for (const n of wanted) {
      if (out[n.id] || !isOpen(tree, out, n)) continue;
      const [rank, option] = picks[n.id]!;
      const has = Math.min(rank, n.ranks, left);
      if (has < 1) continue;
      out[n.id] = [has, option < n.options.length ? option : 0];
      left -= has;
      more = true;
    }
  }
  return out;
}

export const samePicks = (a: TalentPicks, b: TalentPicks): boolean =>
  Object.keys(a).length === Object.keys(b).length && Object.entries(a).every(([id, [rank, option]]) => b[id]?.[0] === rank && b[id]?.[1] === option);

/** Whether going from one build to another takes points back. */
export const takesBack = (from: TalentPicks, to: TalentPicks): boolean =>
  Object.entries(from).some(([id, [rank, option]]) => (to[id]?.[0] ?? 0) < rank || to[id]![1] !== option);

const taken = (tree: TalentTree, picks: TalentPicks): { option: TalentOption; rank: number }[] =>
  tree.nodes.flatMap((n) => (picks[n.id] ? [{ option: n.options[picks[n.id]![1]] ?? n.options[0]!, rank: picks[n.id]![0] }] : []));

/** The rules of a build, each with its value counted once for every rank. */
export const rulesOf = (tree: TalentTree, picks: TalentPicks): PassiveRule[] =>
  taken(tree, picks).flatMap(({ option, rank }) => option.rules.map((rule) => ({ ...rule, value: (Number(rule.value) || 0) * rank })));

export const spellsOf = (tree: TalentTree, picks: TalentPicks): ClassSpell[] => taken(tree, picks).flatMap(({ option }) => option.spells);

/** The tree without a spell that is gone: not taught, and no rule about it. Null when nothing of it named the spell. */
export function treeWithout(tree: TalentTree, spell: string): TalentTree | null {
  const same = (name: unknown) => String(name ?? "").toLowerCase() === spell.toLowerCase();
  let changed = false;
  const keep = <T>(all: T[], names: (entry: T) => unknown): T[] => {
    const left = all.filter((entry) => !same(names(entry)));
    if (left.length !== all.length) changed = true;
    return left;
  };
  const nodes = tree.nodes.map((n) => ({ ...n, options: n.options.map((o) => ({ ...o, spells: keep(o.spells, (e) => e.spell), rules: ["spell", "which", "cast", "of", "during", "at"].reduce((rules, key) => keep(rules, (r) => r[key]), o.rules) })) }));
  return changed ? { ...tree, nodes } : null;
}

/** What is wrong with a tree sent by the class editor, by field ("talents.nodes.3.options.0.name"). */
export function treeErrors(raw: any, ctx: { spellNames: Set<string>; icons: readonly string[]; kept?: TalentTree }): RuleError[] {
  const errors: RuleError[] = [];
  const add = (field: string, message: string) => errors.push({ field: `talents.${field}`, message });
  const outside = (value: unknown, least: number, most: number) => !Number.isInteger(value) || (value as number) < least || (value as number) > most;
  if (!Array.isArray(raw?.nodes) || !Array.isArray(raw?.gates)) return [{ field: "talents", message: "The talent tree could not be read." }];

  if (raw.gates.length > TALENT_GATES) add("gates", `A tree has ${TALENT_GATES} gates at most.`);
  const gateRows = new Set<number>();
  raw.gates.forEach((g: any, i: number) => {
    if (outside(g?.row, 2, TALENT_ROWS)) add(`gates.${i}.row`, `The row must be a whole number from 2 to ${TALENT_ROWS}.`);
    else if (gateRows.has(g.row)) add(`gates.${i}.row`, "There is a gate at that row already.");
    if (outside(g?.points, 1, GATE_POINTS)) add(`gates.${i}.points`, `The points must be a whole number from 1 to ${GATE_POINTS}.`);
    gateRows.add(g?.row);
  });

  const icons = new Set([...ctx.icons, ...(ctx.kept?.nodes ?? []).flatMap((n) => n.options.map((o) => o.icon))]);
  const places = new Set<string>(), rows = new Map<string, number>(raw.nodes.map((n: any) => [String(n?.id), Number(n?.row)]));
  if (rows.size !== raw.nodes.length) add("nodes", "Two talents have the same id.");
  raw.nodes.forEach((n: any, i: number) => {
    const at = `nodes.${i}`;
    if (!text(n?.id)) add(at, "The talent has no id.");
    if (outside(n?.row, 1, TALENT_ROWS)) add(`${at}.row`, `The row must be a whole number from 1 to ${TALENT_ROWS}.`);
    if (outside(n?.column, 1, TALENT_COLUMNS)) add(`${at}.column`, `The column must be a whole number from 1 to ${TALENT_COLUMNS}.`);
    if (places.has(`${n?.row}:${n?.column}`)) add(`${at}.column`, "Another talent is in that place.");
    places.add(`${n?.row}:${n?.column}`);
    if (outside(n?.ranks, 1, TALENT_RANKS)) add(`${at}.ranks`, `The ranks must be a whole number from 1 to ${TALENT_RANKS}.`);
    if (list(n?.needs).some((id) => !((rows.get(String(id)) ?? Infinity) < Number(n?.row)))) add(`${at}.needs`, "A talent can only be joined to talents above it.");
    const options = list(n?.options);
    if (options.length < 1 || options.length > TALENT_OPTIONS) add(`${at}.options`, `A place holds 1 to ${TALENT_OPTIONS} talents.`);
    options.forEach((o: any, j: number) => {
      const here = `${at}.options.${j}`;
      if (!text(o?.name)) add(`${here}.name`, "Name is required.");
      else if (text(o.name).length > TALENT_NAME) add(`${here}.name`, `Name must be ${TALENT_NAME} characters or fewer.`);
      if (text(o?.text).length > TALENT_TEXT) add(`${here}.text`, `The text must be ${TALENT_TEXT} characters or fewer.`);
      if (o?.icon && ctx.icons.length > 0 && !icons.has(String(o.icon))) add(`${here}.icon`, "That icon is not on the asset server.");
      const rules = list(o?.rules), spells = list(o?.spells);
      if (rules.length > TALENT_RULES) add(`${here}.rules`, `A talent has ${TALENT_RULES} rules at most.`);
      errors.push(...effectErrors(TALENT_TYPES, rules, `talents.${here}.rules`, { of: "talent", spellExists: (name) => ctx.spellNames.has(name) }));
      if (spells.length > TALENT_SPELLS) add(`${here}.spells`, `A talent teaches ${TALENT_SPELLS} spells at most.`);
      const seen = new Set<string>();
      spells.forEach((e: any, k: number) => {
        const name = text(e?.spell);
        if (!name) add(`${here}.spells.${k}`, "Pick a spell.");
        else if (!ctx.spellNames.has(name)) add(`${here}.spells.${k}`, `${name} is not a spell (any more).`);
        else if (seen.has(name.toLowerCase())) add(`${here}.spells.${k}`, `${name} is in the list twice.`);
        else if (outside(e?.level, 1, 1000)) add(`${here}.spells.${k}`, "The level must be a whole number from 1 to 1000.");
        seen.add(name.toLowerCase());
      });
    });
  });
  return errors;
}
