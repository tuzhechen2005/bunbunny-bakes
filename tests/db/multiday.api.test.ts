import { randomUUID } from 'node:crypto';
import { beforeEach, afterEach, afterAll, it, expect, vi } from 'vitest';
vi.mock('next/server', async original => ({ ...await original<typeof import('next/server')>(), connection: async () => {} }));
let cookieToken: string | undefined;
vi.mock('next/headers', () => ({ cookies: async () => ({ get: (name: string) => name === 'bb_session' && cookieToken ? { name, value: cookieToken } : undefined }) }));
vi.mock('@/server/outboxSend', () => ({ sendAfterResponse: vi.fn() }));
import { POST as create } from '@/app/api/orders/route';
import { POST as availability } from '@/app/api/availability/route';
import { POST as cancel } from '@/app/api/o/[token]/cancel/route';
import { GET as view } from '@/app/api/o/[token]/route';
import { POST as adminCreate } from '@/app/api/admin/orders/route';
import { createSession, hashPassword } from '@/server/auth';
import { prisma } from '@/server/db';
import { db, resetDb, createSettings, createDefaultProducts, createOpenDate } from './helpers';
import { jsonRequest, getRequest, tokenParams } from './api.helpers';
let productId: string;
beforeEach(async () => {
  vi.stubEnv('IP_HASH_SECRET', 'test-only');
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(new Date('2026-12-01T12:00Z'));
  await resetDb(); await createSettings({ orderingEnabled: true }); productId = (await createDefaultProducts()).redBean;
  await createOpenDate('2026-12-08'); await createOpenDate('2026-12-10');
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(async () => { await db.$disconnect(); await prisma.$disconnect(); });
function body() { return { parts: ['2026-12-10','2026-12-08'].map(pickupDate => ({ pickupDate, items: [{ productId, qty: 2 }] })), fulfillment: 'DELIVERY', wechatId: 'route', idempotencyKey: randomUUID(), website: '' }; }
it('public create/replay/view/cancel use the grouped contract', async () => {
  const request = body(); const response = await create(jsonRequest('/api/orders', request));
  expect(response.status).toBe(201); const result = await response.json();
  expect(result.parts).toEqual([{ pickupDate: '2026-12-08', orderNo: '1208-001' }, { pickupDate: '2026-12-10', orderNo: '1210-001' }]);
  expect(result.orderNo).toBe('1208-001'); expect(result.url).toBe(`/o/${result.viewToken}`);
  expect((await create(jsonRequest('/api/orders', request))).status).toBe(200);
  const viewed = await view(getRequest(result.url), tokenParams(result.viewToken));
  const grouped = await viewed.json(); expect(grouped.parts).toHaveLength(2); expect(grouped.totalCents).toBe(1996); expect(grouped.paid).toBeUndefined();
  expect((await cancel(jsonRequest('/api/o/cancel', { pickupDate: '2026-12-10' }), tokenParams(result.viewToken))).status).toBe(200);
  expect(await db.order.count({ where: { status: 'CANCELLED' } })).toBe(1);
});
it('availability prices both selected dates independently', async () => {
  const response = await availability(jsonRequest('/api/availability', body()));
  expect(response.status).toBe(200); const result = await response.json();
  expect(result.parts).toHaveLength(2); expect(result.pricing).toMatchObject({ subtotalCents: 996, deliveryFeeCents: 1000, totalCents: 1996 });
});
it('rejects duplicate dates, too many parts, empty carts, and honeypot without writes', async () => {
  const b = body();
  for (const invalid of [{ ...b, parts: [b.parts[0], b.parts[0]] }, { ...b, parts: [] }, { ...b, parts: [b.parts[0], { ...b.parts[1], items: [] }] }, { ...b, parts: Array(5).fill(b.parts[0]) }, { ...b, website: 'spam' }]) {
    expect((await create(jsonRequest('/api/orders', invalid))).status).toBe(422);
  }
  expect(await db.order.count()).toBe(0);
});
it('returns the original per-day failure code and pickupDate', async () => {
  await db.openDate.update({ where: { date: new Date('2026-12-10') }, data: { doughLimitG: 0 } });
  const response = await create(jsonRequest('/api/orders', body()));
  expect(response.status).toBe(409); expect(await response.json()).toMatchObject({ error: 'FULL', pickupDate: '2026-12-10' });
  expect(await db.order.count()).toBe(0);
});

it('admin endpoint returns group links and supports idempotent retry', async () => {
  const user = await db.adminUser.create({ data: { username: 'owner', passwordHash: await hashPassword('test-only-password') } });
  cookieToken = (await createSession(db, user.id, new Date())).token;
  vi.stubEnv('SITE_URL', 'http://localhost:3111');
  const request = body();
  const response = await adminCreate(jsonRequest('/api/admin/orders', request, { origin: 'http://localhost:3111' }));
  expect(response.status).toBe(201);
  const result = await response.json(); expect(result.parts).toHaveLength(2); expect(result.url).toBe(`/o/${result.viewToken}`);
  expect(result.viewUrl).toBe(`http://localhost:3111${result.url}`);
  expect((await adminCreate(jsonRequest('/api/admin/orders', request, { origin: 'http://localhost:3111' }))).status).toBe(200);
});

import { generateDrawCodes } from '@/server/drawAdmin';
import { spinDraw } from '@/server/draw';
it('availability accepts a group coupon and reports its carrying date', async () => {
  const now = new Date();
  await db.drawCampaign.create({ data: { id: 1, enabled: true, startAt: new Date('2026-11-29T00:00Z'), endAt: new Date('2026-12-07T05:59Z'), couponEndAt: new Date('2026-12-14T05:59Z') } });
  await db.drawPrize.create({ data: { label: 'test', kind: 'COUPON', amountCents: 200, thresholdCents: 800, weight: 1, sort: 0 } });
  const { codes } = await generateDrawCodes(db, { count: 1 }, now);
  const couponCode = (await spinDraw(db, { code: codes[0], wechatId: 'route' }, now)).coupon.code;
  const response = await availability(jsonRequest('/api/availability', { ...body(), couponCode }));
  expect(response.status).toBe(200); const result = await response.json();
  expect(result.couponPreview).toMatchObject({ valid: true, missingCents: 0, partDate: '2026-12-08', subtotalCents: 996, discountCents: 200 });
  expect(result.pricing.totalCents).toBe(1796);
  expect(result.parts.find((p: { pickupDate: string }) => p.pickupDate === '2026-12-08').pricing.discountCents).toBe(200);
});

import { sendAfterResponse } from '@/server/outboxSend';
it('empty-body group cancellation schedules its one combined notification after the response', async () => {
  const result = await (await create(jsonRequest('/api/orders', body()))).json();
  vi.mocked(sendAfterResponse).mockClear();
  const response = await cancel(new Request('http://localhost/api/o/cancel', { method: 'POST', headers: { 'content-type': 'application/json' } }), tokenParams(result.viewToken));
  expect(response.status).toBe(200);
  const notifications = await db.notification.findMany({ where: { kind: 'CUSTOMER_CANCELLED' } });
  expect(notifications).toHaveLength(1);
  expect(sendAfterResponse).toHaveBeenCalledExactlyOnceWith(prisma, notifications[0].id, new Date());
});
it('empty-body cancellation reports cutoff passed when all pending parts have expired', async () => {
  const result = await (await create(jsonRequest('/api/orders', body()))).json();
  vi.setSystemTime(new Date('2026-12-10T12:00Z'));
  const response = await cancel(new Request('http://localhost/api/o/cancel', { method: 'POST', headers: { 'content-type': 'application/json' } }), tokenParams(result.viewToken));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: 'CUTOFF_PASSED' });
});
