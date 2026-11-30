import { validateOrderGift } from './drawOrder';
import { z } from 'zod';
import type { DbClient } from './db';
import { writeAudit } from './audit';
import { drawUnavailable, lockDraw, newDrawToken } from './draw';
export const campaignSchema = z.object({ enabled: z.boolean(), startAt: z.iso.datetime({ offset: true }), endAt: z.iso.datetime({ offset: true }), couponEndAt: z.iso.datetime({ offset: true }) }).refine(v => Date.parse(v.startAt) < Date.parse(v.endAt) && Date.parse(v.endAt) <= Date.parse(v.couponEndAt));
export const prizeSchema = z.object({ label: z.string().trim().min(1).max(100), kind: z.enum(['COUPON', 'GIFT']), thresholdCents: z.number().int().min(0).max(10000000).default(0), amountCents: z.number().int().min(0).max(10000000).default(0), productId: z.uuid().nullable().default(null), flavorId: z.uuid().nullable().default(null), qty: z.number().int().min(1).max(999).default(1), weight: z.number().int().min(1).max(1000000), cap: z.number().int().min(0).nullable(), sort: z.number().int().min(0).max(7), active: z.boolean() }).refine(p => p.kind === 'COUPON' ? p.amountCents > 0 && !p.productId && !p.flavorId : (!p.active || !!p.productId) && p.amountCents === 0);
export const batchSchema = z.object({ count: z.number().int().min(1).max(1000) });
export async function updateDrawCampaign(db: DbClient, raw: unknown, now: Date) {
    const v = campaignSchema.parse(raw);
    return db.$transaction(async (tx) => { await lockDraw(tx); const before = await tx.drawCampaign.findUnique({ where: { id: 1 } }); const after = await tx.drawCampaign.upsert({ where: { id: 1 }, create: { id: 1, ...v }, update: v }); await writeAudit(tx, { actor: 'ADMIN', action: 'draw.campaign.update', entityType: 'DrawCampaign', entityId: '1', before, after, at: now }); return after; });
}
export async function saveDrawPrize(db: DbClient, id: string | null, raw: unknown, now: Date) {
    const v = prizeSchema.parse(raw);
    return db.$transaction(async (tx) => {
        await lockDraw(tx);
        const before = id ? await tx.drawPrize.findUnique({ where: { id } }) : null;
        if (id && !before)
            throw drawUnavailable();
        if (v.cap !== null && v.cap < (before?.awarded ?? 0))
            throw drawUnavailable();
        if (!id && await tx.drawPrize.count() >= 8)
            throw drawUnavailable();
        if (v.productId) {
            const p = await tx.product.findUnique({ where: { id: v.productId }, include: { flavors: true } });
            if (!p || (v.flavorId && !p.flavors.some(f => f.id === v.flavorId && f.active)))
                throw drawUnavailable();
        }
        if (v.kind === 'GIFT' && v.productId) {
            const product = await tx.product.findUniqueOrThrow({ where: { id: v.productId } });
            validateOrderGift([{ productId: v.productId, qty: v.qty }], [{ productId: v.productId, qty: 1 }], { [v.productId]: product });
        }
        const after = id ? await tx.drawPrize.update({ where: { id }, data: v }) : await tx.drawPrize.create({ data: v });
        await writeAudit(tx, { actor: 'ADMIN', action: 'draw.prize.save', entityType: 'DrawPrize', entityId: after.id, before, after, at: now });
        return after;
    });
}
export async function deleteDrawPrize(db: DbClient, id: string, now: Date) {
    return db.$transaction(async (tx) => {
        await lockDraw(tx);
        const before = await tx.drawPrize.findUnique({ where: { id } });
        if (!before)
            throw drawUnavailable();
        // Awarded prizes remain for provenance; deletion archives their wheel slot.
        if (before.awarded)
            await tx.drawPrize.update({ where: { id }, data: { active: false } });
        else
            await tx.drawPrize.delete({ where: { id } });
        await writeAudit(tx, { actor: 'ADMIN', action: 'draw.prize.delete', entityType: 'DrawPrize', entityId: id, before, at: now });
    });
}
export async function generateDrawCodes(db: DbClient, raw: unknown, now: Date) {
    const { count } = batchSchema.parse(raw);
    return db.$transaction(async (tx) => { const codes = Array.from({ length: count }, () => newDrawToken('DRAW')); await tx.drawCode.createMany({ data: codes.map(code => ({ code, source: 'OWNER', createdAt: now })) }); await writeAudit(tx, { actor: 'ADMIN', action: 'draw.codes.generate', entityType: 'DrawCampaign', entityId: '1', after: { count }, at: now }); return { codes }; });
}
export async function voidDrawCoupon(db: DbClient, id: string, now: Date) {
    return db.$transaction(async (tx) => { const before = await tx.drawCoupon.findUnique({ where: { id } }); if (!before || before.status === 'REDEEMED')
        throw drawUnavailable(); const changed = await tx.drawCoupon.updateMany({ where: { id, status: { not: 'REDEEMED' } }, data: { voided: true, status: 'EXPIRED' } }); if (!changed.count)
        throw drawUnavailable(); await writeAudit(tx, { actor: 'ADMIN', action: 'draw.coupon.void', entityType: 'DrawCoupon', entityId: id, before: { status: before.status }, at: now }); });
}
export async function orderDrawPrizes(db: DbClient, raw: unknown, now: Date) {
    const ids = z.object({ ids: z.array(z.uuid()).min(1).max(8).refine(v => new Set(v).size === v.length) }).parse(raw).ids;
    return db.$transaction(async (tx) => {
        await lockDraw(tx);
        const before = await tx.drawPrize.findMany({ orderBy: [{ sort: 'asc' }, { id: 'asc' }] });
        if (before.length !== ids.length || before.some(p => !ids.includes(p.id)))
            throw drawUnavailable();
        for (let sort = 0; sort < ids.length; sort++)
            await tx.drawPrize.update({ where: { id: ids[sort] }, data: { sort } });
        await writeAudit(tx, { actor: 'ADMIN', action: 'draw.prizes.order', entityType: 'DrawCampaign', entityId: '1', before: { ids: before.map(p => p.id) }, after: { ids }, at: now });
        return { ids };
    });
}
