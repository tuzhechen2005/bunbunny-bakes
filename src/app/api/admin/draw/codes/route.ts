import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
import { generateDrawCodes } from '@/server/drawAdmin';
export const POST = adminHandler(async ({ request, now }) => Response.json(await generateDrawCodes(prisma, await request.json(), now)));
export const GET = adminHandler(async ({ request }) => { const q = new URL(request.url).searchParams; return Response.json({ codes: await prisma.drawCode.findMany({ where: { ...(q.get('source') === 'OWNER' || q.get('source') === 'ORDER' ? { source: q.get('source')! } : {}), ...(q.get('used') === 'true' ? { usedAt: { not: null } } : q.get('used') === 'false' ? { usedAt: null } : {}) }, select: { id: true, source: true, orderId: true, usedAt: true, createdAt: true }, orderBy: { id: 'asc' }, take: 100, ...(q.get('cursor') ? { cursor: { id: q.get('cursor')! }, skip: 1 } : {}) }) }); });
