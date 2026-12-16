// How an item binds to its owner and whether vendors buy it. No imports: the item links (chat) and the login workers
// read it as well as the engine.

/** How an item binds to whoever has it. */
export type Binding = "none" | "soulbound" | "equip";
export const BINDINGS: readonly Binding[] = ["none", "soulbound", "equip"];

/**
 * How an item binds: never, soulbound as soon as it is had, or bound the first time it is equipped (`equip`). An item
 * made before the binding column, marked soulbound (the table holds 1 or 0), is soulbound.
 */
export function bindingOf(item: Pick<Item, "soulbound" | "binding"> | null | undefined): Binding {
  if (!item) return "none";
  if (item.soulbound === true || Number(item.soulbound) === 1) return "soulbound";
  return BINDINGS.includes(item.binding as Binding) ? (item.binding as Binding) : "none";
}

/** Whether vendors buy an item: they do unless it says not (the table holds 1 or 0). */
export function isSellable(item: Pick<Item, "sellable"> | null | undefined): boolean {
  return !!item && item.sellable !== false && !(item.sellable !== undefined && item.sellable !== null && Number(item.sellable) === 0);
}

/**
 * Whether an item is worn equipment, which does not stack: each copy is its own row, so one can be bound while another
 * is not. Bags (equipment with bag slots) and everything else stack.
 */
export function wearable(item: Pick<Item, "type" | "equipment_slot" | "bag_slots"> | null | undefined): boolean {
  return !!item && item.type === "equipment" && !!item.equipment_slot && !(Number(item.bag_slots) > 0);
}

/** Of `items` (every item there is), which names take a bag slot a copy: worn equipment, which does not stack. */
export function slotPerCopyOf(items: Item[] | null | undefined): (name: string) => boolean {
  const names = new Set((items || []).filter((item) => wearable(item)).map((item) => String(item.name).toLowerCase()));
  return (name) => names.has(String(name).toLowerCase());
}
