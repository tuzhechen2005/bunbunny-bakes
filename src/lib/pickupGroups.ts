// D200: one order, several pickup days. Groups the bag by the weekdays each line can be picked up so the customer picks
// one date per group. Pure (no React, no clock); the server re-checks every part.

import type { CartItem } from "./cart";

export interface GroupProduct {
  pickupWeekdays?: number[];
  flavors?: { id: string; pickupWeekdays?: number[] }[];
}

export interface PickupGroup {
  /** Weekdays every line in the group allows (0 = Sunday); a 现货 group allows only its lot's weekday. */
  days: number[];
  /** A 现货 lot's fixed date, when the group holds one. */
  date: string | null;
  items: CartItem[];
}

const ALL = [0, 1, 2, 3, 4, 5, 6];
export const MAX_PICKUP_GROUPS = 4;

/** Weekdays this line can be picked up: the product's days ∩ the flavour's own days (empty = every day). */
export function lineDays(item: CartItem, products: ReadonlyMap<string, GroupProduct>): number[] {
  const p = products.get(item.productId);
  const own = p?.pickupWeekdays?.length ? p.pickupWeekdays : ALL;
  const f = item.flavorId ? p?.flavors?.find((x) => x.id === item.flavorId) : undefined;
  const fd = f?.pickupWeekdays?.length ? f.pickupWeekdays : ALL;
  return own.filter((d) => fd.includes(d));
}

const weekdayOf = (date: string) => new Date(`${date}T12:00:00Z`).getUTCDay();
const meet = (a: readonly number[], b: readonly number[]) => a.filter((d) => b.includes(d));

/**
 * The fewest groups whose lines share a weekday: 现货 lines by their lot's date, then the most restricted lines first,
 * each joining the first group it still fits; lines that can go any day join the first group (the customer may move them).
 * One group = an ordinary single-day order.
 */
export function pickupGroups(
  items: readonly CartItem[],
  products: ReadonlyMap<string, GroupProduct>,
  lotDates: ReadonlyMap<string, string> = new Map(),
): PickupGroup[] {
  const groups: PickupGroup[] = [];
  const flexible: CartItem[] = [];
  const restricted: { item: CartItem; days: number[] }[] = [];
  for (const item of items) {
    const lot = item.stockLotId ? lotDates.get(item.stockLotId) : undefined;
    if (lot) {
      const g = groups.find((x) => x.date === lot);
      if (g) g.items.push(item);
      else groups.push({ days: [weekdayOf(lot)], date: lot, items: [item] });
      continue;
    }
    const days = lineDays(item, products);
    if (days.length === ALL.length) flexible.push(item);
    else restricted.push({ item, days });
  }
  restricted.sort((a, b) => a.days.length - b.days.length);
  for (const { item, days } of restricted) {
    const g = groups.find((x) => meet(x.days, days).length > 0);
    if (g) {
      g.days = meet(g.days, days);
      g.items.push(item);
    } else groups.push({ days, date: null, items: [item] });
  }
  if (groups.length === 0) return [{ days: ALL, date: null, items: [...flexible] }];
  groups[0].items.push(...flexible);
  return groups;
}

/** Groups a line could move to (not its own): those whose days it allows. */
export function movableTo(groups: readonly PickupGroup[], from: number, item: CartItem, products: ReadonlyMap<string, GroupProduct>): number[] {
  if (item.stockLotId) return [];
  const days = lineDays(item, products);
  return groups.map((g, i) => i).filter((i) => i !== from && meet(groups[i].days, days).length > 0);
}

/** The customer's moves (line key → group index) applied where the line can go; others stay put. */
export function applyMoves(
  groups: readonly PickupGroup[],
  moves: Readonly<Record<string, number>>,
  products: ReadonlyMap<string, GroupProduct>,
  keyOf: (item: CartItem) => string,
): PickupGroup[] {
  const out = groups.map((g) => ({ ...g, items: [...g.items] }));
  for (const [key, to] of Object.entries(moves)) {
    const from = out.findIndex((g) => g.items.some((i) => keyOf(i) === key));
    if (from < 0 || from === to || !out[to]) continue;
    const item = out[from].items.find((i) => keyOf(i) === key)!;
    if (!movableTo(out, from, item, products).includes(to) || out[from].items.length === 1) continue;
    out[from].items = out[from].items.filter((i) => i !== item);
    out[to].items.push(item);
  }
  return out;
}
