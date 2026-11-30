import { prisma } from '@/server/db';
import { quoteDrawCoupon } from '@/server/drawQuote';
import { publicDrawPost } from '@/server/drawRoute';
export const POST = publicDrawPost((body, now) => quoteDrawCoupon(prisma, body, now), 'quote');
