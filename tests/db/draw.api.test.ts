import { afterAll, afterEach, beforeEach, expect, it, vi } from 'vitest';
vi.mock('next/server',async original=>({...await original<typeof import('next/server')>(),connection:async()=>{}}));
import { POST } from '@/app/api/availability/route';
import { prisma } from '@/server/db';
import { generateDrawCodes } from '@/server/drawAdmin';
import { spinDraw } from '@/server/draw';
import { createDefaultProducts,createOpenDate,createSettings,db,resetDb } from './helpers';
const now=new Date('2026-11-29T18:00:00Z');
beforeEach(async()=>{process.env.IP_HASH_SECRET='draw-test-secret';vi.useFakeTimers({toFake:['Date']});vi.setSystemTime(now);await resetDb();});
afterEach(()=>vi.useRealTimers());
afterAll(async()=>{await db.$disconnect();await prisma.$disconnect();});
it('coupon availability includes gift capacity, excludes gift from paid quantity cap, and hides dates beyond expiry',async()=>{
 await createSettings({orderingEnabled:true});const productId=(await createDefaultProducts()).redBean;
 await db.product.update({where:{id:productId},data:{unitPriceCents:800,bundlePriceCents:2500}});
 await createOpenDate('2026-12-03');await createOpenDate('2026-12-14');
 await db.drawCampaign.create({data:{id:1,enabled:true,startAt:new Date('2026-11-29T00:00Z'),endAt:new Date('2026-12-07T05:59:59.999Z'),couponEndAt:new Date('2026-12-14T05:59:59.999Z')}});
 await db.drawPrize.create({data:{label:'gift',kind:'GIFT',weight:1,sort:0,productId,qty:6,thresholdCents:2000}});
 const {codes}=await generateDrawCodes(db,{count:1},now);const won=await spinDraw(db,{code:codes[0],wechatId:'wx'},now);
 const response=await POST(new Request('http://localhost/api/availability',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({items:[{productId,qty:4}],fulfillment:'PICKUP',pickupDate:'2026-12-03',wechatId:'wx',couponCode:won.coupon.code})}));
 expect(response.status).toBe(200);const body=await response.json();expect(body.cartProblems).toEqual([]);expect(body.dates.map((d:{date:string})=>d.date)).toEqual(['2026-12-03']);expect(body.couponPreview).toMatchObject({valid:true,subtotalCents:2500,missingCents:0,discountCents:0,pickupEndDate:'2026-12-13',capacityAvailable:true});
 expect((await db.drawCoupon.findFirstOrThrow()).status).toBe('AVAILABLE');
});

it.each([undefined,'2026-12-03'])('invalid coupon preserves normal availability (pickup %s)',async pickupDate=>{
 await createSettings({orderingEnabled:true});const productId=(await createDefaultProducts()).redBean;await createOpenDate('2026-12-03');
 const response=await POST(new Request('http://localhost/api/availability',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({items:[{productId,qty:1}],fulfillment:'PICKUP',pickupDate,wechatId:'wx',couponCode:'bad'})}));
 expect(response.status).toBe(200);const body=await response.json();expect(body.pricing.totalCents).toBe(249);expect(body.dates).toHaveLength(1);
 expect(body.couponPreview).toEqual(pickupDate?{valid:false,reason:'VALIDATION'}:null);
});
it.each([undefined, '2026-12-03'])('rate-limited coupon preserves availability (pickup %s)',async pickupDate=>{
 await createSettings({orderingEnabled:true});const productId=(await createDefaultProducts()).redBean;
 const {rateLimitDraw}=await import('@/server/draw');const {hashIp}=await import('@/server/tokens');
 for(let i=0;i<120;i++)await rateLimitDraw(db,hashIp('1.2.3.4',process.env.IP_HASH_SECRET!),now,'availability');
 await createOpenDate('2026-12-03');
 const request = (couponCode: string) => new Request('http://localhost/api/availability',{method:'POST',headers:{'content-type':'application/json','x-forwarded-for':'1.2.3.4'},body:JSON.stringify({items:[{productId,qty:1}],fulfillment:'PICKUP',pickupDate,couponCode})});
 const response=await POST(request('bad'));
 expect(response.status).toBe(200);
 const body=await response.json();
 expect(body.couponPreview).toEqual({valid:false,reason:'RATE_LIMITED'});
 expect(body.pricing.totalCents).toBe(249);expect(body.dates).toHaveLength(1);
 const empty=await POST(request(''));
 expect(empty.status).toBe(200);
 expect(await empty.json()).toEqual({...body,couponPreview:null});
});
