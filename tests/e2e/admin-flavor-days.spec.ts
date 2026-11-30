// D193 flavour rotation in admin (owner 11/29): every chip lit = every pickup day of the product; tapping a lit day
// takes it out, tapping it again puts it back; the last day cannot be taken out.
import { expect, test } from "@playwright/test";
import { createAdminSession, resetAndSeed, withDb } from "./support/seed";

test("flavour pickup days: all lit by default, toggle off and back on, never none", async ({ page, context, baseURL }) => {
  const seeded = await resetAndSeed();
  const productId = seeded.products.brulee;
  const flavorId = await withDb(async (c) => {
    await c.query(`UPDATE "Product" SET "pickupWeekdays" = '{2,4}' WHERE id = $1`, [productId]);
    const r = await c.query<{ id: string }>(
      `INSERT INTO "ProductFlavor"(id,"productId",name,"priceCents") VALUES (gen_random_uuid(), $1, '开心果', 599) RETURNING id`,
      [productId],
    );
    return r.rows[0].id;
  });
  const days = async () =>
    withDb(async (c) => (await c.query<{ d: number[] }>(`SELECT "pickupWeekdays" AS d FROM "ProductFlavor" WHERE id = $1`, [flavorId])).rows[0].d);
  await context.addCookies([{ name: "bb_session", value: await createAdminSession("e2e-flavor-days"), url: baseURL! }]);
  await page.goto(`/admin/products/${productId}`);
  const row = page.getByTestId(`flavor-days-${flavorId}`);
  const tue = row.getByRole("button", { name: "周二" });
  const thu = row.getByRole("button", { name: "周四" });
  await expect(tue).toHaveAttribute("aria-pressed", "true");
  await expect(thu).toHaveAttribute("aria-pressed", "true");

  await thu.click();
  await expect(thu).toHaveAttribute("aria-pressed", "false");
  await expect.poll(days).toEqual([2]);

  await thu.click();
  await expect(thu).toHaveAttribute("aria-pressed", "true");
  await expect.poll(days).toEqual([]);

  await tue.click();
  await expect.poll(days).toEqual([4]);
  await thu.click();
  await expect(page.getByTestId("flavors-panel").getByRole("alert")).toContainText("至少留一天可以取货");
  await expect(thu).toHaveAttribute("aria-pressed", "true");
  expect(await days()).toEqual([4]);
});
