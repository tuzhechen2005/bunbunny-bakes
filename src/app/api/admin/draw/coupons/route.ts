import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
export const GET = adminHandler(async ({ request, now }) => { const q = new URL(request.url).searchParams; const rows = await prisma.drawCoupon.findMany({ orderBy: { id: 'asc' }, take: 100, ...(q.get('cursor') ? { cursor: { id: q.get('cursor')! }, skip: 1 } : {}) }); return Response.json({ coupons: rows.map(c => ({ ...c, status: c.status === 'AVAILABLE' && now > c.expiresAt ? 'EXPIRED' : c.status })) }); });
