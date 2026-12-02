import { z } from 'zod';
import { orderPartsSchema } from './orderSchemas';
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
const singleDrawQuoteSchema = z.object({ couponCode: z.string().min(8).max(80), wechatId: drawWechatSchema, pickupDate: z.string().refine(isLocalDate), giftFlavorId: z.uuid().nullish(), fulfillment: z.enum(['PICKUP', 'DELIVERY']), items: z.array(z.object({ productId: z.uuid(), flavorId: z.uuid().nullish(), stockLotId: z.uuid().nullish(), qty: z.number().int().min(1).max(999) })).min(1).max(30) });
export const drawQuoteSchema = z.union([
    singleDrawQuoteSchema,
    singleDrawQuoteSchema.omit({ pickupDate: true, items: true }).extend({ parts: orderPartsSchema }),
]);
export async function quoteDrawCoupon(db: DbClient, raw: unknown, now: Date) {
    const parsed = drawQuoteSchema.safeParse(raw);
    if (!parsed.success) throw drawUnavailable();
    const v = parsed.data;
    const grouped = 'parts' in v;
    const parts = ('parts' in v ? v.parts : [{ pickupDate: v.pickupDate, items: v.items }]).slice().sort((a,b) => a.pickupDate.localeCompare(b.pickupDate));
    return db.$transaction(async tx => {
        const coupon = await findOrderCoupon(tx, v.couponCode, v.wechatId, parts.at(-1)!.pickupDate, now);
        const products = await loadProductMap(tx), settings = await loadSettings(tx);
        const priced = parts.map(part => {
            const cart = mergeCartLines(part.items);
            if (cart.some(l => !products[l.productId] || products[l.productId].status !== 'ACTIVE')) throw drawUnavailable();
            validateFlavors(cart, products);
            return { ...part, cart, pricing: priceCart(cart.map(l => ({ ...l, ...currentLinePrice(l, products[l.productId]) })), v.fulfillment, settings) };
        });
        const carrier = coupon.kind === 'COUPON' ? priced.reduce((best, p, i) => p.pricing.subtotalCents > priced[best].pricing.subtotalCents ? i : best, 0) : 0;
        const subtotalCents = priced.reduce((n,p) => n + p.pricing.subtotalCents, 0);
        const deliveryFeeCents = priced.reduce((n,p) => n + p.pricing.deliveryFeeCents, 0);
        const result = couponMath(subtotalCents, deliveryFeeCents, coupon.thresholdCents,
            coupon.kind === 'COUPON' ? Math.min(coupon.amountCents, priced[carrier].pricing.subtotalCents) : 0);
        const gift = result.missingCents ? [] : couponGift(coupon, v.giftFlavorId);
        if (gift.some(l => !products[l.productId] || products[l.productId].status !== 'ACTIVE')) throw drawUnavailable();
        validateFlavors(gift, products);
        validateOrderGift(gift, priced[carrier].cart, products);
        const part = priced[carrier];
        const day = await loadDayContext(tx, part.pickupDate, settings, products);
        const full = checkDay({ date: part.pickupDate, existing: day.orders, candidate: { items: [...part.cart, ...gift], fulfillment: v.fulfillment }, products, limits: day.limits }).violations.length > 0;
        return { valid: true as const, ...result, pickupEndDate: localDateOf(coupon.expiresAt), subtotalCents, deliveryFeeCents, gift, capacityAvailable: !full,
            ...(grouped ? { partDate: part.pickupDate } : {}) };
    }, { isolationLevel: 'RepeatableRead' });
}
