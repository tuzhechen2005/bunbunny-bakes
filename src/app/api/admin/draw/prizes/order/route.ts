import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
import { orderDrawPrizes } from '@/server/drawAdmin';
export const PATCH = adminHandler(async ({ request, now }) => Response.json(await orderDrawPrizes(prisma, await request.json(), now)));
