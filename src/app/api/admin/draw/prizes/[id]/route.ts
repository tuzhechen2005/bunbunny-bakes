import { z } from 'zod';
import { prisma } from '@/server/db';
import { adminHandler } from '@/server/adminRoute';
import { saveDrawPrize, deleteDrawPrize } from '@/server/drawAdmin';
export const PATCH = adminHandler(async ({ request, params, now }) => Response.json(await saveDrawPrize(prisma, z.uuid().parse(params.id), await request.json(), now)));
export const DELETE = adminHandler(async ({ params, now }) => { await deleteDrawPrize(prisma, z.uuid().parse(params.id), now); return Response.json({ ok: true }); });
