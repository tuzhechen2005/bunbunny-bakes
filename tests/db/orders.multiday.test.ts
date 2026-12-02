import { randomUUID } from 'node:crypto';
import { beforeEach, afterAll, expect, it } from 'vitest';
import { db, resetDb, createSettings, createDefaultProducts, createOpenDate } from './helpers';
import { createCustomerOrder, createAdminOrder } from '@/server/orders';
const now = new Date('2026-12-01T12:00:00Z');
let productId: string;
beforeEach(async () => {
  await resetDb(); await createSettings({ orderingEnabled: true });
  productId = (await createDefaultProducts()).redBean;
  await createOpenDate('2026-12-08'); await createOpenDate('2026-12-10');
});
afterAll(() => db.$disconnect());
function input() { return { parts: ['2026-12-08', '2026-12-10'].map(pickupDate => ({ pickupDate, items: [{ productId, qty: 2 }] })), fulfillment: 'DELIVERY' as const, wechatId: 'multi', idempotencyKey: randomUUID() }; }
it('creates two ordinary parts, one notification and replays the whole group', async () => {
  const body = input(); const result = await createCustomerOrder(db, body, now);
  expect(result.parts).toHaveLength(2);
  const rows = await db.order.findMany();
  expect(rows).toHaveLength(2); expect(rows[0].groupId).toBeTruthy(); expect(rows[0].groupId).toBe(rows[1].groupId);
  expect(rows.map(r => r.deliveryFeeCents)).toEqual([500, 500]);
  expect(await db.notification.count()).toBe(1);
  expect(await createCustomerOrder(db, body, now)).toMatchObject({ ...result, replayed: true, notificationId: null });
});
it('rolls back every part when a date is full', async () => {
  await db.openDate.update({ where: { date: new Date('2026-12-10') }, data: { doughLimitG: 0 } });
  await expect(createCustomerOrder(db, input(), now)).rejects.toMatchObject({ code: 'FULL', extra: { pickupDate: '2026-12-10' } });
  expect(await db.order.count()).toBe(0); expect(await db.auditLog.count()).toBe(0); expect(await db.notification.count()).toBe(0);
});
it('rolls back every part past cutoff', async () => {
  await expect(createCustomerOrder(db, input(), new Date('2026-12-08T02:00:00Z'))).rejects.toMatchObject({ code: 'CUTOFF_PASSED', extra: { pickupDate: '2026-12-08' } });
  expect(await db.order.count()).toBe(0);
});
it('serializes ten groups at the last slot without partial groups', async () => {
  await db.openDate.update({ where: { date: new Date('2026-12-10') }, data: { doughLimitG: 140 } });
  const results = await Promise.allSettled(Array.from({ length: 10 }, (_, i) => createCustomerOrder(db, { ...input(), wechatId: `race${i}` }, now)));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  expect(await db.order.count()).toBe(2);
});
it('admin creates multiple confirmed days without rewards', async () => {
  const result = await createAdminOrder(db, input(), now);
  expect(result.parts).toHaveLength(2);
  expect(await db.order.count({ where: { status: 'CONFIRMED' } })).toBe(2);
  expect(await db.drawCode.count()).toBe(0);
});

import { adminSetPayment, customerCancel, adminChangeStatus, adminEditOrder } from '@/server/orderAdmin';
import { getCustomerOrderView } from '@/server/orderView';
import { listOrders, getOrderDetail } from '@/server/orderQueries';
import { quoteDrawCoupon } from '@/server/drawQuote';
import { generateDrawCodes } from '@/server/drawAdmin';
import { spinDraw } from '@/server/draw';
async function campaign(kind = 'COUPON', thresholdCents = 800) {
  await db.drawCampaign.create({ data: { id: 1, enabled: true, startAt: new Date('2026-11-29T00:00Z'), endAt: new Date('2026-12-07T05:59Z'), couponEndAt: new Date('2026-12-14T05:59Z') } });
  await db.drawPrize.create({ data: { label: 'test', kind, weight: 1, sort: 0, amountCents: kind === 'COUPON' ? 200 : 0, thresholdCents, ...(kind === 'GIFT' ? { productId, qty: 1 } : {}) } });
  const { codes } = await generateDrawCodes(db, { count: 1 }, now);
  return (await spinDraw(db, { code: codes[0], wechatId: 'multi' }, now)).coupon.code;
}
it('shares payment, lists group metadata, resolves every token, and cancels one date', async () => {
  const result = await createCustomerOrder(db, input(), now);
  const rows = await db.order.findMany({ orderBy: { pickupDate: 'asc' } });
  await adminSetPayment(db, { orderId: rows[1].id, paid: true, method: 'CASH', expectedUpdatedAt: rows[1].updatedAt.toISOString() }, now);
  expect(await db.order.count({ where: { paid: true, paidMethod: 'CASH' } })).toBe(2);
  expect(await getCustomerOrderView(db, rows[1].viewToken, now)).toEqual(await getCustomerOrderView(db, result.viewToken, now));
  const view = await getCustomerOrderView(db, result.viewToken, now);
  expect(view.totalCents).toBe(1996); expect(view.parts).toHaveLength(2);
  const list = await listOrders(db, { groupId: rows[0].groupId!, status: undefined, paid: undefined }, now);
  expect(list.orders[0].group).toMatchObject({ size: 2, totalCents: 1996, paid: true });
  expect((await getOrderDetail(db, rows[1].id)).group?.parts).toHaveLength(2);
  await customerCancel(db, { viewToken: result.viewToken, pickupDate: '2026-12-08' }, now);
  expect((await getCustomerOrderView(db, rows[1].viewToken, now)).totalCents).toBe(998);
  const live = await db.order.findUniqueOrThrow({ where: { id: rows[1].id } });
  await adminSetPayment(db, { orderId: live.id, paid: false, expectedUpdatedAt: live.updatedAt.toISOString() }, now);
  expect((await db.order.findUniqueOrThrow({ where: { id: live.id } })).paidAt).toBeNull();
});
it('coupon qualifies on group subtotal, goes on largest part, and survives cancelling another date', async () => {
  const couponCode = await campaign(); const body = { ...input(), couponCode };
  body.parts[1].items[0].qty = 3;
  const quote = await quoteDrawCoupon(db, body, now);
  expect(quote).toMatchObject({ missingCents: 0, subtotalCents: 1245, discountCents: 200, partDate: '2026-12-10' });
  const result = await createCustomerOrder(db, body, now);
  const carrier = await db.order.findFirstOrThrow({ where: { couponId: { not: null } } });
  expect(carrier.pickupDate.toISOString().slice(0,10)).toBe('2026-12-10'); expect(carrier.discountCents).toBe(200);
  await adminEditOrder(db, { orderId: carrier.id, note: 'keep coupon', expectedUpdatedAt: carrier.updatedAt.toISOString() }, now);
  expect((await db.order.findUniqueOrThrow({ where: { id: carrier.id } })).discountCents).toBe(200);
  await customerCancel(db, { viewToken: result.viewToken, pickupDate: '2026-12-08' }, now);
  expect((await db.order.findUniqueOrThrow({ where: { id: carrier.id } })).discountCents).toBe(200);
  expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: couponCode } })).status).toBe('REDEEMED');
  await customerCancel(db, { viewToken: result.viewToken, pickupDate: '2026-12-10' }, now);
  expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: couponCode } })).status).toBe('AVAILABLE');
});
it('gift uses earliest date and that date capacity; failure leaves coupon available', async () => {
  const couponCode = await campaign('GIFT'); const body = { ...input(), couponCode, parts: input().parts.reverse() };
  await db.openDate.update({ where: { date: new Date('2026-12-08') }, data: { doughLimitG: 140 } });
  expect(await quoteDrawCoupon(db, body, now)).toMatchObject({ partDate: '2026-12-08', capacityAvailable: false });
  await expect(createCustomerOrder(db, body, now)).rejects.toMatchObject({ code: 'FULL', extra: { pickupDate: '2026-12-08' } });
  expect(await db.order.count()).toBe(0);
  expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: couponCode } })).status).toBe('AVAILABLE');
  await db.openDate.update({ where: { date: new Date('2026-12-08') }, data: { doughLimitG: 210 } });
  await createCustomerOrder(db, body, now);
  const gift = await db.orderItem.findFirstOrThrow({ where: { isGift: true }, include: { order: true } });
  expect(gift.order.pickupDate.toISOString().slice(0,10)).toBe('2026-12-08'); expect(gift.lineTotalCents).toBe(0);
});
it('issues one draw code under concurrent confirmations and moves it on partial cancellation', async () => {
  await campaign(); const result = await createCustomerOrder(db, input(), now);
  const rows = await db.order.findMany();
  await Promise.all(rows.map(p => adminChangeStatus(db, { orderId: p.id, to: 'CONFIRMED', expectedUpdatedAt: p.updatedAt.toISOString() }, now)));
  expect(await db.drawCode.count({ where: { source: 'ORDER' } })).toBe(1);
  const code = await db.drawCode.findFirstOrThrow({ where: { source: 'ORDER' } });
  const carrier = rows.find(p => p.id === code.orderId)!;
  await customerCancel(db, { viewToken: result.viewToken, pickupDate: carrier.pickupDate.toISOString().slice(0,10) }, now);
  const moved = await db.drawCode.findUniqueOrThrow({ where: { id: code.id } });
  expect(moved.orderId).not.toBe(carrier.id); expect(moved.usedAt).toBeNull();
  expect((await getCustomerOrderView(db, carrier.viewToken, now)).drawCode).toBe(code.code);
  await customerCancel(db, { viewToken: result.viewToken }, now);
  expect((await db.drawCode.findUniqueOrThrow({ where: { id: code.id } })).usedAt).not.toBeNull();
});
it('single day keeps null group and omits parts', async () => {
  const single = await createCustomerOrder(db, { pickupDate: '2026-12-08', items: [{ productId, qty: 1 }], fulfillment: 'PICKUP', wechatId: 'single' }, now);
  expect((await db.order.findUniqueOrThrow({ where: { id: single.id } })).groupId).toBeNull();
  expect((await getCustomerOrderView(db, single.viewToken, now)).parts).toBeUndefined();
});
it('D200 example: Tue two Basque and Thu four buns; full Thu leaves nothing written', async () => {
  const basque = await db.product.create({ data: { name: 'Basque', unitPriceCents: 600, bundleSize: 1, capacityMode: 'INDEPENDENT', dailyLimit: 2, leadDays: 1, saleMode: 'GROUP', batchYield: 6, groupMin: 4, pickupWeekdays: [2] } });
  await db.product.update({ where: { id: productId }, data: { pickupWeekdays: [4] } });
  const body = { ...input(), parts: [{ pickupDate: '2026-12-08', items: [{ productId: basque.id, qty: 2 }] }, { pickupDate: '2026-12-10', items: [{ productId, qty: 4 }] }] };
  await db.openDate.update({ where: { date: new Date('2026-12-10') }, data: { doughLimitG: 0 } });
  await expect(createCustomerOrder(db, body, now)).rejects.toMatchObject({ code: 'FULL', extra: { pickupDate: '2026-12-10' } });
  expect(await db.order.count()).toBe(0);
  await db.openDate.update({ where: { date: new Date('2026-12-10') }, data: { doughLimitG: 280 } });
  expect((await createCustomerOrder(db, body, now)).parts).toHaveLength(2);
});
it('each date independently reaches the free delivery threshold', async () => {
  await db.product.update({ where: { id: productId }, data: { unitPriceCents: 1300, bundlePriceCents: null } });
  const body = input(); body.parts[0].items[0].qty = 1;
  await createCustomerOrder(db, body, now);
  const rows = await db.order.findMany({ orderBy: { pickupDate: 'asc' } });
  expect(rows.map(p => p.deliveryFeeCents)).toEqual([500, 0]);
});
it('concurrent identical submissions return the same group and count one IP hit', async () => {
  const body = { ...input(), ipHash: 'hashed-test' };
  const results = await Promise.all([1,2,3].map(() => createCustomerOrder(db, body, now)));
  expect(new Set(results.map(r => r.id)).size).toBe(1);
  expect(results.filter(r => !r.replayed)).toHaveLength(1);
  expect(await db.rateLimitHit.count()).toBe(1); expect(await db.order.count()).toBe(2);
  await expect(createCustomerOrder(db, { ...body, wechatId: 'other' }, now)).rejects.toMatchObject({ code: 'VALIDATION' });
});
it('admin override applies only to its day, is audited, and coupons are rejected', async () => {
  await db.openDate.updateMany({ data: { doughLimitG: 0 } });
  const body = { ...input(), parts: input().parts.map(p => ({ ...p, override: true, reason: 'owner exception' })) };
  body.parts[1].override = false;
  await expect(createAdminOrder(db, body, now)).rejects.toMatchObject({ code: 'OVER_LIMIT', extra: { pickupDate: '2026-12-10' } });
  expect(await db.order.count()).toBe(0);
  body.parts[1].override = true;
  await createAdminOrder(db, body, now);
  expect(await db.auditLog.count({ where: { action: 'order.override' } })).toBe(2);
  await expect(createAdminOrder(db, { ...input(), couponCode: 'invalid-coupon' }, now)).rejects.toMatchObject({ code: 'VALIDATION' });
});
it('gift rejects a stock-only earliest part even with preorder food later', async () => {
  const couponCode = await campaign('GIFT');
  const lot = await db.stockLot.create({ data: { date: new Date('2026-12-08'), productId, qty: 5, sellUntil: new Date('2026-12-08T18:00Z') } });
  const body = input();
  const parts = body.parts.map((p,i) => ({ ...p, items: p.items.map(l => ({ ...l, ...(i === 0 ? { stockLotId: lot.id } : {}) })) }));
  await expect(createCustomerOrder(db, { ...body, parts, couponCode }, now)).rejects.toMatchObject({ code: 'VALIDATION', extra: { pickupDate: '2026-12-08' } });
  expect(await db.order.count()).toBe(0);
});
it('cancel-all skips a part beyond its own cutoff', async () => {
  const result = await createCustomerOrder(db, input(), now);
  await customerCancel(db, { viewToken: result.viewToken }, new Date('2026-12-08T12:00Z'));
  const rows = await db.order.findMany({ orderBy: { pickupDate: 'asc' } });
  expect(rows.map(p => p.status)).toEqual(['NEW', 'CANCELLED']);
});
it('a later day cutoff rolls back an earlier valid part', async () => {
  const longLead = await db.product.create({ data: { name: 'long lead', unitPriceCents: 600, bundleSize: 1, capacityMode: 'INDEPENDENT', dailyLimit: 24, leadDays: 10 } });
  const body = input(); body.parts[1].items = [{ productId: longLead.id, qty: 1 }];
  await expect(createCustomerOrder(db, body, now)).rejects.toMatchObject({ code: 'CUTOFF_PASSED', extra: { pickupDate: '2026-12-10' } });
  expect(await db.order.count()).toBe(0); expect(await db.auditLog.count()).toBe(0);
});

import { renderNotification } from '@/server/emails';
it('one new-order email lists both pickup dates and the group total', async () => {
  const result = await createCustomerOrder(db, input(), now);
  const notification = await db.notification.findUniqueOrThrow({ where: { id: result.notificationId! } });
  const previous = process.env.SITE_URL; process.env.SITE_URL = 'http://localhost:3111';
  try {
    const email = await renderNotification(db, notification, now);
    expect(email.text).toContain('12/8'); expect(email.text).toContain('12/10'); expect(email.subject).toContain('$19.96');
  } finally { if (previous === undefined) delete process.env.SITE_URL; else process.env.SITE_URL = previous; }
});
it('quote shortfall is measured on all parts before accepting a coupon', async () => {
  const couponCode = await campaign('COUPON', 1000);
  const body = { ...input(), couponCode };
  expect(await quoteDrawCoupon(db, body, now)).toMatchObject({ subtotalCents: 996, missingCents: 4, discountCents: 0 });
  await expect(createCustomerOrder(db, body, now)).rejects.toMatchObject({ code: 'VALIDATION' });
  expect(await db.order.count()).toBe(0);
});
it('per-part edits keep dates distinct so cancel-by-date remains unambiguous', async () => {
  const result = await createCustomerOrder(db, input(), now);
  const first = await db.order.findUniqueOrThrow({ where: { id: result.id } });
  await expect(adminEditOrder(db, { orderId: first.id, pickupDate: '2026-12-10', expectedUpdatedAt: first.updatedAt.toISOString() }, now)).rejects.toMatchObject({ code: 'VALIDATION' });
  expect((await db.order.findUniqueOrThrow({ where: { id: first.id } })).pickupDate).toEqual(first.pickupDate);
});

import { adminCorrectStatus } from '@/server/orderAdmin';
import { vi } from 'vitest';
it.each(['CANCELLED', 'REJECTED'] as const)('payment on a %s part affects only that part, even with no live siblings', async status => {
  const result = await createCustomerOrder(db, input(), now);
  const rows = await db.order.findMany({ orderBy: { pickupDate: 'asc' } });
  await adminSetPayment(db, { orderId: rows[0].id, paid: true, method: 'CASH', expectedUpdatedAt: rows[0].updatedAt.toISOString() }, now);
  await db.order.update({ where: { id: result.id }, data: { status } });
  let clicked = await db.order.findUniqueOrThrow({ where: { id: result.id } });
  expect(await adminSetPayment(db, { orderId: clicked.id, paid: false, expectedUpdatedAt: clicked.updatedAt.toISOString() }, now)).toMatchObject({ paid: false, paidMethod: null });
  expect(await db.order.findUniqueOrThrow({ where: { id: rows[1].id } })).toMatchObject({ paid: true, paidMethod: 'CASH' });
  await db.order.updateMany({ data: { status } });
  clicked = await db.order.findUniqueOrThrow({ where: { id: result.id } });
  expect(await adminSetPayment(db, { orderId: clicked.id, paid: true, method: 'CASH', expectedUpdatedAt: clicked.updatedAt.toISOString() }, now)).toMatchObject({ paid: true });
  expect(await db.auditLog.count({ where: { entityId: clicked.id, action: 'order.paid' } })).toBe(3);
});
it('audits payment fields copied when restoring a cancelled group part', async () => {
  const result = await createCustomerOrder(db, input(), now);
  await customerCancel(db, { viewToken: result.viewToken, pickupDate: '2026-12-08' }, now);
  const sibling = await db.order.findFirstOrThrow({ where: { status: 'NEW' } });
  await adminSetPayment(db, { orderId: sibling.id, paid: true, method: 'CASH', expectedUpdatedAt: sibling.updatedAt.toISOString() }, now);
  const cancelled = await db.order.findUniqueOrThrow({ where: { id: result.id } });
  await adminCorrectStatus(db, { orderId: cancelled.id, to: 'NEW', reason: 'restore part', expectedUpdatedAt: cancelled.updatedAt.toISOString() }, now);
  const audit = await db.auditLog.findFirstOrThrow({ where: { entityId: cancelled.id, action: 'order.status_correct' } });
  expect(audit.before).toMatchObject({ status: 'CANCELLED', paid: false, paidMethod: null, paidAt: null });
  expect(audit.after).toMatchObject({ status: 'NEW', paid: true, paidMethod: 'CASH', paidAt: now.toISOString() });
});
it.each(['NEW', 'CONTACTED', 'CONFIRMED'] as const)('cancel-all returns cutoff passed for expired %s parts', async status => {
  const result = await createCustomerOrder(db, input(), now);
  await db.order.updateMany({ data: { status } });
  await expect(customerCancel(db, { viewToken: result.viewToken }, new Date('2026-12-10T12:00Z'))).rejects.toMatchObject({ code: 'CUTOFF_PASSED' });
  expect(await db.order.count({ where: { status } })).toBe(2);
});
it('group view uses the first cancellable deadline and sums live pickup coins', async () => {
  const result = await createCustomerOrder(db, input(), now);
  let view = await getCustomerOrderView(db, result.viewToken, now);
  expect(view.coinsOnPickup).toBe(80);
  await customerCancel(db, { viewToken: result.viewToken, pickupDate: '2026-12-08' }, now);
  view = await getCustomerOrderView(db, result.viewToken, now);
  expect(view.cancelDeadlineLabel).toBe(view.parts![1].cancelDeadlineLabel);
  expect(view.cancelDeadlineLabel).not.toBeNull();
  expect(view.coinsOnPickup).toBe(40);
  await customerCancel(db, { viewToken: result.viewToken }, now);
  expect(await getCustomerOrderView(db, result.viewToken, now)).toMatchObject({ coinsOnPickup: 0, canCancel: false, cancelDeadlineLabel: null });
});
it('single-day customer reads do not open an interactive transaction', async () => {
  const result = await createCustomerOrder(db, { pickupDate: '2026-12-08', items: [{ productId, qty: 1 }], fulfillment: 'PICKUP', wechatId: 'single' }, now);
  const transaction = vi.spyOn(db, '$transaction');
  try { await getCustomerOrderView(db, result.viewToken, now); expect(transaction).not.toHaveBeenCalled(); }
  finally { transaction.mockRestore(); }
});
it('cancel-all queues one email containing exactly the cancelled parts and retries enqueue nothing', async () => {
  const result = await createCustomerOrder(db, input(), now);
  const cancelled = await customerCancel(db, { viewToken: result.viewToken }, now);
  const notifications = await db.notification.findMany({ where: { kind: 'CUSTOMER_CANCELLED' } });
  expect(notifications).toHaveLength(1);
  expect(cancelled.notificationId).toBe(notifications[0].id);
  const email = await renderNotification(db, notifications[0], now);
  expect(email.text).toContain('12/8'); expect(email.text).toContain('12/10');
  expect(await customerCancel(db, { viewToken: result.viewToken }, now)).toMatchObject({ alreadyCancelled: true, notificationId: null });
  expect(await db.notification.count({ where: { kind: 'CUSTOMER_CANCELLED' } })).toBe(1);
});
it('cancel-all email excludes the part retained past cutoff', async () => {
  const result = await createCustomerOrder(db, input(), now);
  const later = new Date('2026-12-08T12:00Z');
  const cancelled = await customerCancel(db, { viewToken: result.viewToken }, later);
  const notification = await db.notification.findUniqueOrThrow({ where: { id: cancelled.notificationId! } });
  const email = await renderNotification(db, notification, later);
  expect(email.subject).toContain('12/10'); expect(email.subject).not.toContain('12/8');
  expect(notification.payload).toMatchObject({ orderIds: [expect.any(String)] });
});
it('group deadline skips a live part whose cutoff has passed', async () => {
  const result = await createCustomerOrder(db, input(), now);
  const view = await getCustomerOrderView(db, result.viewToken, new Date('2026-12-08T12:00Z'));
  expect(view.parts![0].cancelDeadlineLabel).toBeNull();
  expect(view.cancelDeadlineLabel).toBe(view.parts![1].cancelDeadlineLabel);
  expect(view.cancelDeadlineLabel).not.toBeNull();
  expect(view.coinsOnPickup).toBe(80);
});
