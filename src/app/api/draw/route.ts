import { connection } from 'next/server';
import { prisma } from '@/server/db';
import { publicDraw } from '@/server/draw';
import { jsonError, noStore } from '@/server/http';
export async function GET() { try {
    await connection();
    return noStore(Response.json(await publicDraw(prisma, new Date())));
}
catch (e) {
    return jsonError(e);
} }
