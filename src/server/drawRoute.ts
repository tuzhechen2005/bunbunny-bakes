import { connection } from 'next/server';
import { prisma } from './db';
import { clientIp, jsonError, noStore, requireJsonContentType } from './http';
import { hashIp } from './tokens';
import { checkOrigin } from './origin';
import { AppError } from './errors';
import { rateLimitDraw, type DrawRateBucket } from './draw';
export function publicDrawPost(fn: (body: unknown, now: Date) => Promise<unknown>, bucket: DrawRateBucket) {
    return async (request: Request) => {
        try {
            const forbidden = checkOrigin(request);
            if (forbidden)
                return forbidden;
            requireJsonContentType(request);
            await connection();
            const now = new Date();
            const secret = process.env.IP_HASH_SECRET;
            if (!secret)
                throw new Error('Missing IP hash configuration');
            await rateLimitDraw(prisma, hashIp(clientIp(request), secret), now, bucket);
            let body: unknown;
            try {
                body = await request.json();
            }
            catch {
                throw new AppError('VALIDATION');
            }
            return noStore(Response.json(await fn(body, now)));
        }
        catch (e) {
            return noStore(jsonError(e));
        }
    };
}
