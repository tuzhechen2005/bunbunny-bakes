import { describe, expect, it } from 'vitest';
import { eligiblePrizes, pickPrize, couponMath } from '@/domain/draw';
import { priceCart } from '@/domain/pricing';
describe('draw', () => {
    it('excludes inactive and capped prizes and renormalizes weights', () => {
        const prizes = [{ active: true, weight: 2, cap: 1, awarded: 1 }, { active: false, weight: 9, cap: null, awarded: 0 }, { active: true, weight: 3, cap: null, awarded: 0 }, { active: true, weight: 1, cap: 2, awarded: 0 }];
        const eligible = eligiblePrizes(prizes);
        expect(eligible).toHaveLength(2);
        expect(pickPrize(eligible, 2)).toBe(prizes[2]);
        expect(pickPrize(eligible, 3)).toBe(prizes[3]);
    });
    it('clamps discount and never makes total negative', () => {
        expect(couponMath(200, 500, 0, 900)).toEqual({ discountCents: 200, missingCents: 0, totalCents: 500 });
    });
    it('D197 threshold uses bundle subtotal and delivery uses pre-discount subtotal', () => {
        const p = priceCart([{ productId: 'p', qty: 4, price: { unitPriceCents: 800, bundleSize: 4, bundlePriceCents: 2500 } }], 'DELIVERY', { deliveryFeeCents: 500, freeDeliveryMinCents: 2500 });
        expect(couponMath(p.subtotalCents, p.deliveryFeeCents, 3000, 600)).toEqual({ discountCents: 0, missingCents: 500, totalCents: 2500 });
        expect(couponMath(p.subtotalCents, p.deliveryFeeCents, 2000, 600)).toEqual({ discountCents: 600, missingCents: 0, totalCents: 1900 });
    });
});
it('gift threshold reports missing amount without counting a zero line', () => {
    expect(couponMath(1999, 500, 2000, 0)).toEqual({ discountCents: 0, missingCents: 1, totalCents: 2499 });
    expect(couponMath(2000, 500, 2000, 0)).toEqual({ discountCents: 0, missingCents: 0, totalCents: 2500 });
});
it('empty selection and out of range tickets fail safely', () => {
    expect(() => pickPrize([], 0)).toThrow();
    expect(() => pickPrize([{ active: true, weight: 1, cap: null, awarded: 0 }], 1)).toThrow();
    expect(() => couponMath(-1, 0, 0, 2)).toThrow();
});

import { dayDetail } from '@/domain/ledger';
it('paid ledger uses net revenue with a separate discount total and gift production quantity', () => {
 const result=dayDetail('2026-12-03',[{orderNo:'one',wechatId:'wx',pickupDate:'2026-12-03',status:'CONFIRMED',paid:true,paidMethod:null,totalCents:1900,discountCents:600,deliveryFeeCents:0,items:[{productId:'p',name:'paid',qty:4,lineTotalCents:2500},{productId:'g',name:'gift',qty:1,lineTotalCents:0}]}],[]);
 expect(result.revenueCents).toBe(1900);expect(result.discountCents).toBe(600);expect(result.qty).toBe(5);expect(result.orders[0].discountCents).toBe(600);
});
