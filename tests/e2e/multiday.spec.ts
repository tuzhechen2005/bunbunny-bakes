// D200 (owner 12/01): a bag with Tue-only and Thu-only things is one order over two days: a date per day, one total,
// one submit with parts; a failing day is named; a line that can go either day can be moved.
import { expect, test, type Page } from "@playwright/test";

const field = { bg: "#e8b84b", ink: "#3a2a12", ink2: "#6b5430" };
const base = { description: "", imageUrl: null, images: [], isNew: false, bundleSize: 1, bundlePriceCents: null, status: "ACTIVE", leadDays: 1, field };
const TUE = { ...base, id: "p-tue", name: "原味巴斯克", unitPriceCents: 500, pickupWeekdays: [2] };
const THU = { ...base, id: "p-thu", name: "抹茶巴斯克", unitPriceCents: 600, pickupWeekdays: [4] };
const BUN = { ...base, id: "p-bun", name: "奶酥红豆包", unitPriceCents: 250, pickupWeekdays: [] };
const DATES = ["2026-12-08", "2026-12-09", "2026-12-10"]; // Tue, Wed, Thu

async function mock(page: Page, opts: { failThu?: boolean } = {}) {
  const orders: Record<string, unknown>[] = [];
  await page.route("**/api/menu", (r) =>
    r.fulfill({ json: { orderingEnabled: true, products: [TUE, THU, BUN], pickupNote: "", deliveryFeeCents: 500, freeDeliveryMinCents: 2500, maxQtyPerItem: 20 } }),
  );
  await page.route("**/api/draw/coupons", (r) => r.fulfill({ json: { coupons: [] } }));
  await page.route("**/api/availability", (r) => {
    const body = r.request().postDataJSON() as { items?: { productId: string; qty: number }[]; parts?: { pickupDate: string; items: { productId: string; qty: number }[] }[] };
    const price = (l: { productId: string; qty: number }) => l.qty * ({ "p-tue": 500, "p-thu": 600, "p-bun": 250 } as Record<string, number>)[l.productId];
    if (body.parts) {
      const parts = body.parts.map((p) => {
        const sub = p.items.reduce((n, l) => n + price(l), 0);
        return { pickupDate: p.pickupDate, state: "AVAILABLE", cartProblems: [], pricing: { subtotalCents: sub, deliveryFeeCents: 0, discountCents: 0, totalCents: sub, freeDeliveryGapCents: 0 } };
      });
      const sub = parts.reduce((n, p) => n + p.pricing.subtotalCents, 0);
      return r.fulfill({ json: { orderingEnabled: true, couponPreview: null, parts, pricing: { subtotalCents: sub, deliveryFeeCents: 0, discountCents: 0, totalCents: sub } } });
    }
    const items = body.items ?? [];
    const sub = items.reduce((n, l) => n + price(l), 0);
    const days = (id: string) => (id === "p-tue" ? [2] : id === "p-thu" ? [4] : [0, 1, 2, 3, 4, 5, 6]);
    const dates = DATES.map((date) => {
      const wd = new Date(`${date}T12:00:00Z`).getUTCDay();
      const ok = items.every((l) => days(l.productId).includes(wd));
      return { date, state: ok ? "AVAILABLE" : "WEEKDAY", soldOutFlavorIds: [], ...(ok ? { cutoffAt: "2026-12-07T02:00:00Z", cutoffLabel: "截止" } : {}) };
    });
    return r.fulfill({ json: { orderingEnabled: true, couponPreview: null, pricing: { subtotalCents: sub, deliveryFeeCents: 0, discountCents: 0, totalCents: sub, freeDeliveryGapCents: 0 }, cartProblems: [], dates } });
  });
  await page.route("**/api/orders", (r) => {
    orders.push(r.request().postDataJSON());
    if (opts.failThu) return r.fulfill({ status: 409, json: { error: "FULL", message: "满了", pickupDate: "2026-12-10" } });
    return r.fulfill({ status: 201, json: { orderNo: "1208-001", viewToken: "tok-md", url: "/o/tok-md", parts: [{ pickupDate: "2026-12-08", orderNo: "1208-001" }, { pickupDate: "2026-12-10", orderNo: "1210-001" }] } });
  });
  await page.route("**/api/o/tok-md", (r) => r.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x" } }));
  return { orders };
}

async function fill(page: Page) {
  await page.goto("/");
  await page.evaluate(() =>
    localStorage.setItem("bb_cart_v1", JSON.stringify([{ productId: "p-tue", qty: 2 }, { productId: "p-thu", qty: 1 }, { productId: "p-bun", qty: 4 }])),
  );
  await page.goto("/checkout");
}

test.use({ reducedMotion: "reduce" });

test.describe("一单多天取货 (D200)", () => {
  test("two days: a date each, one total, one submit with both parts", async ({ page }) => {
    const { orders } = await mock(page);
    await fill(page);
    await expect(page.getByTestId("multi-note")).toHaveText("这一单分 2 天取");
    const groups = page.getByTestId("multi-group");
    await expect(groups).toHaveCount(2);
    // Each day shows only its own weekday.
    await expect(groups.nth(0).getByTestId("date-card")).toHaveCount(1);
    await expect(groups.nth(1).getByTestId("date-card")).toHaveCount(1);
    await expect(page.getByTestId("multi-total-wait")).toBeVisible();
    // The bun can go either day: it starts with the first and can move.
    await expect(groups.nth(0)).toContainText("奶酥红豆包");
    await groups.nth(0).getByTestId("multi-line").filter({ hasText: "奶酥红豆包" }).getByTestId("multi-move").click();
    await expect(groups.nth(1)).toContainText("奶酥红豆包");
    for (let i = 0; i < 2; i++) await groups.nth(i).getByTestId("date-card").click();
    await expect(page.getByTestId("total-part")).toHaveCount(2);
    // 2×$5 + 1×$6 + 4×$2.50
    await expect(page.getByTestId("total-total")).toContainText("26.00");
    await page.getByRole("textbox", { name: "微信号" }).fill("bunny_fan");
    await page.getByRole("button", { name: /确认提交预订/ }).click();
    await expect(page).toHaveURL(/\/o\/tok-md/);
    const sent = orders[0] as { parts: { pickupDate: string; items: { productId: string }[] }[]; items?: unknown };
    expect(sent.items).toBeUndefined();
    expect(sent.parts.map((p) => [p.pickupDate, p.items.map((i) => i.productId).sort()])).toEqual(
      expect.arrayContaining([
        ["2026-12-08", ["p-tue"]],
        ["2026-12-10", ["p-bun", "p-thu"]],
      ]),
    );
  });

  test("a failing day is named and nothing else happens", async ({ page }) => {
    await mock(page, { failThu: true });
    await fill(page);
    const groups = page.getByTestId("multi-group");
    for (let i = 0; i < 2; i++) await groups.nth(i).getByTestId("date-card").click();
    await page.getByRole("textbox", { name: "微信号" }).fill("bunny_fan");
    await page.getByRole("button", { name: /确认提交预订/ }).click();
    await expect(page.getByTestId("submit-error")).toContainText("12/10");
    await expect(page).toHaveURL(/\/checkout/);
  });

  test("submitting before every day has a date says so", async ({ page }) => {
    const { orders } = await mock(page);
    await fill(page);
    await page.getByTestId("multi-group").nth(0).getByTestId("date-card").click();
    await page.getByRole("textbox", { name: "微信号" }).fill("bunny_fan");
    await page.getByRole("button", { name: /确认提交预订/ }).click();
    await expect(page.getByTestId("submit-error")).toHaveText("每一天都要选好取货日期");
    expect(orders).toHaveLength(0);
  });
});
