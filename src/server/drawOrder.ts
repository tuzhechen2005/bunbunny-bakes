// Removable order/pricing integration. Call under OpenDate -> Order/Product locks.
import type { DbClient, Tx } from './db';
import type { DrawCoupon } from '@/generated/prisma/client';
import type { CartLine, LocalDate } from '@/domain/types';
import { localDateOf } from '@/domain/dates';
import { couponMath } from '@/domain/draw';
import { drawIdentity, drawCodeValue, drawUnavailable, lockDraw, isDrawCodeRetired } from './draw';
import { writeAudit } from './audit';
import { AppError } from './errors';
export async function findOrderCoupon(db: DbClient | Tx, code: string, wechatId: string, date: LocalDate, now: Date, orderId?: string) {
    const c = await db.drawCoupon.findUnique({ where: { code: drawCodeValue(code) } });
    const redeemedHere = c?.status === 'REDEEMED' && !!orderId && c.redeemedOrderId === orderId;
    if (!c || (!redeemedHere && (c.voided || now > c.expiresAt)) || c.wechatIdNorm !== drawIdentity(wechatId) || date > localDateOf(c.expiresAt) || !(c.status === 'AVAILABLE' || (c.status === 'REDEEMED' && c.redeemedOrderId === orderId)))
        throw drawUnavailable();
    if (c.source === 'OWNER') {
        const claim = await db.drawOwnerClaim.findUnique({ where: { wechatIdNorm: c.wechatIdNorm } });
        if (claim && claim.couponId !== c.id)
            throw drawUnavailable();
    }
    return c;
}
export function couponGift(c: DrawCoupon | null, flavorId?: string | null): CartLine[] {
    if (!c || c.kind !== 'GIFT')
        return [];
    if (!c.productId || (c.flavorId && flavorId && c.flavorId !== flavorId))
        throw drawUnavailable();
    return [{ productId: c.productId, flavorId: c.flavorId ?? flavorId, qty: c.qty }];
}
export function orderCouponPricing(c: DrawCoupon | null, subtotal: number, fee: number, thresholdSubtotal = subtotal) {
    if (c && thresholdSubtotal < c.thresholdCents) throw drawUnavailable();
    const result = couponMath(subtotal, fee, 0, c?.kind === 'COUPON' ? c.amountCents : 0);
    if (result.missingCents)
        throw drawUnavailable();
    return result;
}
export async function redeemOrderCoupon(tx: Tx, c: DrawCoupon, orderId: string, now: Date) {
    const key = `draw-owner:${c.wechatIdNorm}`;
    await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`;
    if (c.source === 'OWNER') {
        const claim = await tx.drawOwnerClaim.findUnique({ where: { wechatIdNorm: c.wechatIdNorm } });
        if (claim && claim.couponId !== c.id)
            throw drawUnavailable();
        if (!claim)
            await tx.drawOwnerClaim.create({ data: { wechatIdNorm: c.wechatIdNorm, couponId: c.id } });
    }
    const changed = await tx.drawCoupon.updateMany({ where: { id: c.id, status: 'AVAILABLE', voided: false, expiresAt: { gte: now } }, data: { status: 'REDEEMED', redeemedOrderId: orderId } });
    if (changed.count !== 1)
        throw drawUnavailable();
}
export async function returnOrderCoupon(tx: Tx, order: {
    id: string;
    couponId: string | null;
}, now: Date) {
    if (!order.couponId)
        return;
    await lockDraw(tx);
    const c = await tx.drawCoupon.findUnique({ where: { id: order.couponId }, include: { drawCode: true } });
    if (!c)
        return;
    const retired = await isDrawCodeRetired(tx, c.drawCode);
    const changed = await tx.drawCoupon.updateMany({ where: { id: c.id, status: 'REDEEMED', redeemedOrderId: order.id }, data: { status: retired || c.voided || now > c.expiresAt ? 'EXPIRED' : 'AVAILABLE', voided: c.voided || retired, redeemedOrderId: null } });
    if (changed.count && retired && !c.voided) {
        await writeAudit(tx, { actor: 'SYSTEM', action: 'draw.coupon.void', entityType: 'DrawCoupon', entityId: c.id,
            before: { status: c.status }, after: { status: 'EXPIRED', voided: true, orderId: c.drawCode.orderId }, at: now });
    }
}
export async function removeOrderCoupon(tx: Tx, order: {
    id: string;
    couponId: string | null;
    subtotalCents: number;
    deliveryFeeCents: number;
}, now: Date) {
    await returnOrderCoupon(tx, order, now);
    await tx.orderItem.deleteMany({ where: { orderId: order.id, isGift: true } });
    await tx.order.update({ where: { id: order.id }, data: { couponId: null, discountCents: 0, totalCents: order.subtotalCents + order.deliveryFeeCents } });
    await writeAudit(tx, { actor: 'ADMIN', action: 'order.coupon.remove', entityType: 'Order', entityId: order.id, before: { couponId: order.couponId }, at: now });
}
export async function restoreOrderCoupon(tx: Tx, order: {
    id: string;
    couponId: string | null;
    wechatId: string;
    pickupDate: Date;
    subtotalCents: number;
    deliveryFeeCents: number;
    groupId?: string | null;
}, now: Date) {
    if (!order.couponId)
        return;
    const stored = await tx.drawCoupon.findUnique({ where: { id: order.couponId } });
    const siblings = order.groupId ? await tx.order.aggregate({ where: { groupId: order.groupId, id: { not: order.id }, status: { notIn: ['CANCELLED', 'REJECTED'] } }, _sum: { subtotalCents: true } }) : null;
    const thresholdSubtotal = order.subtotalCents + (siblings?._sum.subtotalCents ?? 0);
    let valid: DrawCoupon | null = null;
    try {
        if (stored) {
            valid = await findOrderCoupon(tx, stored.code, order.wechatId, order.pickupDate.toISOString().slice(0, 10), now);
            orderCouponPricing(valid, order.subtotalCents, order.deliveryFeeCents, thresholdSubtotal);
        }
    }
    catch (e) {
        valid = null;
        if (!(e instanceof AppError))
            throw e;
    }
    if (!valid) {
        await removeOrderCoupon(tx, order, now);
        return;
    }
    const pricing = orderCouponPricing(valid, order.subtotalCents, order.deliveryFeeCents, thresholdSubtotal);
    await redeemOrderCoupon(tx, valid, order.id, now);
    await tx.order.update({ where: { id: order.id }, data: { discountCents: pricing.discountCents, totalCents: pricing.totalCents } });
}

// Gifts are preorder lines; GROUP gifts must reserve complete cakes.
export function validateOrderGift(gift: CartLine[], cart: CartLine[], products: Record<string, { saleMode?: string; batchYield?: number | null }>) {
    if (gift.length && cart.every(l => !!l.stockLotId)) throw drawUnavailable();
    for (const line of gift) {
        const p = products[line.productId];
        if (!p || (p.saleMode === 'GROUP' && (!p.batchYield || line.qty % p.batchYield !== 0))) throw drawUnavailable();
    }
}
