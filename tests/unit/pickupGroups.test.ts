import { describe, expect, it } from "vitest";
import { lineDays, movableTo, pickupGroups, type GroupProduct } from "@/lib/pickupGroups";

const products = new Map<string, GroupProduct>([
  ["basque", { pickupWeekdays: [2, 4], flavors: [{ id: "plain", pickupWeekdays: [2] }, { id: "matcha", pickupWeekdays: [4] }, { id: "any" }] }],
  ["puff", { pickupWeekdays: [2, 4] }],
  ["bun", { pickupWeekdays: [] }],
  ["tue", { pickupWeekdays: [2] }],
]);

describe("D200 pickup groups", () => {
  it("lineDays: product ∩ flavour; empty means every day", () => {
    expect(lineDays({ productId: "bun", qty: 1 }, products)).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(lineDays({ productId: "basque", flavorId: "plain", qty: 1 }, products)).toEqual([2]);
    expect(lineDays({ productId: "basque", flavorId: "any", qty: 1 }, products)).toEqual([2, 4]);
  });

  it("everything fits one day: one group (an ordinary order)", () => {
    const g = pickupGroups([{ productId: "bun", qty: 2 }, { productId: "tue", qty: 1 }, { productId: "puff", qty: 1 }], products);
    expect(g).toHaveLength(1);
    expect(g[0].days).toEqual([2]);
    expect(g[0].items).toHaveLength(3);
  });

  it("Tue-only and Thu-only lines: two groups; any-day lines join the first; a Tue/Thu line joins the first it fits", () => {
    const g = pickupGroups(
      [{ productId: "bun", qty: 4 }, { productId: "basque", flavorId: "matcha", qty: 1 }, { productId: "puff", qty: 1 }, { productId: "basque", flavorId: "plain", qty: 2 }],
      products,
    );
    expect(g.map((x) => x.days)).toEqual([[4], [2]]);
    expect(g[0].items.map((i) => i.productId)).toEqual(["basque", "puff", "bun"]);
    expect(g[1].items).toEqual([{ productId: "basque", flavorId: "plain", qty: 2 }]);
  });

  it("a 现货 line keeps its lot's date as its own group", () => {
    const g = pickupGroups([{ productId: "bun", qty: 1 }, { productId: "basque", flavorId: "plain", stockLotId: "lot", qty: 1 }], products, new Map([["lot", "2026-12-03"]]));
    expect(g).toHaveLength(1);
    expect(g[0].date).toBe("2026-12-03");
    expect(g[0].days).toEqual([4]);
  });

  it("movableTo: only groups whose days the line allows, never a 现货 line", () => {
    const g = pickupGroups([{ productId: "tue", qty: 1 }, { productId: "basque", flavorId: "matcha", qty: 1 }, { productId: "bun", qty: 1 }], products);
    expect(g.map((x) => x.days)).toEqual([[2], [4]]);
    const bun = g[0].items.find((i) => i.productId === "bun")!;
    expect(movableTo(g, 0, bun, products)).toEqual([1]);
    expect(movableTo(g, 0, g[0].items[0], products)).toEqual([]);
  });
});

describe("D200 moves", () => {
  it("a line moves to a group whose days it allows; never empties a group; bad targets ignored", async () => {
    const { applyMoves } = await import("@/lib/pickupGroups");
    const key = (i: { productId: string; flavorId?: string | null }) => `${i.productId}::${i.flavorId ?? ""}`;
    const g = pickupGroups([{ productId: "tue", qty: 1 }, { productId: "basque", flavorId: "matcha", qty: 1 }, { productId: "bun", qty: 1 }], products);
    const moved = applyMoves(g, { "bun::": 1 }, products, key);
    expect(moved[1].items.map((i) => i.productId)).toEqual(["basque", "bun"]);
    expect(applyMoves(g, { "tue::": 1 }, products, key)[0].items.map((i) => i.productId)).toEqual(["tue", "bun"]);
    expect(applyMoves(g, { "bun::": 7 }, products, key)).toEqual(g);
  });
});
