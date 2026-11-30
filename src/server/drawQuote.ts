import { z } from 'zod';
import { couponMath } from '@/domain/draw';
import { priceCart } from '@/domain/pricing';
import { isLocalDate, localDateOf } from '@/domain/dates';
import { checkDay } from '@/domain/capacity';
import { mergeCartLines } from '@/domain/cart';
import { loadDayContext, loadProductMap, loadSettings } from './day';
import { currentLinePrice, validateFlavors } from './flavorPricing';
import { couponGift, findOrderCoupon, validateOrderGift } from './drawOrder';
import { drawUnavailable, drawWechatSchema } from './draw';
import type { DbClient } from './db';
export const drawQuoteSchema = z.object({ couponCode: z.string().min(8).max(80), wechatId: drawWechatSchema, pickupDate: z.string().refine(isLocalDate), giftFlavorId: z.uuid().nullish(), fulfillment: z.enum(['PICKUP', 'DELIVERY']), items: z.array(z.object({ productId: z.uuid(), flavorId: z.uuid().nullish(), stockLotId: z.uuid().nullish(), qty: z.number().int().min(1).max(999) })).min(1).max(30) });
export async function quoteDrawCoupon(db: DbClient, raw: unknown, now: Date) {
    const parsed = drawQuoteSchema.safeParse(raw);
    if (!parsed.success)
        throw drawUnavailable();
    const v = parsed.data;
    return db.$transaction(async (tx) => {
        const coupon = await findOrderCoupon(tx, v.couponCode, v.wechatId, v.pickupDate, now);
        const cart = mergeCartLines(v.items), products = await loadProductMap(tx), settings = await loadSettings(tx);
        if (cart.some(l => !products[l.productId] || products[l.productId].status !== 'ACTIVE'))
            throw drawUnavailable();
        validateFlavors(cart, products);
        const pricing = priceCart(cart.map(l => ({ ...l, ...currentLinePrice(l, products[l.productId]) })), v.fulfillment, settings);
        const result = couponMath(pricing.subtotalCents, pricing.deliveryFeeCents, coupon.thresholdCents, coupon.kind === 'COUPON' ? coupon.amountCents : 0);
        const gift = result.missingCents ? [] : couponGift(coupon, v.giftFlavorId);
        if (gift.some(l => !products[l.productId] || products[l.productId].status !== 'ACTIVE'))
            throw drawUnavailable();
        validateFlavors(gift, products);
        validateOrderGift(gift, cart, products);
        const day = await loadDayContext(tx, v.pickupDate, settings, products);
        const full = checkDay({ date: v.pickupDate, existing: day.orders, candidate: { items: [...cart, ...gift], fulfillment: v.fulfillment }, products, limits: day.limits }).violations.length > 0;
        return { valid: true as const, ...result, pickupEndDate: localDateOf(coupon.expiresAt), subtotalCents: pricing.subtotalCents, deliveryFeeCents: pricing.deliveryFeeCents, gift, capacityAvailable: !full };
    }, { isolationLevel: 'RepeatableRead' });
}
