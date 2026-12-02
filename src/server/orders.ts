import { randomUUID } from "node:crypto";
import { findOrderCoupon, couponGift, orderCouponPricing, redeemOrderCoupon, validateOrderGift } from './drawOrder';
import type { DrawCoupon } from '@/generated/prisma/client';
import { validateStock, validateGroupChoices } from "./groupStock";
// Order creation transactions (DATA_MODEL.md §4; CAPACITY_RULES.md §6–§8; D37, D38).
//
// Every create runs in ONE interactive transaction at READ COMMITTED that first locks the
// pickup date's OpenDate row (`SELECT … FOR UPDATE`). All creates for one day queue on that
// lock, so the capacity check and the insert can never interleave with another create.

import { mergeCartLines as mergeLines, productQuantities } from "@/domain/cart";
import { lockCartProducts, validateFlavors, currentLinePrice } from "./flavorPricing";
import { suggestNextDate, cartProblems } from "@/domain/availability";
import { checkDay } from "@/domain/capacity";
import { cutoffAt as computeCutoffAt, isBeforeCutoff, leadDaysOf } from "@/domain/cutoff";
import { compareLocalDate, localDateOf } from "@/domain/dates";
import { priceCart } from "@/domain/pricing";
import { weekdayViolations } from "@/domain/weekdays";
import type { CartLine, Fulfillment, LocalDate, Violation } from "@/domain/types";
import { copy } from "@/copy";
import { Prisma } from "@/generated/prisma/client";
import type { Setting } from "@/generated/prisma/client";
import { writeAudit } from "./audit";
import { loadAvailabilityInput } from "./availabilityData";
import {
  loadDayContext,
  loadProductMap,
  loadSettings,
  lockOpenDate,
  lockOpenDates,
  type ProductInfoMap,
} from "./day";
import type { DbClient, Tx } from "./db";
import { fromDbDate, toDbDate } from "./dbDates";
import { AppError, isAppError } from "./errors";
import { adminOrderSchema, customerOrderSchema, parseOrThrow, multiCustomerOrderSchema, multiAdminOrderSchema } from "./orderSchemas";
import { enqueueNotification } from "./outbox";
import { allocateSeq } from "./seq";
import { newViewToken } from "./tokens";

export interface CreateOrderInput {
  couponCode?: string | null;
  giftFlavorId?: string | null;
  items: CartLine[];
  pickupDate: LocalDate;
  fulfillment: Fulfillment;
  wechatId: string;
  note?: string | null;
  idempotencyKey?: string | null;
  /** sha256(ip + secret) computed by the route (src/server/tokens.ts hashIp); null skips the IP limit. */
  ipHash?: string | null;
}

export interface CreatedOrder {
  parts?: { pickupDate: string; orderNo: string }[];
  id: string;
  orderNo: string;
  viewToken: string;
  /** The NEW_ORDER outbox row to send after commit; null for single-day admin orders and replays. */
  notificationId: string | null;
  /** true when an existing order was returned for a repeated idempotencyKey (HTTP 200). */
  replayed: boolean;
}

export interface AdminCreateInput extends Omit<CreateOrderInput, "idempotencyKey" | "ipHash"> {
  override?: boolean;
  reason?: string | null;
}

/** Long enough for 20-way contention on one day's lock. */
const TX_OPTIONS = { maxWait: 20_000, timeout: 20_000 } as const;

/** D86: at most 5 orders per IP per rolling 10 minutes (replaces D38's 3 per hour). */
const IP_LIMIT_PER_WINDOW = 5;
/** D38: at most 2 unconfirmed (NEW / CONTACTED) orders per WeChat id per pickup date. */
const WECHAT_UNCONFIRMED_LIMIT = 2;
const IP_WINDOW_MS = 10 * 60 * 1000;

export { mergeCartLines as mergeLines } from "@/domain/cart";

function has(map: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(map, key);
}

/** Cutoff of the merged cart for the pickup date (stored on the order). */
function cartCutoff(cart: CartLine[], date: LocalDate, products: ProductInfoMap, settings: Setting): Date {
  return computeCutoffAt(date, leadDaysOf(cart, products), settings.cutoffTime);
}

interface InsertInput {
  groupId?: string;
  coupon?: DrawCoupon | null;
  gift?: CartLine[];
  date: LocalDate;
  cart: CartLine[];
  fulfillment: Fulfillment;
  wechatId: string;
  note: string | null;
  products: ProductInfoMap;
  settings: Setting;
  cutoffAt: Date;
  now: Date;
  source: "WEB" | "ADMIN";
  idempotencyKey: string | null;
  ipHash: string | null;
}

/** Prices from CURRENT product prices (snapshotted), allocates seq, inserts Order + items + audit. */
async function insertOrder(tx: Tx, input: InsertInput) {
  const { date, cart, fulfillment, products, settings, now, source } = input;
  const lines = cart.map((l) => {
    const p = products[l.productId];
    return {
      productId: l.productId,
      stockLotId: l.stockLotId ?? null,
      ifNotFormed: l.ifNotFormed ?? null,
      qty: l.qty,
      name: p.name,
      ...currentLinePrice(l, p),
    };
  });
  const pricing = priceCart(lines, fulfillment, {
    deliveryFeeCents: settings.deliveryFeeCents,
    freeDeliveryMinCents: settings.freeDeliveryMinCents,
  });

  const couponPricing = orderCouponPricing(input.coupon ?? null, pricing.subtotalCents, pricing.deliveryFeeCents);
  const gifts = (input.gift ?? []).map(l => ({
    productId: l.productId,
    flavorId: l.flavorId,
    flavorName: currentLinePrice(l, products[l.productId]).flavorName,
    nameSnapshot: `${copy.customer.thanksgiving.giftLine} · ${products[l.productId].name}`,
    qty: l.qty,
    unitPriceCents: 0,
    bundleSize: 1,
    bundlePriceCents: null,
    lineTotalCents: 0,
    isGift: true,
  }));
  const { seq, orderNo } = await allocateSeq(tx, date);
  const viewToken = newViewToken();
  const isAdmin = source === "ADMIN";

  const order = await tx.order.create({
    data: {
      groupId: input.groupId,
      pickupDate: toDbDate(date),
      seq,
      orderNo,
      viewToken,
      wechatId: input.wechatId,
      fulfillment,
      status: isAdmin ? "CONFIRMED" : "NEW",
      confirmedAt: isAdmin ? now : null,
      subtotalCents: pricing.subtotalCents,
      deliveryFeeCents: pricing.deliveryFeeCents,
      totalCents: couponPricing.totalCents,
      discountCents: couponPricing.discountCents,
      couponId: input.coupon?.id ?? null,
      note: input.note,
      cutoffAt: input.cutoffAt,
      source,
      idempotencyKey: input.idempotencyKey,
      ipHash: input.ipHash,
      createdAt: now,
      updatedAt: now,
      items: {
        create: [...lines.map((l, i) => ({
          stockLotId: l.stockLotId,
          ifNotFormed: l.ifNotFormed,
          productId: l.productId,
          flavorId: l.flavorId,
          flavorName: l.flavorName,
          nameSnapshot: l.name,
          qty: l.qty,
          unitPriceCents: l.price.unitPriceCents,
          bundleSize: l.price.bundleSize,
          bundlePriceCents: l.price.bundlePriceCents,
          lineTotalCents: pricing.lines[i].lineTotalCents,
        })), ...gifts],
      },
    },
    select: { id: true, orderNo: true, viewToken: true, status: true },
  });

  await writeAudit(tx, {
    actor: isAdmin ? "ADMIN" : "CUSTOMER",
    action: "order.create",
    entityType: "Order",
    entityId: order.id,
    after: {
      orderNo,
      pickupDate: date,
      status: order.status,
      source,
      fulfillment,
      wechatId: input.wechatId,
      note: input.note,
      items: lines.map((l, i) => ({
        stockLotId: l.stockLotId,
        ifNotFormed: l.ifNotFormed,
        productId: l.productId,
        flavorId: l.flavorId,
        flavorName: l.flavorName,
        name: l.name,
        qty: l.qty,
        lineTotalCents: pricing.lines[i].lineTotalCents,
      })),
      subtotalCents: pricing.subtotalCents,
      deliveryFeeCents: pricing.deliveryFeeCents,
      totalCents: couponPricing.totalCents,
      discountCents: couponPricing.discountCents,
      couponId: input.coupon?.id ?? null,
      ...(gifts.length ? { gifts } : {}),
      cutoffAt: input.cutoffAt,
    },
    at: now,
  });

  if (input.coupon) await redeemOrderCoupon(tx,input.coupon,order.id,now);
  return order;
}

function isUniqueViolation(e: unknown): boolean {
  return e instanceof Prisma.PrismaClientKnownRequestError && e.code === "P2002";
}

/**
 * The order already created with this idempotencyKey, as a replay, or null if there is none.
 * Privacy (CLAUDE.md rule 8): the viewToken is handed back only when the request names the
 * same wechatId and pickupDate as the stored order. A key reused by anything else (a buggy
 * frontend, a stale key, another person) gets a generic VALIDATION and learns nothing.
 */
async function replayByIdempotencyKey(
  client: DbClient | Tx,
  key: string,
  request: { wechatId: string; pickupDate: LocalDate },
): Promise<CreatedOrder | null> {
  const existing = await client.order.findUnique({
    where: { idempotencyKey: key },
    select: { id: true, orderNo: true, viewToken: true, wechatId: true, pickupDate: true, groupId: true },
  });
  if (!existing) return null;
  if (existing.groupId || existing.wechatId !== request.wechatId || fromDbDate(existing.pickupDate) !== request.pickupDate) {
    throw new AppError("VALIDATION", { message: copy.errors.fallback, extra: { fields: {} } });
  }
  return { id: existing.id, orderNo: existing.orderNo, viewToken: existing.viewToken, notificationId: null, replayed: true };
}

/** First DOUGH/PRODUCT violation -> FULL; DELIVERY/DELIVERY_DISABLED -> DELIVERY_FULL. */
function capacityError(violations: Violation[]): AppError | null {
  const flavor = violations.find(v => v.kind === "PRODUCT" && v.flavorId);
  if (flavor?.kind === "PRODUCT" && flavor.flavorId) return new AppError("FLAVOR_FULL", { extra: { flavorId: flavor.flavorId, productId: flavor.productId } });
  if (violations.some((v) => v.kind === "DOUGH" || v.kind === "PRODUCT")) return new AppError("FULL");
  if (violations.length > 0) return new AppError("DELIVERY_FULL");
  return null;
}

/**
 * Customer order (POST /api/orders). Throws AppError with API_SPEC §1 codes.
 * `now` is supplied by the caller (route: `new Date()`).
 */
async function createCustomerPart(
  db: DbClient,
  input: CreateOrderInput,
  now: Date,
  context?: PartContext,
): Promise<CreatedOrder> {
  const { ipHash: rawIpHash, ...rest } = input;
  const data = parseOrThrow(customerOrderSchema, rest);
  const ipHash = rawIpHash ?? null;
  const date = data.pickupDate;
  const cart = mergeLines(data.items);
  const key = data.idempotencyKey;

  try {
    return await partTransaction(db, context, async (tx) => {
      if (key) {
        const lockKey = `order-key:${key}`;
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`;
      }
      // 1. Lock the day. Everything below sees the committed state of earlier creates.
      const openDate = await lockOpenDate(tx, date);

      // 2. Idempotent replay: no new writes.
      if (key) {
        const existing = await replayByIdempotencyKey(tx, key, { wechatId: data.wechatId, pickupDate: date });
        if (existing) return existing;
      }

      // 3. Ordering switch.
      const settings = await loadSettings(tx);
      if (!settings.orderingEnabled) throw new AppError("ORDERING_DISABLED");

      // 4. Date: must exist, be open, and be after today (Chicago).
      if (!openDate || !openDate.isOpen || compareLocalDate(date, localDateOf(now)) < 0 || (date === localDateOf(now) && !cart.some(l => l.stockLotId))) {
        throw new AppError("DATE_CLOSED");
      }

      // 5. Products and the per-item max (on merged quantities).
      const coupon = context?.coupon ?? (data.couponCode ? await findOrderCoupon(tx,data.couponCode,data.wechatId,date,now) : null);
      const gift = couponGift(coupon,data.giftFlavorId);
      const capacityCart = [...cart,...gift];
      await lockCartProducts(tx, capacityCart);
      const products = await loadProductMap(tx);
      const unavailable = capacityCart.filter(
        (l) => !has(products, l.productId) || products[l.productId].status !== "ACTIVE",
      );
      if (unavailable.length) {
        throw new AppError("PRODUCT_UNAVAILABLE", {
          extra: { productIds: unavailable.map((l) => l.productId) },
        });
      }
      validateFlavors(capacityCart, products);
      validateGroupChoices(cart, products);
      if (date === localDateOf(now) && capacityCart.some(l => !l.stockLotId)) throw new AppError('CUTOFF_PASSED');
      validateOrderGift(gift, cart, products);
      for (const line of capacityCart) if (!line.stockLotId && products[line.productId]?.saleMode === 'GROUP') {
        const failed = await tx.groupPool.findFirst({ where: { date: toDbDate(date), productId: line.productId, flavorId: line.flavorId ?? null, decision: 'FAILED' } });
        if (failed) throw new AppError('FULL');
      }
      const overMax = [...productQuantities(cart)]
        .filter(([, qty]) => qty > settings.maxQtyPerItem)
        .map(([productId]) => ({ productId }));
      if (overMax.length) {
        throw new AppError("QTY_LIMIT", { extra: { productIds: overMax.map((l) => l.productId) } });
      }

      // 6. Cutoff: now < cutoff, strictly.
      const preorder = capacityCart.filter(l => !l.stockLotId);
      const preorderCutoff = preorder.length ? cartCutoff(preorder, date, products, settings) : null;
      if (preorderCutoff && !isBeforeCutoff(now, preorderCutoff)) throw new AppError("CUTOFF_PASSED");
      const stockCutoff = await validateStock(tx, date, cart, now);
      const cutoffAt = preorderCutoff ?? stockCutoff!;
      if (!isBeforeCutoff(now, cutoffAt)) throw new AppError("CUTOFF_PASSED");

      // 6b. Pickup weekdays (D115): checked under the day lock, before capacity.
      const weekday = weekdayViolations(date, capacityCart, products);
      if (weekday.length) {
        throw new AppError("WEEKDAY_UNAVAILABLE", { extra: { productIds: weekday.map((v) => v.productId) } });
      }

      // 7. Rate limits (D38, D86).
      if (ipHash) {
        const rlKey = `order_ip:${ipHash}`;
        // Serialize orders from one IP across dates (the day lock alone does not).
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${rlKey}, 0))`;
        const hits = await tx.rateLimitHit.count({
          where: { key: rlKey, at: { gt: new Date(now.getTime() - IP_WINDOW_MS) } },
        });
        if (hits >= IP_LIMIT_PER_WINDOW) throw new AppError("RATE_LIMITED");
      }
      const unconfirmed = await tx.order.count({
        where: {
          // D92: WeChat ids are compared without regard to letter case.
          wechatId: { equals: data.wechatId, mode: "insensitive" },
          pickupDate: toDbDate(date),
          status: { in: ["NEW", "CONTACTED"] },
        },
      });
      if (unconfirmed >= WECHAT_UNCONFIRMED_LIMIT) throw new AppError("RATE_LIMITED");

      // 8. Capacity: recompute the whole day with the candidate merged in.
      const day = await loadDayContext(tx, date, settings, products);
      const check = checkDay({
        date,
        existing: day.orders,
        candidate: { items: capacityCart, fulfillment: data.fulfillment },
        products,
        limits: day.limits,
      });
      const capErr = capacityError(check.violations);
      if (capErr) throw capErr;

      // 9. Writes.
      const order = await insertOrder(tx, {
        groupId: context?.groupId,
        date,
        cart, coupon, gift,
        fulfillment: data.fulfillment,
        wechatId: data.wechatId,
        note: data.note,
        products,
        settings,
        cutoffAt,
        now,
        source: "WEB",
        idempotencyKey: key,
        ipHash,
      });
      if (ipHash) {
        await tx.rateLimitHit.create({ data: { key: `order_ip:${ipHash}`, at: now } });
      }
      const notification = context ? null : await enqueueNotification(tx, {
        kind: "NEW_ORDER",
        dedupeKey: `new_order:${order.id}`,
        payload: { orderId: order.id },
        now,
      });

      return {
        id: order.id,
        orderNo: order.orderNo,
        viewToken: order.viewToken,
        notificationId: notification?.created ? notification.id : null,
        replayed: false,
      };
    });
  } catch (e) {
    if (!context && isAppError(e) && e.code === "FULL") {
      // Display only, computed after the rollback without locks (DATA_MODEL §4 step 6).
      // A failure here must not turn FULL into a 500: fall back to "no suggestion".
      let suggestion: LocalDate | null = null;
      try {
        const coupon = data.couponCode ? await findOrderCoupon(db, data.couponCode, data.wechatId, date, now) : null;
        const avail = await loadAvailabilityInput(db, { cart: [...cart, ...couponGift(coupon, data.giftFlavorId)], fulfillment: data.fulfillment, now });
        if (coupon) avail.days = avail.days.filter(d => d.date <= localDateOf(coupon.expiresAt));
        // Purchase limits apply to paid food only; gifts still consume day capacity.
        if (!cartProblems(cart, avail.products, avail.maxQtyPerItem).length) {
          avail.maxQtyPerItem = Math.max(avail.maxQtyPerItem, avail.cart.reduce((sum, line) => sum + line.qty, 0));
          suggestion = suggestNextDate(avail, date);
        }
      } catch (suggestionError) {
        console.error("createCustomerOrder: computing the FULL suggestion failed", suggestionError);
      }
      throw new AppError("FULL", {
        message: suggestion ? copy.errors.FULL : copy.errors.FULL_NO_SUGGESTION,
        extra: { suggestion },
      });
    }
    // The same key raced in under another day lock (a different pickup date): the winner's
    // order is replayed only if it matches this request, which a different date never does.
    if (key && isUniqueViolation(e)) {
      const existing = await replayByIdempotencyKey(db, key, { wechatId: data.wechatId, pickupDate: date });
      if (existing) return existing;
    }
    throw e;
  }
}

/**
 * Phone order entered by the owner (POST /api/admin/orders; CAPACITY_RULES §8).
 * No ordering switch, cutoff, per-item max, rate limit or idempotency. Starts CONFIRMED.
 * Capacity violations -> OVER_LIMIT with `extra.violations`, unless override + reason.
 */
async function createAdminPart(
  db: DbClient,
  input: AdminCreateInput,
  now: Date,
  context?: PartContext,
): Promise<CreatedOrder> {
  const data = parseOrThrow(adminOrderSchema, input);
  if (data.couponCode || data.giftFlavorId) throw new AppError("VALIDATION");
  const date = data.pickupDate;
  const cart = mergeLines(data.items);

  return partTransaction(db, context, async (tx) => {
    const openDate = await lockOpenDate(tx, date);
    // Same-day phone orders are allowed; past dates are not.
    if (!openDate || !openDate.isOpen || compareLocalDate(date, localDateOf(now)) < 0) {
      throw new AppError("DATE_CLOSED");
    }

    const settings = await loadSettings(tx);
    const coupon = context?.coupon ?? (data.couponCode ? await findOrderCoupon(tx,data.couponCode,data.wechatId,date,now) : null);
      const gift = couponGift(coupon,data.giftFlavorId);
      const capacityCart = [...cart,...gift];
      await lockCartProducts(tx, capacityCart);
    const products = await loadProductMap(tx);
    const unavailable = capacityCart.filter(
      (l) => !has(products, l.productId) || products[l.productId].status === "ARCHIVED",
    );
    if (unavailable.length) {
      throw new AppError("PRODUCT_UNAVAILABLE", {
        extra: { productIds: unavailable.map((l) => l.productId) },
      });
    }

    validateFlavors(capacityCart, products);
    validateOrderGift(gift, cart, products);
    validateGroupChoices(cart, products);
    const stockCutoff = await validateStock(tx, date, cart, now);
    const day = await loadDayContext(tx, date, settings, products);
    // Weekday restrictions (D115) are overridable like capacity, with the same reason flow.
    const violations: Violation[] = [
      ...weekdayViolations(date, capacityCart, products),
      ...checkDay({
        date,
        existing: day.orders,
        candidate: { items: capacityCart, fulfillment: data.fulfillment },
        products,
        limits: day.limits,
      }).violations,
    ];
    const overridden = violations.length > 0;
    if (overridden && !data.override) {
      throw new AppError("OVER_LIMIT", { extra: { violations } });
    }

    // Stored for reference; the owner is never bound by it.
    const preorder = capacityCart.filter(l => !l.stockLotId);
    const cutoffAt = preorder.length ? cartCutoff(preorder, date, products, settings) : stockCutoff!;
    const order = await insertOrder(tx, {
      groupId: context?.groupId,
      date,
      cart, coupon, gift,
      fulfillment: data.fulfillment,
      wechatId: data.wechatId,
      note: data.note,
      products,
      settings,
      cutoffAt,
      now,
      source: "ADMIN",
      idempotencyKey: null,
      ipHash: null,
    });
    if (overridden) {
      await writeAudit(tx, {
        actor: "ADMIN",
        action: "order.override",
        entityType: "Order",
        entityId: order.id,
        after: { violations },
        reason: data.reason,
        at: now,
      });
    }
    return {
      id: order.id,
      orderNo: order.orderNo,
      viewToken: order.viewToken,
      notificationId: null,
      replayed: false,
    };
  });
}


interface PartContext { tx: Tx; groupId: string; coupon: DrawCoupon | null }
function partTransaction<T>(db: DbClient, context: PartContext | undefined, fn: (tx: Tx) => Promise<T>): Promise<T> {
  return context ? fn(context.tx) : db.$transaction(fn, TX_OPTIONS);
}
export interface MultiOrderInput extends Omit<CreateOrderInput, "items" | "pickupDate"> {
  parts: { pickupDate: LocalDate; items: CartLine[]; override?: boolean; reason?: string | null }[];
  idempotencyKey: string;
}
export async function createCustomerOrder(db: DbClient, input: CreateOrderInput | MultiOrderInput, now: Date): Promise<CreatedOrder> {
  return 'parts' in input ? createOrderGroup(db, input, now, false) : createCustomerPart(db, input, now);
}
export async function createAdminOrder(db: DbClient, input: AdminCreateInput | MultiOrderInput, now: Date): Promise<CreatedOrder> {
  return 'parts' in input ? createOrderGroup(db, input, now, true) : createAdminPart(db, input, now);
}

async function createOrderGroup(db: DbClient, input: MultiOrderInput, now: Date, admin: boolean): Promise<CreatedOrder> {
  const data = admin ? parseOrThrow(multiAdminOrderSchema, input) : parseOrThrow(multiCustomerOrderSchema, input);
  const parts = [...data.parts].sort((a, b) => a.pickupDate.localeCompare(b.pickupDate));
  return db.$transaction(async tx => {
    // Serialize key reuse even when a retry supplies different dates.
    const key = `order-key:${data.idempotencyKey}`;
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    const existing = await tx.order.findUnique({ where: { idempotencyKey: data.idempotencyKey } });
    if (existing) {
      const siblings = existing.groupId ? await tx.order.findMany({ where: { groupId: existing.groupId }, orderBy: [{ pickupDate: 'asc' }, { seq: 'asc' }] }) : [];
      if (!siblings.length || existing.wechatId !== data.wechatId || existing.source !== (admin ? 'ADMIN' : 'WEB') ||
          siblings.map(p => fromDbDate(p.pickupDate)).join() !== parts.map(p => p.pickupDate).join()) throw new AppError('VALIDATION');
      return { id: siblings[0].id, orderNo: siblings[0].orderNo, viewToken: siblings[0].viewToken, notificationId: null, replayed: true,
        parts: siblings.map(p => ({ pickupDate: fromDbDate(p.pickupDate), orderNo: p.orderNo })) };
    }
    const days = await lockOpenDates(tx, parts.map(p => p.pickupDate));
    const settings = await loadSettings(tx);
    if (!admin && !settings.orderingEnabled) throw new AppError('ORDERING_DISABLED', { extra: { pickupDate: parts[0].pickupDate } });
    for (const part of parts) {
      const date = part.pickupDate, open = days.get(date);
      if (!open?.isOpen || date < localDateOf(now) || (!admin && date === localDateOf(now) && !part.items.some(l => l.stockLotId))) {
        throw new AppError('DATE_CLOSED', { extra: { pickupDate: date } });
      }
    }
    const groupId = randomUUID();
    let coupon: DrawCoupon | null = null;
    let carrier = 0;
    if (data.couponCode) {
      // All pickup dates must be within the coupon's validity window.
      try { coupon = await findOrderCoupon(tx, data.couponCode, data.wechatId, parts.at(-1)!.pickupDate, now); }
      catch (e) { if (isAppError(e)) throw new AppError(e.code, { message: e.message, extra: { ...e.extra, pickupDate: parts.at(-1)!.pickupDate } }); throw e; }
      await lockCartProducts(tx, [...parts.flatMap(p => p.items), ...couponGift(coupon, data.giftFlavorId)]);
      const products = await loadProductMap(tx);
      const subtotals = parts.map(p => {
        try { return priceCart(mergeLines(p.items).map(l => {
        if (!products[l.productId]) throw new AppError('PRODUCT_UNAVAILABLE', { extra: { pickupDate: p.pickupDate } });
        return { ...l, ...currentLinePrice(l, products[l.productId]) };
        }), data.fulfillment, settings).subtotalCents; }
        catch (e) { if (isAppError(e)) throw new AppError(e.code, { message: e.message, extra: { ...e.extra, pickupDate: p.pickupDate } }); throw e; }
      });
      orderCouponPricing(coupon, subtotals.reduce((a, b) => a + b, 0), 0);
      if (coupon.kind === 'COUPON') carrier = subtotals.indexOf(Math.max(...subtotals));
      // Threshold has been checked on the group; the single carrier stores the benefit.
      coupon = { ...coupon, thresholdCents: 0 };
    }
    // Acquire the union in product-id order before any part can take a product lock.
    if (!coupon) await lockCartProducts(tx, parts.flatMap(p => p.items));
    const created: CreatedOrder[] = [];
    for (const [index, part] of parts.entries()) {
      try {
        const body = { ...data, ...part, couponCode: null, idempotencyKey: null, ipHash: index === 0 ? input.ipHash : null };
        const context = { tx, groupId, coupon: index === carrier ? coupon : null };
        created.push(admin ? await createAdminPart(db, body, now, context) : await createCustomerPart(db, body, now, context));
      } catch (e) {
        if (isAppError(e)) throw new AppError(e.code, { message: e.message, extra: { ...e.extra, pickupDate: part.pickupDate } });
        throw e;
      }
    }
    const first = created[0];
    await tx.order.update({ where: { id: first.id }, data: { idempotencyKey: data.idempotencyKey } });
    const notification = await enqueueNotification(tx, { kind: 'NEW_ORDER', dedupeKey: `new_order:${groupId}`, payload: { orderId: first.id }, now });
    return { ...first, notificationId: notification.created ? notification.id : null,
      parts: created.map((p, i) => ({ pickupDate: parts[i].pickupDate, orderNo: p.orderNo })) };
  }, TX_OPTIONS);
}
