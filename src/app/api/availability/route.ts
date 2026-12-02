import { AppError } from '@/server/errors';
import { rateLimitDraw } from '@/server/draw';
import { hashIp } from '@/server/tokens';
import { clientIp } from '@/server/http';
import { quoteDrawCoupon } from '@/server/drawQuote';
// POST /api/availability (API_SPEC §2). Display only, apart from abuse-rate accounting.

import { currentLinePrice, validateFlavors } from "@/server/flavorPricing";
import { connection, NextResponse } from "next/server";
import { z } from "zod";
import { listAvailability, cartProblems } from "@/domain/availability";
import { priceCart } from "@/domain/pricing";
import { loadAvailabilityInput } from "@/server/availabilityData";
import { prisma } from "@/server/db";
import { jsonError, requireJsonContentType } from "@/server/http";
import { MAX_LINES, MAX_QTY_SCHEMA, orderPartsSchema } from "@/server/orderSchemas";
import { mergeLines } from "@/server/orders";
import { parseJsonBody } from "@/server/session";

const SingleBody = z.object({
  couponCode:z.string().max(80).optional(),
  wechatId:z.string().max(80).optional(),
  pickupDate:z.string().optional(),
  giftFlavorId:z.uuid().nullish(),
  items: z
    .array(
      z.object({
        productId: z.uuid(),
        flavorId: z.uuid().nullable().optional(),
        stockLotId: z.uuid().nullable().optional(),
        qty: z.number().int().min(1).max(MAX_QTY_SCHEMA),
      }),
    )
    .min(1)
    .max(MAX_LINES),
  fulfillment: z.enum(["PICKUP", "DELIVERY"]),
});

const Body = z.union([SingleBody, SingleBody.omit({ items: true, pickupDate: true }).extend({ parts: orderPartsSchema })]);

export async function POST(request: Request): Promise<Response> {
  try {
    requireJsonContentType(request);
    const body = await parseJsonBody(request, Body);
    await connection();
    const now = new Date();
    const grouped = "parts" in body;
    const cart = grouped ? [] : mergeLines(body.items);
    let couponPreview: Awaited<ReturnType<typeof quoteDrawCoupon>> | { valid: false; reason: string } | null = null;
    if (body.couponCode?.trim()) {
      try {
        const secret = process.env.IP_HASH_SECRET;
        if (!secret) throw new Error('Missing IP hash configuration');
        await rateLimitDraw(prisma, hashIp(clientIp(request), secret), now, 'availability');
        if (grouped || body.pickupDate) couponPreview = await quoteDrawCoupon(prisma, body, now);
      } catch (e) {
        if (!(e instanceof AppError)) throw e;
        couponPreview = { valid: false, reason: e.code };
      }
    }
    const validPreview = couponPreview?.valid ? couponPreview : null;
    if (grouped) {
      const parts = [];
      let orderingEnabled = true;
      for (const part of body.parts) {
        const paid = mergeLines(part.items);
        const gift = validPreview?.partDate === part.pickupDate ? validPreview.gift : [];
        const input = await loadAvailabilityInput(prisma, { cart: [...paid, ...gift], fulfillment: body.fulfillment, now });
        const result = listAvailability(input);
        orderingEnabled = result.orderingEnabled;
        const settings = await prisma.setting.findUniqueOrThrow({ where: { id: 1 } });
        const products = await prisma.product.findMany({ where: { id: { in: paid.map(l => l.productId) }, status: { not: 'ARCHIVED' } }, include: { flavors: true } });
        validateFlavors(paid, Object.fromEntries(products.map(p => [p.id, p])));
        const byId = new Map(products.map(p => [p.id, p]));
        const pricing = priceCart(paid.flatMap(l => { const p = byId.get(l.productId); return p ? [{ ...l, ...currentLinePrice(l,p) }] : []; }), body.fulfillment, settings);
        const discountCents = validPreview?.partDate === part.pickupDate ? validPreview.discountCents : 0;
        const day = result.dates.find(d => d.date === part.pickupDate);
        parts.push({ pickupDate: part.pickupDate, state: day?.state ?? 'DATE_CLOSED',
          ...(day?.state === 'AVAILABLE' ? { cutoffAt: day.cutoffAt.toISOString(), cutoffLabel: day.cutoffLabel } : {}),
          cartProblems: cartProblems(paid, input.products, input.maxQtyPerItem),
          pricing: { ...pricing, discountCents, totalCents: pricing.totalCents - discountCents } });
      }
      return NextResponse.json({ couponPreview, orderingEnabled, parts, pricing: {
        subtotalCents: parts.reduce((n,p) => n+p.pricing.subtotalCents,0), deliveryFeeCents: parts.reduce((n,p) => n+p.pricing.deliveryFeeCents,0),
        discountCents: validPreview?.discountCents ?? 0, totalCents: parts.reduce((n,p) => n+p.pricing.totalCents,0),
      } });
    }
    const input = await loadAvailabilityInput(prisma, { cart: [...cart,...(validPreview?.gift ?? [])], fulfillment: body.fulfillment, now });
    const result = listAvailability(input);
    // Gifts affect date capacity, not the paid cart's purchase limit. Never suggest
    // removing/splitting a server-owned gift through the ordinary cart hints.
    if (validPreview) {
      result.cartProblems = cartProblems(cart, input.products, input.maxQtyPerItem);
      result.dates = result.dates.filter(d => d.date <= validPreview.pickupEndDate);
      if (validPreview.gift.length) for (const d of result.dates) delete d.hints;
    }

    // Unknown and archived products are not priced; cartProblems already reports them.
    const [settings, products] = await Promise.all([
      prisma.setting.findUniqueOrThrow({
        where: { id: 1 },
        select: { deliveryFeeCents: true, freeDeliveryMinCents: true },
      }),
      prisma.product.findMany({
        where: { id: { in: cart.map((l) => l.productId) }, status: { not: "ARCHIVED" } },
        include: { flavors: true },
      }),
    ]);
    const byId = new Map(products.map((p) => [p.id, p]));
    validateFlavors(cart, Object.fromEntries(products.map(p => [p.id, p])));
    const pricing = priceCart(
      cart.flatMap((l) => {
        const p = byId.get(l.productId);
        return p
          ? [
              {
                productId: l.productId,
                qty: l.qty,
                ...currentLinePrice(l, p),
              },
            ]
          : [];
      }),
      body.fulfillment,
      settings,
    );

    return NextResponse.json({
      couponPreview,
      orderingEnabled: result.orderingEnabled,
      pricing: {
        subtotalCents: pricing.subtotalCents,
        deliveryFeeCents: pricing.deliveryFeeCents,
        discountCents: validPreview?.discountCents ?? 0,
        totalCents: validPreview?.totalCents ?? pricing.totalCents,
        freeDeliveryGapCents: pricing.freeDeliveryGapCents,
      },
      cartProblems: result.cartProblems,
      dates: result.dates.map((d) =>
        d.state === "AVAILABLE"
          ? { groupPools: d.groupPools, stockLots: d.stockLots, date: d.date, soldOutFlavorIds: d.soldOutFlavorIds, state: d.state, cutoffAt: d.cutoffAt.toISOString(), cutoffLabel: d.cutoffLabel }
          : d.hints
            ? { groupPools: d.groupPools, stockLots: d.stockLots, date: d.date, soldOutFlavorIds: d.soldOutFlavorIds, state: d.state, hints: d.hints }
            : { groupPools: d.groupPools, stockLots: d.stockLots, date: d.date, soldOutFlavorIds: d.soldOutFlavorIds, state: d.state },
      ),
    });
  } catch (e) {
    return jsonError(e);
  }
}
