import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
import { updateDrawCampaign } from '@/server/drawAdmin';
export const GET = adminHandler(async () => Response.json({ campaign: await prisma.drawCampaign.findUnique({ where: { id: 1 } }), prizes: await prisma.drawPrize.findMany({ orderBy: [{ sort: 'asc' }, { id: 'asc' }] }) }));
export const PATCH = adminHandler(async ({ request, now }) => Response.json(await updateDrawCampaign(prisma, await request.json(), now)));
