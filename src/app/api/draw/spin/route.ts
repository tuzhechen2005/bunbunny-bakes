import { prisma } from '@/server/db';
import { spinDraw } from '@/server/draw';
import { publicDrawPost } from '@/server/drawRoute';
export const POST = publicDrawPost((body, now) => spinDraw(prisma, body, now), 'spin');
