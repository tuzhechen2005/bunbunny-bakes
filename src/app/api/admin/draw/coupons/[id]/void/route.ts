import { z } from 'zod';
import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
import { voidDrawCoupon } from '@/server/drawAdmin';
export const POST = adminHandler(async ({ params, now }) => { await voidDrawCoupon(prisma, z.uuid().parse(params.id), now); return Response.json({ ok: true }); });
