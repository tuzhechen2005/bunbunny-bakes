import { isDrawCodeRetired } from "./draw";
import { poolProgress } from "./groupStock";
import { orderCoins } from "@/domain/economy";
// GET /api/o/{token} data (API_SPEC §2, DATA_MODEL §2 "顾客看到的状态").
// Exactly the fields the order page needs: no ids, no wechatId, no payment fields,
// no raw timestamps, no internal status enum beyond `statusKind`.

import { copy } from "@/copy";
import { dayLabel } from "@/domain/dates";
import { cutoffLabel } from "@/domain/cutoff";
import { customerCanCancel, customerStatusText } from "@/domain/status";
import { OCCUPYING_STATUSES, type OrderStatus } from "@/domain/types";
import type { DbClient, Tx } from "./db";
import { fromDbDate } from "./dbDates";
import { AppError } from "./errors";
import { isWellFormedViewToken } from "./http";

export type StatusKind = "PENDING" | "CONFIRMED" | "BAKING" | "READY" | "COMPLETED" | "CANCELLED";

export interface CustomerOrderView {
  parts?: (Omit<CustomerOrderView, "parts"> & { cutoffAt: string })[];
  drawCode: string | null;
  drawUsed: boolean;
  drawState: "NEW" | "SPUN" | "RETIRED";
  orderNo: string;
  /** `imageUrl`: the public product photo (null: none, or the product is gone). */
  items: { isGift?: boolean; poolStatus?: string | null; ifNotFormed?: "CONTACT" | "CANCEL" | null; stock?: true; willBake?: boolean; flavorName: string | null; name: string; qty: number; lineTotalCents: number; imageUrl: string | null }[];
  coinsOnPickup: number;
  discountCents: number;
  subtotalCents: number;
  deliveryFeeCents: number;
  totalCents: number;
  pickupDate: string;
  pickupDateLabel: string;
  fulfillment: "PICKUP" | "DELIVERY";
  statusText: string;
  statusKind: StatusKind;
  ownerWechatId: string;
  pickupNote: string | null;
  canCancel: boolean;
  cancelDeadlineLabel: string | null;
  note: string | null;
}

export function statusKindOf(status: OrderStatus): StatusKind {
  switch (status) {
    case "NEW":
    case "CONTACTED":
      return "PENDING";
    case "CONFIRMED":
    case "BAKING":
    case "READY":
    case "COMPLETED":
      return status;
    case "CANCELLED":
    case "REJECTED":
      return "CANCELLED";
  }
}

/** "10/29 周四 20:00 截止" -> "10/29 周四 20:00" (the template adds its own wording). */
function deadlineWithoutSuffix(cutoffAt: Date): string {
  return cutoffLabel(cutoffAt).replace(/\s*截止$/, "");
}

/** Unknown and malformed tokens both throw the same NOT_FOUND. */
async function getCustomerPartView(
  db: DbClient | Tx,
  token: string,
  now: Date,
): Promise<CustomerOrderView> {
  if (!isWellFormedViewToken(token)) throw new AppError("NOT_FOUND");
  const order = await db.order.findUnique({
    where: { viewToken: token },
    select: {
      id: true, createdAt: true, drawCode: {select:{id:true,orderId:true,code:true,usedAt:true}},
      orderNo: true,
      status: true,
      fulfillment: true,
      pickupDate: true,
      discountCents: true,
      subtotalCents: true,
      deliveryFeeCents: true,
      totalCents: true,
      note: true,
      cutoffAt: true,
      items: {
        orderBy: { id: "asc" },
        select: { isGift: true, flavorId: true, ifNotFormed: true, stockLotId: true, productId: true, nameSnapshot: true, flavorName: true, qty: true, lineTotalCents: true },
      },
    },
  });
  if (!order) throw new AppError("NOT_FOUND");

  const settings = await db.setting.findUnique({ where: { id: 1 } });
  if (!settings) throw new Error("Setting row (id = 1) is missing; run `npm run db:seed`");
  const products = await db.product.findMany({
    where: { id: { in: order.items.map((i) => i.productId) } },
    select: { saleMode: true, id: true, capacityMode: true, sortOrder: true, imageUrl: true },
  });
  const mode = new Map(products.map((p) => [p.id, p.capacityMode]));
  const imageOf = new Map(products.map((p) => [p.id, p.imageUrl]));
  const sortOf = new Map(products.map((p) => [p.id, p.sortOrder]));
  // Stable display order: product sortOrder, then name (a gone product sorts last).
  const sortedItems = [...order.items].sort(
    (a, b) =>
      (sortOf.get(a.productId) ?? Number.MAX_SAFE_INTEGER) - (sortOf.get(b.productId) ?? Number.MAX_SAFE_INTEGER) ||
      (a.nameSnapshot < b.nameSnapshot ? -1 : a.nameSnapshot > b.nameSnapshot ? 1 : 0),
  );
  // Current product modes; a product that no longer exists counts as dough.
  const hasDoughItem = order.items.some((i) => mode.get(i.productId) !== "INDEPENDENT");

  const canCancel = customerCanCancel(order.status, now, order.cutoffAt);
  const pickupDate = fromDbDate(order.pickupDate);
  const progress = new Map<string, { poolStatus: string; willBake: boolean }>();
  for (const i of sortedItems) if (!i.stockLotId && products.find(p => p.id === i.productId)?.saleMode === "GROUP") {
    const pool = await poolProgress(db, {date:pickupDate,productId:i.productId,flavorId:i.flavorId},now);
    const product = await db.product.findUniqueOrThrow({ where: { id: i.productId } });
    const earlier = await db.orderItem.aggregate({ where: {
      productId: i.productId, flavorId: i.flavorId, stockLotId: null,
      order: { pickupDate: order.pickupDate, status: { in: [...OCCUPYING_STATUSES] }, OR: [{ createdAt: { lt: order.createdAt } }, { createdAt: order.createdAt, id: { lt: order.id } }] },
    }, _sum: { qty: true } });
    const willBake = OCCUPYING_STATUSES.includes(order.status) && (pool.status === "FORMED" || pool.status === "CONFIRMED" || (pool.decision !== "FAILED" && (earlier._sum.qty ?? 0) + i.qty <= pool.fullCakes * product.batchYield!));
    progress.set(`${i.productId}:${i.flavorId ?? ""}`, { poolStatus: pool.status, willBake });
  }
  return {
    drawCode: order.drawCode?.code ?? null,
    drawUsed: !!order.drawCode?.usedAt,
    drawState: order.drawCode && await isDrawCodeRetired(db, order.drawCode) ? "RETIRED" : order.drawCode?.usedAt ? "SPUN" : "NEW",
    orderNo: order.orderNo,
    items: sortedItems.map((i) => ({
      ...(!i.stockLotId && progress.has(`${i.productId}:${i.flavorId ?? ""}`) ? {...progress.get(`${i.productId}:${i.flavorId ?? ""}`),ifNotFormed:i.ifNotFormed} : {}),
      ...(i.stockLotId ? {stock:true as const} : {}),
      ...(i.isGift ? {isGift:true} : {}),
      name: i.nameSnapshot,
      flavorName: i.flavorName,
      qty: i.qty,
      lineTotalCents: i.lineTotalCents,
      imageUrl: imageOf.get(i.productId) ?? null,
    })),
    coinsOnPickup: order.status === "CANCELLED" || order.status === "REJECTED" ? 0 : orderCoins(order.subtotalCents),
    discountCents: order.discountCents,
    subtotalCents: order.subtotalCents,
    deliveryFeeCents: order.deliveryFeeCents,
    totalCents: order.totalCents,
    pickupDate,
    pickupDateLabel: dayLabel(pickupDate),
    fulfillment: order.fulfillment,
    statusText: customerStatusText({
      status: order.status,
      fulfillment: order.fulfillment,
      hasDoughItem,
      ownerWechatId: settings.ownerWechatId,
      bakingTextBread: settings.bakingTextBread,
      bakingTextOther: settings.bakingTextOther,
    }),
    statusKind: statusKindOf(order.status),
    ownerWechatId: settings.ownerWechatId,
    pickupNote: settings.pickupNote || null,
    canCancel,
    cancelDeadlineLabel: canCancel
      ? copy.customer.order.cancelDeadline.replace("{label}", deadlineWithoutSuffix(order.cutoffAt))
      : null,
    note: order.note,
  };
}


export async function getCustomerOrderView(db: DbClient, token: string, now: Date): Promise<CustomerOrderView> {
  if (!isWellFormedViewToken(token)) throw new AppError('NOT_FOUND');
  const head = await db.order.findUnique({ where: { viewToken: token }, select: { groupId: true } });
  if (!head) throw new AppError('NOT_FOUND');
  if (!head.groupId) return getCustomerPartView(db, token, now);
  return db.$transaction(async tx => {
    const rows = await tx.order.findMany({ where: { groupId: head.groupId }, orderBy: [{ pickupDate: 'asc' }, { seq: 'asc' }] });
    const parts = await Promise.all(rows.map(async p => ({ ...await getCustomerPartView(tx, p.viewToken, now), cutoffAt: p.cutoffAt.toISOString() })));
    const live = parts.filter(p => p.statusKind !== 'CANCELLED');
    const draw = parts.find(p => p.drawCode) ?? parts[0];
    return { ...parts[0], parts, totalCents: live.reduce((sum, p) => sum + p.totalCents, 0),
      subtotalCents: live.reduce((sum, p) => sum + p.subtotalCents, 0), discountCents: live.reduce((sum, p) => sum + p.discountCents, 0),
      deliveryFeeCents: live.reduce((sum, p) => sum + p.deliveryFeeCents, 0), canCancel: live.some(p => p.canCancel),
      cancelDeadlineLabel: live.find(p => p.canCancel)?.cancelDeadlineLabel ?? null,
      coinsOnPickup: live.reduce((sum, p) => sum + p.coinsOnPickup, 0),
      drawCode: draw.drawCode, drawUsed: draw.drawUsed, drawState: draw.drawState };
  }, { isolationLevel: 'RepeatableRead', maxWait: 20_000, timeout: 20_000 });
}
