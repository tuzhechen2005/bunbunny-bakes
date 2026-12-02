import { randomInt, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { eligiblePrizes, pickPrize } from '@/domain/draw';
import type { Actor } from '@/domain/types';
import type { DbClient, Tx } from './db';
import { AppError } from './errors';
import { writeAudit } from './audit';
import { WECHAT_MAX } from './orderSchemas';
export const drawWechatSchema = z.string().trim().refine(s => [...s].length >= 1 && [...s].length <= WECHAT_MAX);
export const drawIdentity = (s: string) => s.trim().toLowerCase();
export const drawCodeValue = (s: string) => s.trim().toUpperCase();
export const drawInput = z.object({ code: z.string().trim().min(8).max(80), wechatId: drawWechatSchema });
export const couponLookupInput = z.object({ codes: z.array(z.string().min(8).max(80)).min(1).max(20), wechatId: drawWechatSchema });
export const newDrawToken = (prefix: string) => `${prefix}-${randomBytes(8).toString('hex').toUpperCase().match(/.{4}/g)!.join('-')}`;
export const drawUnavailable = () => new AppError('VALIDATION');
export async function lockDraw(tx: Tx) {
    await tx.$queryRaw `SELECT id FROM "DrawCampaign" WHERE id=1 FOR UPDATE`;
}
export async function publicDraw(db: DbClient, now: Date) {
    const c = await db.drawCampaign.findUnique({ where: { id: 1 } });
    const prizes = await db.drawPrize.findMany({ where: { active: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] });
    return { active: !!c && c.enabled && now >= c.startAt && now <= c.endAt, endAt: c?.endAt ?? null, prizes: prizes.map((p, slot) => ({ slot, label: p.label, kind: p.kind })) };
}
// Committed separately so unknown/used code attempts also consume the IP-hash bucket.
export type DrawRateBucket = 'spin' | 'lookup' | 'quote' | 'availability';
const drawRateLimits: Record<DrawRateBucket, number> = { spin: 10, lookup: 60, quote: 120, availability: 120 };
export async function rateLimitDraw(db: DbClient, ipHash: string, now: Date, bucket: DrawRateBucket = 'spin') {
    await db.$transaction(async (tx) => {
        const key = `draw:${bucket}:${ipHash}`;
        await tx.$executeRaw `SELECT pg_advisory_xact_lock(hashtextextended(${key},0))`;
        if (await tx.rateLimitHit.count({ where: { key, at: { gt: new Date(+now - 600000) } } }) >= drawRateLimits[bucket])
            throw new AppError('RATE_LIMITED');
        await tx.rateLimitHit.create({ data: { key, at: now } });
    });
}
export async function spinDraw(db: DbClient, raw: unknown, now: Date) {
    const parsed = drawInput.safeParse(raw);
    if (!parsed.success)
        throw drawUnavailable();
    const input = parsed.data;
    return db.$transaction(async (tx) => {
        await lockDraw(tx);
        const c = await tx.drawCampaign.findUnique({ where: { id: 1 } });
        if (!c || !c.enabled || now < c.startAt || now > c.endAt)
            throw drawUnavailable();
        const code = await tx.drawCode.findUnique({ where: { code: drawCodeValue(input.code) } });
        if (!code || code.usedAt)
            throw drawUnavailable();
        const wheel = await tx.drawPrize.findMany({ where: { active: true }, orderBy: [{ sort: 'asc' }, { id: 'asc' }] });
        const prizes = eligiblePrizes(wheel);
        if (!prizes.length)
            throw drawUnavailable();
        const prize = pickPrize(prizes, randomInt(prizes.reduce((n, p) => n + p.weight, 0)));
        const won = await tx.drawPrize.updateMany({ where: { id: prize.id, awarded: prize.awarded }, data: { awarded: { increment: 1 } } });
        const used = await tx.drawCode.updateMany({ where: { id: code.id, usedAt: null }, data: { usedAt: now } });
        if (won.count !== 1 || used.count !== 1)
            throw drawUnavailable();
        const coupon = await tx.drawCoupon.create({ data: { code: newDrawToken('TG'), drawCodeId: code.id, prizeId: prize.id, wechatIdNorm: drawIdentity(input.wechatId), source: code.source, label: prize.label, kind: prize.kind, thresholdCents: prize.thresholdCents, amountCents: prize.amountCents, productId: prize.productId, flavorId: prize.flavorId, qty: prize.qty, expiresAt: c.couponEndAt, createdAt: now } });
        return { slot: wheel.findIndex(p => p.id === prize.id), label: prize.label, kind: prize.kind, coupon: { code: coupon.code, expiresAt: coupon.expiresAt } };
    }, { timeout: 20000, maxWait: 20000 });
}
export async function lookupCoupons(db: DbClient, raw: unknown, now: Date) {
    const p = couponLookupInput.safeParse(raw);
    if (!p.success)
        throw drawUnavailable();
    const rows = await db.drawCoupon.findMany({ where: { code: { in: p.data.codes.map(drawCodeValue) }, wechatIdNorm: drawIdentity(p.data.wechatId) } });
    return rows.map(c => ({ code: c.code, label: c.label, kind: c.kind, thresholdCents: c.thresholdCents, amountCents: c.amountCents, productId: c.productId, flavorId: c.flavorId, qty: c.qty, expiresAt: c.expiresAt, status: c.voided || (c.status === 'AVAILABLE' && now > c.expiresAt) ? 'EXPIRED' : c.status }));
}
export async function issueOrderDrawCode(tx: Tx, orderId: string, now: Date) {
    await lockDraw(tx);
    const c = await tx.drawCampaign.findUnique({ where: { id: 1 } });
    if (!c || !c.enabled || now < c.startAt || now > c.endAt)
        return;
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (await tx.drawCode.findFirst({ where: order.groupId ? { order: { groupId: order.groupId } } : { orderId } }))
        return;
    await tx.drawCode.create({ data: { code: newDrawToken('DRAW'), source: 'ORDER', orderId, createdAt: now } });
    await writeAudit(tx, { actor: 'ADMIN', action: 'draw.code.issue', entityType: 'Order', entityId: orderId, at: now });
}

// Cancellation history also covers already-spun codes retired before explicit revoke audits.
export async function isDrawCodeRetired(db: DbClient | Tx, code: { id: string; orderId: string | null }) {
    const grouped = code.orderId ? (await db.order.findUnique({ where: { id: code.orderId }, select: { groupId: true } }))?.groupId : null;
    return !!await db.auditLog.findFirst({ where: { OR: [
        { action: 'draw.code.revoke', entityType: 'DrawCode', entityId: code.id },
        ...(code.orderId && !grouped ? [{ entityType: 'Order', entityId: code.orderId,
            action: { in: ['order.cancel', 'order.status', 'order.status_correct'] },
            OR: [{ after: { path: ['status'], equals: 'CANCELLED' } }, { after: { path: ['status'], equals: 'REJECTED' } }],
        }] : []),
    ] }, select: { id: true } });
}

// Serialize with spin: either revoke the unused code or void its available win.
// usedAt also marks retired codes; AuditLog distinguishes cancellation from a spin.
export async function revokeOrderDrawRewards(tx: Tx, orderId: string, actor: Actor, now: Date) {
    await lockDraw(tx);
    const code = await tx.drawCode.findUnique({ where: { orderId } });
    if (!code) return;
    const order = await tx.order.findUniqueOrThrow({ where: { id: orderId } });
    if (order.groupId) {
        const live = await tx.order.findFirst({ where: { groupId: order.groupId, id: { not: orderId }, status: { notIn: ['CANCELLED', 'REJECTED'] } }, orderBy: [{ pickupDate: 'asc' }, { seq: 'asc' }] });
        if (live && !await isDrawCodeRetired(tx, code)) {
            await tx.drawCode.update({ where: { id: code.id }, data: { orderId: live.id } });
            await writeAudit(tx, { actor, action: 'draw.code.move', entityType: 'DrawCode', entityId: code.id, before: { orderId }, after: { orderId: live.id }, at: now });
            return;
        }
    }
    if (!code.usedAt) {
        await tx.drawCode.update({ where: { id: code.id }, data: { usedAt: now } });
    }
    if (!await isDrawCodeRetired(tx, code)) {
        await writeAudit(tx, { actor, action: 'draw.code.revoke', entityType: 'DrawCode', entityId: code.id, after: { orderId }, at: now });
    }
    const coupon = await tx.drawCoupon.findUnique({ where: { drawCodeId: code.id } });
    if (coupon) {
        const changed = await tx.drawCoupon.updateMany({ where: { id: coupon.id, status: 'AVAILABLE', voided: false }, data: { status: 'EXPIRED', voided: true } });
        if (changed.count) await writeAudit(tx, { actor, action: 'draw.coupon.void', entityType: 'DrawCoupon', entityId: coupon.id, before: { status: 'AVAILABLE' }, after: { status: 'EXPIRED', voided: true, orderId }, at: now });
    }
}
