// 感恩节抽奖 (D196–D198) on the customer side against mocked APIs: banner, wheel spin with a code and WeChat ID,
// the win card and 我的券, then the coupon at checkout (missing amount, discount, sent with the order, WeChat must match).
import { expect, test, type Page } from "@playwright/test";

const BREAD = {
  id: "p-bread", name: "奶酥红豆包", description: "", imageUrl: null, images: [], isNew: false, unitPriceCents: 249, bundleSize: 4,
  bundlePriceCents: 899, status: "ACTIVE", leadDays: 1, pickupWeekdays: [], field: { bg: "#e8b84b", ink: "#3a2a12", ink2: "#6b5430" },
};
const PRIZES = ["满$15减$2", "满$20减$3", "满$25减$4", "满$30减$6", "满$40减$10", "送红豆包", "送焦糖布蕾", "整只巴斯克"].map((label, slot) => ({
  slot, label, kind: slot >= 5 ? "GIFT" : "COUPON",
}));
const COUPON = { code: "TG-AAAA-BBBB", expiresAt: "2026-12-14T05:59:59.999Z" };

async function mock(page: Page, opts: { active?: boolean; spinFails?: boolean } = {}) {
  const spins: Record<string, unknown>[] = [];
  const quotes: Record<string, unknown>[] = [];
  const orders: Record<string, unknown>[] = [];
  await page.route("**/api/menu", (r) =>
    r.fulfill({ json: { orderingEnabled: true, products: [BREAD], pickupNote: "", deliveryFeeCents: 500, freeDeliveryMinCents: 2500, maxQtyPerItem: 20 } }),
  );
  await page.route("**/api/draw", (r) => r.fulfill({ json: { active: opts.active ?? true, endAt: "2026-12-07T05:59:59.999Z", prizes: PRIZES } }));
  await page.route("**/api/draw/spin", (r) => {
    spins.push(r.request().postDataJSON());
    return opts.spinFails
      ? r.fulfill({ status: 422, json: { error: "VALIDATION", message: "这个抽奖码不能用" } })
      : r.fulfill({ json: { slot: 3, label: "满$30减$6", kind: "COUPON", coupon: COUPON } });
  });
  await page.route("**/api/draw/coupons", (r) =>
    r.fulfill({
      json: {
        coupons: [{ code: COUPON.code, label: "满$30减$6", kind: "COUPON", thresholdCents: 3000, amountCents: 600, productId: null, flavorId: null, qty: 1, expiresAt: COUPON.expiresAt, status: "AVAILABLE" }],
      },
    }),
  );
  await page.route("**/api/availability", (r) => {
    const body = r.request().postDataJSON() as { items: { qty: number }[]; couponCode?: string };
    if (body.couponCode) quotes.push(body);
    const sub = body.items.reduce((n, i) => n + i.qty * 249, 0);
    const missing = Math.max(0, 3000 - sub);
    r.fulfill({
      json: {
        orderingEnabled: true,
        couponPreview: body.couponCode ? { discountCents: missing ? 0 : 600, missingCents: missing, totalCents: sub - (missing ? 0 : 600), gift: [], capacityAvailable: true, pickupEndDate: "2026-12-13" } : null,
        pricing: { subtotalCents: sub, deliveryFeeCents: 0, discountCents: 0, totalCents: sub, freeDeliveryGapCents: 0 },
        cartProblems: [],
        dates: [{ date: "2026-12-03", state: "AVAILABLE", cutoffAt: "2026-12-03T02:00:00Z", cutoffLabel: "截止", soldOutFlavorIds: [] }],
      },
    });
  });
  await page.route("**/api/orders", (r) => {
    orders.push(r.request().postDataJSON());
    return r.fulfill({ status: 201, json: { orderNo: "1203-001", viewToken: "tok-tg", url: "/o/tok-tg" } });
  });
  await page.route("**/api/o/tok-tg", (r) => r.fulfill({ status: 404, json: { error: "NOT_FOUND", message: "x" } }));
  return { spins, quotes, orders };
}

test.use({ reducedMotion: "reduce" });

test.describe("感恩节抽奖", () => {
  test("no banner when the campaign is off", async ({ page }) => {
    await mock(page, { active: false });
    await page.goto("/");
    await expect(page.getByTestId("hero")).toBeVisible();
    await expect(page.getByTestId("tg-banner")).toHaveCount(0);
  });

  test("spin with a code and WeChat ID: the server's slot, the win card, 我的券; a bad code says so", async ({ page }) => {
    const { spins } = await mock(page);
    await page.goto("/");
    await page.getByTestId("tg-banner").click();
    const sheet = page.getByTestId("tg-sheet");
    await expect(sheet.getByTestId("tg-wheel")).toBeVisible();
    await sheet.getByTestId("tg-spin").click();
    await expect(sheet.getByTestId("tg-error")).toHaveText("请输入抽奖码");
    await sheet.getByTestId("tg-code").fill("DRAW-1234-5678");
    await sheet.getByTestId("tg-wechat").fill("bunny_fan");
    await sheet.getByTestId("tg-spin").click();
    await expect(sheet.getByTestId("tg-won")).toContainText("满$30减$6");
    await expect(sheet.getByTestId("tg-coupon-code")).toHaveText(COUPON.code);
    expect(spins).toEqual([{ code: "DRAW-1234-5678", wechatId: "bunny_fan" }]);
    await expect(sheet.getByTestId("tg-mine")).toContainText(COUPON.code);
    await sheet.getByTestId("tg-go-shop").click();
    await expect(page.getByTestId("tg-sheet")).toHaveCount(0);
    await expect(page.getByTestId("tg-banner")).toContainText("我的感恩节券 · 1");
  });

  test("a refused code says why in plain words, not 填写的内容有误", async ({ page }) => {
    await mock(page, { spinFails: true });
    await page.goto("/");
    await page.getByTestId("tg-banner").click();
    const sheet = page.getByTestId("tg-sheet");
    await sheet.getByTestId("tg-code").fill("DRAW-WRONG-0000");
    await sheet.getByTestId("tg-wechat").fill("bunny_fan");
    await sheet.getByTestId("tg-spin").click();
    await expect(sheet.getByTestId("tg-error")).toHaveText("这个抽奖码用不了：可能输错了、已经用过，或者活动已经结束");
  });

  test("an order's link opens the wheel with its code filled in", async ({ page }) => {
    await mock(page);
    await page.goto("/?draw=DRAW-ORDER-0001");
    await expect(page.getByTestId("tg-sheet").getByTestId("tg-code")).toHaveValue("DRAW-ORDER-0001");
  });

  test("checkout: 再买 to reach the threshold, then the discount, sent with the order; the WeChat ID must match", async ({ page }) => {
    const { orders } = await mock(page);
    await page.goto("/");
    await page.evaluate(
      ([c]) => {
        localStorage.setItem("bb_tg_coupons_v1", JSON.stringify([{ code: c, wechatId: "bunny_fan", label: "满$30减$6", kind: "COUPON", expiresAt: "2026-12-14T05:59:59.999Z" }]));
        localStorage.setItem("bb_cart_v1", JSON.stringify([{ productId: "p-bread", qty: 10 }]));
      },
      [COUPON.code] as const,
    );
    await page.goto("/checkout");
    const block = page.getByTestId("tg-checkout-coupon");
    await expect(block).toContainText("满$30减$6");
    await expect(page.getByTestId("tg-coupon-line")).toHaveText("选好取货日期后计算优惠");
    await page.locator('[data-testid="date-card"][data-date="2026-12-03"]').click();
    // 10 × $2.49 = $24.90: $5.10 short of $30.
    await expect(page.getByTestId("tg-coupon-line")).toHaveText("再买 $5.10 就能用「满$30减$6」");
    const more = page.getByRole("button", { name: "增加一个 奶酥红豆包" });
    await more.click();
    await more.click();
    await more.click();
    await expect(page.getByTestId("tg-coupon-line")).toHaveText("已减 $6.00");
    await expect(page.getByTestId("total-discount")).toContainText("−$6.00");
    // The form starts with the coupon's WeChat ID; another one is refused before sending.
    const wechat = page.getByRole("textbox", { name: "微信号" });
    await expect(wechat).toHaveValue("bunny_fan");
    await wechat.fill("someone_else");
    await expect(page.getByTestId("tg-coupon-wechat")).toBeVisible();
    await page.getByRole("button", { name: /确认提交预订/ }).click();
    expect(orders).toHaveLength(0);
    await wechat.fill("bunny_fan");
    await page.getByRole("button", { name: /确认提交预订/ }).click();
    await expect(page).toHaveURL(/\/o\/tok-tg/);
    expect(orders[0]).toMatchObject({ couponCode: COUPON.code, wechatId: "bunny_fan", pickupDate: "2026-12-03" });
  });

  test("two coupons: one refused for this bag stays on the phone and in the list; a code can be added back", async ({ page }) => {
    await mock(page);
    const GIFT = { code: "TG-GIFT-0001", label: "送焦糖布蕾", kind: "GIFT", thresholdCents: 0, amountCents: 0, productId: "p-bread", flavorId: null, qty: 1, expiresAt: COUPON.expiresAt, status: "AVAILABLE" };
    const SMALL = { code: "TG-SMAL-0002", label: "满$15减$2", kind: "COUPON", thresholdCents: 1500, amountCents: 200, productId: null, flavorId: null, qty: 1, expiresAt: COUPON.expiresAt, status: "AVAILABLE" };
    await page.route("**/api/draw/coupons", (r) => {
      const body = r.request().postDataJSON() as { codes: string[] };
      return r.fulfill({ json: { coupons: [GIFT, SMALL].filter((c) => body.codes.includes(c.code)) } });
    });
    await page.route("**/api/availability", (r) => {
      const body = r.request().postDataJSON() as { items: { qty: number }[]; couponCode?: string };
      const sub = body.items.reduce((n, i) => n + i.qty * 249, 0);
      const couponPreview = !body.couponCode ? null
        : body.couponCode === GIFT.code ? { valid: false, reason: "VALIDATION" }
        : { valid: true, discountCents: 200, missingCents: 0, totalCents: sub - 200, gift: [], capacityAvailable: true, pickupEndDate: "2026-12-13" };
      return r.fulfill({ json: { orderingEnabled: true, couponPreview, pricing: { subtotalCents: sub, deliveryFeeCents: 0, discountCents: 0, totalCents: sub, freeDeliveryGapCents: 0 }, cartProblems: [],
        dates: [{ date: "2026-12-03", state: "AVAILABLE", cutoffAt: "2026-12-03T02:00:00Z", cutoffLabel: "截止", soldOutFlavorIds: [] }] } });
    });
    await page.goto("/");
    await page.evaluate(([g, c]) => {
      localStorage.setItem("bb_tg_coupons_v1", JSON.stringify([
        { code: g, wechatId: "bunny_fan", label: "送焦糖布蕾", kind: "GIFT", expiresAt: "2026-12-14T05:59:59.999Z" },
        { code: c, wechatId: "bunny_fan", label: "满$15减$2", kind: "COUPON", expiresAt: "2026-12-14T05:59:59.999Z" },
      ]));
      localStorage.setItem("bb_cart_v1", JSON.stringify([{ productId: "p-bread", qty: 10 }]));
    }, [GIFT.code, SMALL.code] as const);
    await page.goto("/checkout");
    const select = page.getByTestId("tg-coupon-select");
    await expect(select.locator("option")).toHaveCount(3);
    await page.locator('[data-testid="date-card"][data-date="2026-12-03"]').click();
    // The gift is picked first and refused for this bag: set aside, not thrown away.
    await expect(page.getByTestId("tg-coupon-line")).toHaveText("「送焦糖布蕾」这一单用不了，换一张券、换个日期或调整纸袋再试");
    await expect(select.locator("option")).toHaveCount(3);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("bb_tg_coupons_v1") ?? "[]").length)).toBe(2);
    await select.selectOption(SMALL.code);
    await expect(page.getByTestId("tg-coupon-line")).toHaveText("已减 $2.00");

    // Lost from this phone: add it back with the code and the WeChat ID.
    await page.evaluate((c) => localStorage.setItem("bb_tg_coupons_v1", JSON.stringify([{ code: c, wechatId: "bunny_fan", label: "满$15减$2", kind: "COUPON", expiresAt: "2026-12-14T05:59:59.999Z" }])), SMALL.code);
    await page.reload();
    await expect(page.getByTestId("tg-coupon-select").locator("option")).toHaveCount(2);
    await page.getByTestId("tg-coupon-add").click();
    await page.getByTestId("tg-coupon-add-code").fill("tg-gift-0001");
    await page.getByTestId("tg-coupon-add-go").click();
    await expect(page.getByTestId("tg-coupon-select").locator("option")).toHaveCount(3);
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem("bb_tg_coupons_v1") ?? "[]").length)).toBe(2);
  });
});
