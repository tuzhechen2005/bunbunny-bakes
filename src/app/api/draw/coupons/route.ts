import { prisma } from '@/server/db';
import { lookupCoupons } from '@/server/draw';
import { publicDrawPost } from '@/server/drawRoute';
export const POST = publicDrawPost(async (body, now) => ({ coupons: await lookupCoupons(prisma, body, now) }), 'lookup');
