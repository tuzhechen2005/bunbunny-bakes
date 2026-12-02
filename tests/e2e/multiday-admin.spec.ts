// D200 against the real API (*_test DB): the owner takes a phone order over two days (代客下单), the customer's link
// shows both days with one total, the admin list ties the parts together, and the customer can cancel one day.
import { createHash, randomBytes } from "node:crypto";
import { expect, test } from "@playwright/test";
import { Client } from "pg";
import { testDatabaseUrl } from "../db/testDbUrl";

function isoDay(offset: number): string {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
}
const D1 = isoDay(3);
const D2 = isoDay(4);

async function seed() {
  const client = new Client({ connectionString: testDatabaseUrl() });
  await client.connect();
  try {
    await client.query(`TRUNCATE "OrderItem", "Order", "OpenDateProductLimit", "OpenDate", "Product", "Setting", "AdminSession", "AdminUser" RESTART IDENTITY CASCADE`);
    await client.query(`INSERT INTO "Setting" (id, "orderingEnabled", "updatedAt") VALUES (1, true, now())`);
    const mk = async (name: string, price: number, sort: number) =>
      (
        await client.query<{ id: string }>(
          `INSERT INTO "Product" (id, name, "unitPriceCents", "bundleSize", "bundlePriceCents", "capacityMode", "doughG", "sortOrder", "updatedAt")
           VALUES (gen_random_uuid(), $1, $2, 4, NULL, 'DOUGH_PER_UNIT', 70, $3, now()) RETURNING id`,
          [name, price, sort],
        )
      ).rows[0].id;
    await mk("奶酥红豆包", 249, 1);
    await mk("岩烧乳酪包", 500, 2);
    for (const d of [D1, D2]) await client.query(`INSERT INTO "OpenDate" (date, "updatedAt") VALUES ($1, now())`, [d]);
    const user = (
      await client.query<{ id: string }>(
        `INSERT INTO "AdminUser" (id, username, "passwordHash", "updatedAt") VALUES (gen_random_uuid(), 'e2e-md-owner', 'x', now()) RETURNING id`,
      )
    ).rows[0].id;
    const token = randomBytes(32).toString("base64url");
    await client.query(
      `INSERT INTO "AdminSession" (id, "tokenHash", "userId", "createdAt", "expiresAt", "lastSeenAt") VALUES (gen_random_uuid(), $1, $2, now(), now() + interval '1 day', now())`,
      [createHash("sha256").update(token, "utf8").digest("hex"), user],
    );
    return token;
  } finally {
    await client.end();
  }
}

test.use({ reducedMotion: "reduce" });

test("代客下单 over two days: one order, both days on the customer's page, linked in the admin list, one day cancelled", async ({ page, context, baseURL }) => {
  const token = await seed();
  await context.addCookies([{ name: "bb_session", value: token, url: baseURL! }]);
  await page.goto("/admin/orders/new");
  const form = page.getByTestId("order-form");
  await form.getByRole("button", { name: "奶酥红豆包 数量 增加" }).click();
  await form.locator(`[data-testid="date-card"][data-date="${D1}"]`).click();
  await page.getByTestId("add-day").click();
  await expect(page.getByTestId("day-tab")).toHaveCount(2);
  await form.getByRole("button", { name: "岩烧乳酪包 数量 增加" }).click();
  await form.getByRole("button", { name: "岩烧乳酪包 数量 增加" }).click();
  await form.locator(`[data-testid="date-card"][data-date="${D2}"]`).click();
  // $2.49 + 2 × $5.00
  await expect(page.getByTestId("estimate-total")).toHaveText("$12.49");
  await form.locator('input[name="wechatId"]').fill("phone_fan");
  await page.getByTestId("submit").click();
  await expect(page.getByTestId("created")).toBeVisible();
  const url = await page.getByTestId("created-url").inputValue();

  await page.goto("/admin/orders");
  await expect(page.getByTestId("order-group").first()).toContainText("同一单分 2 天");
  await expect(page.getByTestId("order-group").first()).toContainText("$12.49");

  await page.goto(new URL(url).pathname);
  await expect(page.getByTestId("order-part")).toHaveCount(2);
  await expect(page.getByTestId("status-text")).toHaveText("这一单分 2 天取");
  await expect(page.getByTestId("total")).toHaveText("$12.49");
  // Owner orders are confirmed already; the customer can still cancel one day before its cutoff.
  const second = page.getByTestId("order-part").nth(1);
  await second.getByRole("button", { name: "取消这一天" }).click();
  await page.getByTestId("cancel-sheet").getByRole("button", { name: "确定取消" }).click();
  await expect(page.getByTestId("order-part").nth(1).getByTestId("order-part-status")).toContainText("取消");
  await expect(page.getByTestId("total")).toHaveText("$2.49");
});
