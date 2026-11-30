import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
import { saveDrawPrize } from '@/server/drawAdmin';
export const POST = adminHandler(async ({ request, now }) => Response.json(await saveDrawPrize(prisma, null, await request.json(), now)));
