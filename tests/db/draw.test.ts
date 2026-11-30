import { beforeEach, afterAll, describe, it, expect } from 'vitest';
import { db, resetDb, createSettings, createDefaultProducts, createOpenDate } from './helpers';
import { generateDrawCodes } from '@/server/drawAdmin';
import { spinDraw, lookupCoupons } from '@/server/draw';
import { createCustomerOrder, createAdminOrder } from '@/server/orders';
import { customerCancel, adminChangeStatus, adminCorrectStatus, adminEditOrder } from '@/server/orderAdmin';
const now = new Date('2026-11-29T18:00:00Z');
let productId: string;
beforeEach(async () => {
    await resetDb();
    await createSettings({ orderingEnabled: true });
    productId = (await createDefaultProducts()).redBean;
    await createOpenDate('2026-12-03');
    await createOpenDate('2026-12-04');
    await db.drawCampaign.create({ data: { id: 1, enabled: true, startAt: new Date('2026-11-29T00:00Z'), endAt: new Date('2026-12-07T05:59:59.999Z'), couponEndAt: new Date('2026-12-14T05:59:59.999Z') } });
    await db.drawPrize.create({ data: { label: 'discount', kind: 'COUPON', weight: 1, sort: 0, amountCents: 200 } });
});
afterAll(() => db.$disconnect());
async function win(wechatId = 'wx') { const { codes } = await generateDrawCodes(db, { count: 1 }, now); return (await spinDraw(db, { code: codes[0], wechatId }, now)).coupon.code; }
function order(couponCode: string, date = '2026-12-03', wechatId = 'wx') { return createCustomerOrder(db, { items: [{ productId, qty: 4 }], pickupDate: date, fulfillment: 'PICKUP', wechatId, couponCode }, now); }
describe('draw transactions', () => {
    it('concurrent cap=1 never over-awards', async () => { await db.drawPrize.updateMany({ data: { cap: 1 } }); const { codes } = await generateDrawCodes(db, { count: 6 }, now); const results = await Promise.allSettled(codes.map(code => spinDraw(db, { code, wechatId: 'wx' }, now))); expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect((await db.drawPrize.findFirstOrThrow()).awarded).toBe(1); expect(await db.drawCode.count({ where: { usedAt: { not: null } } })).toBe(1); });
    it('one code concurrent spin succeeds exactly once', async () => { const { codes } = await generateDrawCodes(db, { count: 1 }, now); const results = await Promise.allSettled([1, 2].map(() => spinDraw(db, { code: codes[0], wechatId: 'wx' }, now))); expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); });
    it('one coupon across concurrent dates redeems exactly once', async () => { const c = await win(); const result = await Promise.allSettled([order(c), order(c, '2026-12-04')]); expect(result.filter(r => r.status === 'fulfilled')).toHaveLength(1); expect(await db.order.count()).toBe(1); });
    it('wrong identity rejected and lookup never lists by identity alone', async () => { const c = await win('  WX '); await expect(order(c, '2026-12-03', 'other')).rejects.toMatchObject({ code: 'VALIDATION' }); expect(await lookupCoupons(db, { codes: [c], wechatId: 'other' }, now)).toEqual([]); expect(await lookupCoupons(db, { codes: [c], wechatId: 'wx' }, now)).toHaveLength(1); });
    it('expired coupon and pickup after end rejected', async () => { const c = await win(); await createOpenDate('2026-12-14'); await expect(order(c, '2026-12-14')).rejects.toMatchObject({ code: 'VALIDATION' }); await db.drawCoupon.updateMany({ data: { expiresAt: new Date(+now - 1) } }); await expect(order(c)).rejects.toMatchObject({ code: 'VALIDATION' }); });
    it('gift consumes capacity and stays zero priced alongside paid same product', async () => { await db.drawPrize.updateMany({ data: { kind: 'GIFT', amountCents: 0, productId, qty: 1 } }); const c = await win(); await db.openDate.updateMany({ data: { doughLimitG: 280 } }); await expect(order(c)).rejects.toMatchObject({ code: 'FULL' }); expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: c } })).status).toBe('AVAILABLE'); await db.openDate.updateMany({ data: { doughLimitG: 350 } }); const o = await order(c); const stored = await db.order.findUniqueOrThrow({ where: { id: o.id }, include: { items: true } }); expect(stored.items).toHaveLength(2); expect(stored.items.find(i => i.isGift)?.lineTotalCents).toBe(0); expect(stored.subtotalCents).toBe(899); });
    it('cancel returns coupon; restoring reclaims it', async () => { const c = await win(); const o = await order(c); await customerCancel(db, { viewToken: o.viewToken }, now); expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: c } })).status).toBe('AVAILABLE'); const cancelled = await db.order.findUniqueOrThrow({ where: { id: o.id } }); await adminCorrectStatus(db, { orderId: o.id, to: 'CONFIRMED', reason: 'restore', expectedUpdatedAt: cancelled.updatedAt.toISOString() }, now); expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: c } })).status).toBe('REDEEMED'); });
    it('owner code limit is permanent, same coupon may be reused after cancellation', async () => { const c = await win(), c2 = await win(); const o = await order(c); await customerCancel(db, { viewToken: o.viewToken }, now); await expect(order(c2, '2026-12-04')).rejects.toMatchObject({ code: 'VALIDATION' }); await expect(order(c, '2026-12-04')).resolves.toHaveProperty('id'); });
    it('CONFIRMED issues once across correction and later status', async () => { const o = await createCustomerOrder(db, { items: [{ productId, qty: 1 }], pickupDate: '2026-12-03', fulfillment: 'PICKUP', wechatId: 'wx' }, now); let row = await db.order.findUniqueOrThrow({ where: { id: o.id } }); await adminChangeStatus(db, { orderId: o.id, to: 'CONFIRMED', expectedUpdatedAt: row.updatedAt.toISOString() }, now); row = await db.order.findUniqueOrThrow({ where: { id: o.id } }); await adminChangeStatus(db, { orderId: o.id, to: 'BAKING', expectedUpdatedAt: row.updatedAt.toISOString() }, now); expect(await db.drawCode.count({ where: { orderId: o.id } })).toBe(1); });
    it('edit below threshold returns coupon with audit and removes discount', async () => { await db.drawPrize.updateMany({ data: { thresholdCents: 800 } }); const c = await win(), o = await order(c); const row = await db.order.findUniqueOrThrow({ where: { id: o.id } }); await adminEditOrder(db, { orderId: o.id, items: [{ productId, qty: 1 }], expectedUpdatedAt: row.updatedAt.toISOString() }, now); const edited = await db.order.findUniqueOrThrow({ where: { id: o.id } }); expect(edited.discountCents).toBe(0); expect(edited.totalCents).toBe(249); expect(edited.couponId).toBeNull(); expect(await db.auditLog.count({ where: { action: 'order.coupon.remove' } })).toBe(1); });
});
describe('draw lifecycle edges', () => {
    it('disabled and outside campaign reject without consuming code', async () => { const { codes } = await generateDrawCodes(db, { count: 1 }, now); await db.drawCampaign.update({ where: { id: 1 }, data: { enabled: false } }); await expect(spinDraw(db, { code: codes[0], wechatId: 'wx' }, now)).rejects.toMatchObject({ code: 'VALIDATION' }); await db.drawCampaign.update({ where: { id: 1 }, data: { enabled: true } }); await expect(spinDraw(db, { code: codes[0], wechatId: 'wx' }, new Date('2026-12-08'))).rejects.toMatchObject({ code: 'VALIDATION' }); expect((await db.drawCode.findFirstOrThrow()).usedAt).toBeNull(); });
    it('two owner coupons concurrently share one identity claim', async () => { const a = await win(), b = await win(); const results = await Promise.allSettled([order(a), order(b, '2026-12-04')]); expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1); });
    it('order earned coupons bypass owner identity limit', async () => { await order(await win()); for (let i = 0; i < 2; i++) {
        const base = await createCustomerOrder(db, { items: [{ productId, qty: 1 }], pickupDate: '2026-12-03', fulfillment: 'PICKUP', wechatId: `issuer${i}` }, now);
        const row = await db.order.findUniqueOrThrow({ where: { id: base.id } });
        await adminChangeStatus(db, { orderId: base.id, to: 'CONFIRMED', expectedUpdatedAt: row.updatedAt.toISOString() }, now);
        const code = await db.drawCode.findUniqueOrThrow({ where: { orderId: base.id } });
        const won = await spinDraw(db, { code: code.code, wechatId: 'wx' }, now);
        await order(won.coupon.code, '2026-12-04');
    } expect(await db.drawCoupon.count({ where: { status: 'REDEEMED' } })).toBe(3); });
    it('gift threshold excludes its own price; selected flavour consumes flavour cap', async () => { const flavor = await db.productFlavor.create({ data: { productId, name: 'gift flavor', priceCents: 249, sort: 0, active: true, dailyLimit: 0 } }); await db.drawPrize.updateMany({ data: { kind: 'GIFT', amountCents: 0, thresholdCents: 2000, productId, qty: 6 } }); const c = await win(); const input = { items: [{ productId, flavorId: flavor.id, qty: 4 }], pickupDate: '2026-12-03', fulfillment: 'PICKUP' as const, wechatId: 'wx', couponCode: c, giftFlavorId: flavor.id }; await db.productFlavor.update({ where: { id: flavor.id }, data: { dailyLimit: null } }); await expect(createCustomerOrder(db, input, now)).rejects.toMatchObject({ code: 'VALIDATION' }); await db.drawCoupon.updateMany({ data: { thresholdCents: 0 } }); await db.productFlavor.update({ where: { id: flavor.id }, data: { dailyLimit: 4 } }); await expect(createCustomerOrder(db, input, now)).rejects.toMatchObject({ code: 'FLAVOR_FULL' }); });
    it('restoring cannot take a coupon now used by another order', async () => { const c = await win(), first = await order(c); await customerCancel(db, { viewToken: first.viewToken }, now); const second = await order(c, '2026-12-04'); const row = await db.order.findUniqueOrThrow({ where: { id: first.id } }); await adminCorrectStatus(db, { orderId: first.id, to: 'CONFIRMED', reason: 'restore', expectedUpdatedAt: row.updatedAt.toISOString() }, now); expect((await db.order.findUniqueOrThrow({ where: { id: first.id } })).discountCents).toBe(0); expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: c } })).redeemedOrderId).toBe(second.id); });
    it('identity edit removes gift and returns coupon', async () => { await db.drawPrize.updateMany({ data: { kind: 'GIFT', amountCents: 0, productId, qty: 1 } }); const c = await win(), o = await order(c); const row = await db.order.findUniqueOrThrow({ where: { id: o.id } }); await adminEditOrder(db, { orderId: o.id, wechatId: 'other', expectedUpdatedAt: row.updatedAt.toISOString() }, now); expect(await db.orderItem.count({ where: { orderId: o.id, isGift: true } })).toBe(0); expect((await db.drawCoupon.findUniqueOrThrow({ where: { code: c } })).status).toBe('AVAILABLE'); });
});

import { quoteDrawCoupon } from '@/server/drawQuote';
import { rateLimitDraw, publicDraw } from '@/server/draw';
import { voidDrawCoupon, saveDrawPrize } from '@/server/drawAdmin';
describe('draw API service contracts',()=>{
 it('quote reports shortfall without redemption and preserves pre-discount delivery fee',async()=>{
  await db.drawPrize.updateMany({data:{thresholdCents:1000}});const c=await win();
  const result=await quoteDrawCoupon(db,{couponCode:c,wechatId:'wx',pickupDate:'2026-12-03',fulfillment:'DELIVERY',items:[{productId,qty:4}]},now);
  expect(result.missingCents).toBe(101);expect(result.discountCents).toBe(0);expect(result.deliveryFeeCents).toBe(500);expect((await db.drawCoupon.findUniqueOrThrow({where:{code:c}})).status).toBe('AVAILABLE');
 });
 it('public wheel omits internal counters and prize edits preserve awarded terms',async()=>{
  const c=await win(),p=await db.drawPrize.findFirstOrThrow();
  await saveDrawPrize(db,p.id,{...p,amountCents:400},now);
  expect((await db.drawCoupon.findUniqueOrThrow({where:{code:c}})).amountCents).toBe(200);
  const view=await publicDraw(db,now);expect(Object.keys(view.prizes[0]).sort()).toEqual(['kind','label','slot']);
 });
 it('manual void is audited, prevents redemption, and cannot change a redeemed order',async()=>{
  const c=await win(),coupon=await db.drawCoupon.findUniqueOrThrow({where:{code:c}});await voidDrawCoupon(db,coupon.id,now);
  await expect(order(c)).rejects.toMatchObject({code:'VALIDATION'});expect(await db.auditLog.count({where:{action:'draw.coupon.void'}})).toBe(1);
  const c2=await win();await order(c2);const redeemed=await db.drawCoupon.findUniqueOrThrow({where:{code:c2}});await expect(voidDrawCoupon(db,redeemed.id,now)).rejects.toMatchObject({code:'VALIDATION'});
 });
 it('rate limits attempts in a committed hashed-IP bucket',async()=>{
  for(let i=0;i<10;i++)await rateLimitDraw(db,'test-hash',now);
  await expect(rateLimitDraw(db,'test-hash',now)).rejects.toMatchObject({code:'RATE_LIMITED'});
  expect(await db.rateLimitHit.count({where:{key:'draw:spin:test-hash'}})).toBe(10);
 });
});

it('restoring a cancelled gift order checks current whole-day capacity before reclaiming',async()=>{
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});
 const c=await win(),o=await order(c);await customerCancel(db,{viewToken:o.viewToken},now);
 await db.openDate.updateMany({data:{doughLimitG:350}});
 await createCustomerOrder(db,{items:[{productId,qty:1}],pickupDate:'2026-12-03',fulfillment:'PICKUP',wechatId:'another'},now);
 const row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await expect(adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now)).rejects.toMatchObject({code:'OVER_LIMIT'});
 expect((await db.drawCoupon.findUniqueOrThrow({where:{code:c}})).status).toBe('AVAILABLE');
 expect((await db.order.findUniqueOrThrow({where:{id:o.id}})).status).toBe('CANCELLED');
});

it('a gift remains preorder food and cannot bypass the same-day stock-only rule',async()=>{
 await createOpenDate('2026-11-29');
 await db.product.update({where:{id:productId},data:{leadDays:0}});
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});
 const c=await win();
 const lot=await db.stockLot.create({data:{date:new Date('2026-11-29T00:00:00Z'),productId,qty:4,sellUntil:new Date('2026-11-30T00:00:00Z')}});
 await expect(createCustomerOrder(db,{items:[{productId,stockLotId:lot.id,qty:1}],pickupDate:'2026-11-29',fulfillment:'PICKUP',wechatId:'wx',couponCode:c},now)).rejects.toMatchObject({code:'CUTOFF_PASSED'});
 expect((await db.drawCoupon.findUniqueOrThrow({where:{code:c}})).status).toBe('AVAILABLE');
});

// Review regressions: preserve historical benefits, revoke earned rewards, and isolate limits.
it.each(['COUPON', 'GIFT'])('expired redeemed %s survives a metadata edit, including voided flag', async kind => {
 if(kind==='GIFT') await db.drawPrize.updateMany({data:{kind,amountCents:0,productId,qty:1}});
 const c=await win(),o=await order(c);
 await db.drawCoupon.updateMany({data:{voided:true}});
 const before=await db.order.findUniqueOrThrow({where:{id:o.id},include:{items:true}});
 await adminEditOrder(db,{orderId:o.id,note:'updated',expectedUpdatedAt:before.updatedAt.toISOString()},new Date('2026-12-15'));
 const after=await db.order.findUniqueOrThrow({where:{id:o.id},include:{items:true}});
 expect(after.couponId).toBe(before.couponId);expect(after.discountCents).toBe(before.discountCents);
 expect(after.items.filter(i=>i.isGift)).toEqual(before.items.filter(i=>i.isGift));
});
it.each(['CANCELLED','REJECTED'] as const)('editing %s retains coupon snapshots until restore',async status=>{
 const c=await win(),o=await order(c);let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:status,reason:'cancel',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminEditOrder(db,{orderId:o.id,note:'keep history',expectedUpdatedAt:row.updatedAt.toISOString()},new Date('2026-12-15'));
 const edited=await db.order.findUniqueOrThrow({where:{id:o.id}});expect(edited.couponId).toBe(row.couponId);expect(edited.discountCents).toBe(200);
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:edited.updatedAt.toISOString()},new Date('2026-12-15'));
 expect((await db.order.findUniqueOrThrow({where:{id:o.id}})).couponId).toBeNull();
});
it('metadata edit of gift order does not recheck a reduced capacity limit',async()=>{
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});const o=await order(await win());
 await db.openDate.updateMany({data:{doughLimitG:0}});const row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await expect(adminEditOrder(db,{orderId:o.id,note:'note only',expectedUpdatedAt:row.updatedAt.toISOString()},now)).resolves.toBeDefined();
 const edited=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await expect(adminEditOrder(db,{orderId:o.id,items:[{productId,qty:5}],expectedUpdatedAt:edited.updatedAt.toISOString()},now)).rejects.toMatchObject({code:'OVER_LIMIT'});
});
it('FULL suggestion includes the gift and skips dates that only fit paid food',async()=>{
 await db.setting.update({where:{id:1},data:{maxQtyPerItem:4}});
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});
 await db.openDate.updateMany({data:{doughLimitG:280}});await createOpenDate('2026-12-05');
 await expect(order(await win())).rejects.toMatchObject({code:'FULL',extra:{suggestion:'2026-12-05'}});
});
it.each(['customer','admin','reject','correction'])('cancellation via %s permanently disables an unspun earned code',async mode=>{
 const o=await order(await win());let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:'CONFIRMED',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 const code=await db.drawCode.findUniqueOrThrow({where:{orderId:o.id}});row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 if(mode==='customer') await customerCancel(db,{viewToken:o.viewToken},now);
 else if(mode==='correction'||mode==='reject') await adminCorrectStatus(db,{orderId:o.id,to:mode==='reject'?'REJECTED':'CANCELLED',reason:'cancel',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 else await adminChangeStatus(db,{orderId:o.id,to:'CANCELLED',reason:'cancel',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 await expect(spinDraw(db,{code:code.code,wechatId:'wx'},now)).rejects.toMatchObject({code:'VALIDATION'});
 expect(await db.auditLog.count({where:{action:'draw.code.revoke'}})).toBe(1);
});
it('cancelling an issuer voids its AVAILABLE win with audit; restore never revives it',async()=>{
 const o=await order(await win());let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:'CONFIRMED',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 const code=await db.drawCode.findUniqueOrThrow({where:{orderId:o.id}});const won=await spinDraw(db,{code:code.code,wechatId:'wx'},now);
 await customerCancel(db,{viewToken:o.viewToken},now);row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await db.drawCoupon.findUniqueOrThrow({where:{code:won.coupon.code}})).toMatchObject({voided:true,status:'EXPIRED'});
 expect(await db.auditLog.count({where:{action:'draw.coupon.void'}})).toBe(1);
});
it('corrections and later statuses cannot issue codes; inactive confirmations cannot either',async()=>{
 const o=await order(await win());let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'correct',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:'BAKING',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await db.drawCode.count({where:{orderId:o.id}})).toBe(0);
 await db.drawCampaign.update({where:{id:1},data:{enabled:false}});
 const b=await createCustomerOrder(db,{items:[{productId,qty:1}],pickupDate:'2026-12-04',fulfillment:'PICKUP',wechatId:'other'},now);row=await db.order.findUniqueOrThrow({where:{id:b.id}});
 await adminChangeStatus(db,{orderId:b.id,to:'CONFIRMED',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await db.drawCode.count({where:{orderId:b.id}})).toBe(0);
});
it('GROUP gift configuration only accepts whole cakes',async()=>{
 await db.product.update({where:{id:productId},data:{saleMode:'GROUP',batchYield:6,groupMin:4,capacityMode:'INDEPENDENT',dailyLimit:10,doughG:null}});
 const p=await db.drawPrize.findFirstOrThrow();
 await expect(saveDrawPrize(db,p.id,{...p,kind:'GIFT',amountCents:0,productId,qty:1},now)).rejects.toMatchObject({code:'VALIDATION'});
 await expect(saveDrawPrize(db,p.id,{...p,kind:'GIFT',amountCents:0,productId,qty:6},now)).resolves.toMatchObject({qty:6});
});
it('gift cannot be redeemed on a stock-only paid cart',async()=>{
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});const c=await win();
 const lot=await db.stockLot.create({data:{date:new Date('2026-12-03'),productId,qty:4,sellUntil:new Date('2026-12-04')}});
 await expect(createCustomerOrder(db,{items:[{productId,stockLotId:lot.id,qty:1}],pickupDate:'2026-12-03',fulfillment:'PICKUP',wechatId:'wx',couponCode:c},now)).rejects.toMatchObject({code:'VALIDATION'});
});

it('spin, lookup, quote and availability have independent rate buckets',async()=>{
 for(let i=0;i<10;i++) await rateLimitDraw(db,'same-ip',now,'spin');
 await expect(rateLimitDraw(db,'same-ip',now,'spin')).rejects.toMatchObject({code:'RATE_LIMITED'});
 for(const bucket of ['lookup','quote','availability'] as const) {
   const limit=bucket==='lookup'?60:120;
   for(let i=0;i<limit;i++) await rateLimitDraw(db,'same-ip',now,bucket);
   await expect(rateLimitDraw(db,'same-ip',now,bucket)).rejects.toMatchObject({code:'RATE_LIMITED'});
 }
});

it.each(['CANCELLED','REJECTED'] as const)('editing %s gift order preserves its gift row',async status=>{
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});const o=await order(await win());
 let row=await db.order.findUniqueOrThrow({where:{id:o.id},include:{items:true}});
 await adminChangeStatus(db,{orderId:o.id,to:status,reason:'cancel',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id},include:{items:true}});
 await adminEditOrder(db,{orderId:o.id,items:[{productId,qty:2}],expectedUpdatedAt:row.updatedAt.toISOString()},new Date('2026-12-15'));
 const edited=await db.order.findUniqueOrThrow({where:{id:o.id},include:{items:true}});
 expect(edited.couponId).toBe(row.couponId);expect(edited.items.filter(i=>i.isGift)).toEqual(row.items.filter(i=>i.isGift));
});
it('GROUP gift redemption rechecks whole cakes even for existing coupon snapshots',async()=>{
 await db.drawPrize.updateMany({data:{kind:'GIFT',amountCents:0,productId,qty:1}});const c=await win();
 await db.product.update({where:{id:productId},data:{saleMode:'GROUP',batchYield:6,groupMin:4,capacityMode:'INDEPENDENT',dailyLimit:10,doughG:null}});
 await expect(order(c)).rejects.toMatchObject({code:'VALIDATION'});
 await db.drawCoupon.updateMany({data:{qty:6}});
 await expect(order(c)).resolves.toHaveProperty('id');
});

it('admin creation does not issue a code even when created CONFIRMED',async()=>{
 const o=await createAdminOrder(db,{items:[{productId,qty:1}],pickupDate:'2026-12-03',fulfillment:'PICKUP',wechatId:'admin'},now);
 expect(await db.drawCode.count({where:{orderId:o.id}})).toBe(0);
});
it('confirmation outside the campaign window issues no code',async()=>{
 const o=await order(await win());const row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:'CONFIRMED',expectedUpdatedAt:row.updatedAt.toISOString()},new Date('2026-12-08'));
 expect(await db.drawCode.count({where:{orderId:o.id}})).toBe(0);
});

import { getCustomerOrderView } from '@/server/orderView';
it.each(['CANCELLED', 'REJECTED'] as const)('editing %s caps discount and restore recomputes from coupon', async status => {
 await db.drawPrize.updateMany({data:{amountCents:700}});
 const o=await order(await win());
 let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:status,reason:'cancel',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminEditOrder(db,{orderId:o.id,items:[{productId,qty:1}],expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 expect(row).toMatchObject({subtotalCents:249,discountCents:249,totalCents:0});
 await adminEditOrder(db,{orderId:o.id,items:[{productId,qty:4}],expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 expect(row.discountCents).toBe(249);
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await db.order.findUniqueOrThrow({where:{id:o.id}})).toMatchObject({subtotalCents:899,discountCents:700,totalCents:199});
});
it.each(['CANCELLED', 'REJECTED'] as const)('restoring edited %s order rechecks coupon threshold', async status => {
 await db.drawPrize.updateMany({data:{amountCents:700,thresholdCents:800}});
 const o=await order(await win());
 let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:status,reason:'cancel',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminEditOrder(db,{orderId:o.id,items:[{productId,qty:1}],expectedUpdatedAt:row.updatedAt.toISOString()},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await db.order.findUniqueOrThrow({where:{id:o.id}})).toMatchObject({couponId:null,discountCents:0,totalCents:249});
});
it.each(['CANCELLED', 'REJECTED'] as const)('returning a win from a %s issuer voids it even after issuer restoration', async status => {
 const issuer=await order(await win());
 let row=await db.order.findUniqueOrThrow({where:{id:issuer.id}});
 await adminChangeStatus(db,{orderId:issuer.id,to:'CONFIRMED',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 const code=await db.drawCode.findUniqueOrThrow({where:{orderId:issuer.id}});
 expect(await getCustomerOrderView(db,issuer.viewToken,now)).toMatchObject({drawState:'NEW',drawUsed:false});
 const won=await spinDraw(db,{code:code.code,wechatId:'wx'},now);
 expect(await getCustomerOrderView(db,issuer.viewToken,now)).toMatchObject({drawState:'SPUN',drawUsed:true});
 const recipient=await order(won.coupon.code,'2026-12-04');
 row=await db.order.findUniqueOrThrow({where:{id:issuer.id}});
 await adminCorrectStatus(db,{orderId:issuer.id,to:status,reason:'retire',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await db.drawCoupon.findUniqueOrThrow({where:{code:won.coupon.code}})).toMatchObject({status:'REDEEMED',voided:false});
 row=await db.order.findUniqueOrThrow({where:{id:issuer.id}});
 await adminCorrectStatus(db,{orderId:issuer.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await getCustomerOrderView(db,issuer.viewToken,now)).toMatchObject({drawState:'RETIRED',drawUsed:true});
 await customerCancel(db,{viewToken:recipient.viewToken},now);
 const coupon=await db.drawCoupon.findUniqueOrThrow({where:{code:won.coupon.code}});
 expect(coupon).toMatchObject({status:'EXPIRED',voided:true,redeemedOrderId:null});
 expect(await db.auditLog.count({where:{action:'draw.coupon.void',entityId:coupon.id}})).toBe(1);
 await expect(order(won.coupon.code)).rejects.toMatchObject({code:'VALIDATION'});
});
it('unspun retired code remains RETIRED in order view after restoration', async () => {
 const o=await order(await win());let row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminChangeStatus(db,{orderId:o.id,to:'CONFIRMED',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 await customerCancel(db,{viewToken:o.viewToken},now);
 row=await db.order.findUniqueOrThrow({where:{id:o.id}});
 await adminCorrectStatus(db,{orderId:o.id,to:'CONFIRMED',reason:'restore',expectedUpdatedAt:row.updatedAt.toISOString()},now);
 expect(await getCustomerOrderView(db,o.viewToken,now)).toMatchObject({drawState:'RETIRED',drawUsed:true});
});
