"use client";

import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { TopBar } from "@/components/ui/TopBar";
import { focusRing } from "@/components/ui/focus";
import { copy } from "@/copy";
import { cart } from "@/lib/cart";
import { formatCents } from "@/domain/pricing";
import { useMotionPrefs } from "@/lib/motion/react";
import { myOrders } from "@/lib/myOrders";
import { pendingSave } from "@/lib/pendingSave";
import { CancelSection } from "./CancelSection";
import { NotFoundMessage } from "./NotFoundMessage";
import { OrderLoading } from "./OrderLoading";
import { OrderLinkCopy } from "./OrderLinkCopy";
import { OrderStage, savedBagItems } from "./OrderStage";
import "@/components/customer/thanksgiving/thanksgiving.css";
import { SaveLinkModal } from "./SaveLinkModal";
import { WechatBlock } from "./WechatBlock";
import { fill, type OrderViewData } from "./types";

const t = copy.customer.order;
/** Stagger index of a title / card that rises after the stamp. */
const rest = (i: number): CSSProperties => ({ ["--i" as string]: i });
/** The save-link dialog opens this long after the stamp lands (D89). */
const MODAL_DELAY_MS = 1300;
/** On a later visit (nothing is playing) it opens this long after the order has appeared. */
const MODAL_LATER_DELAY_MS = 500;

type LoadState =
  | { kind: "loading" }
  | { kind: "notFound" }
  | { kind: "failed" }
  | { kind: "ready"; order: OrderViewData };

/** Top bar plus a centred message, for the states that have no order to show. */
function Frame({ children }: { children: React.ReactNode }) {
  return (
    <div className="flex flex-col">
      <TopBar backHref="/" backLabel={copy.customer.brand.back} title={t.pageTitle} />
      {children}
    </div>
  );
}

/** The bread a split order left in the bag (written by checkout), only for this order's token. */
function readSplitRest(token: string): string | null {
  try {
    const raw = JSON.parse(sessionStorage.getItem("bunbunny:splitRest") ?? "null") as {
      token?: unknown;
      items?: { productId?: unknown; name?: unknown; qty?: unknown }[];
    } | null;
    if (!raw || raw.token !== token || !Array.isArray(raw.items)) return null;
    // Only while the bag still holds those items; once it does not, the note is dropped.
    const bag = cart.getItems();
    const held = raw.items.every((i) => bag.some((b) => b.productId === i.productId && b.qty >= (i.qty as number)));
    if (!held) {
      sessionStorage.removeItem("bunbunny:splitRest");
      return null;
    }
    const parts = raw.items.flatMap((i) =>
      typeof i?.name === "string" && typeof i.qty === "number" ? [fill(copy.customer.checkout.pieces, { n: i.qty, name: i.name })] : [],
    );
    return parts.length ? parts.join(copy.customer.checkout.pieceJoin) : null;
  } catch {
    return null;
  }
}

export function OrderPage() {
  const params = useParams<{ token: string }>();
  const token = params.token;
  const searchParams = useSearchParams();
  const router = useRouter();
  const pathname = usePathname();

  // Read ?new=1 once; the query is dropped right away so a refresh doesn't show the banner again.
  const [isNew] = useState(() => searchParams.get("new") === "1");
  const hasNewParam = searchParams.has("new");
  useEffect(() => {
    if (hasNewParam) router.replace(pathname, { scroll: false });
  }, [hasNewParam, pathname, router]);

  // Straight after ordering the bag is drawn from the bread checkout saved while the order loads.
  const [splitRest] = useState(() => readSplitRest(token));
  const [preBag] = useState(() => (isNew ? savedBagItems(token) : null));

  // The save-link dialog: due right after ordering, and again on every later visit until 我已保存
  // (D89). Checkout adds the token when the order is created; this covers a fresh view on its own.
  // The token is added once, when this page instance is created (an initializer, not an effect: a
  // preserved page that is shown again must not add it back after 我已保存).
  const [saveDue] = useState(() => {
    if (isNew) pendingSave.add(token);
    return isNew || pendingSave.has(token);
  });

  // The sequence (?new=1, full motion): the title and cards wait for the stamp impact.
  const { reduced } = useMotionPrefs();
  const [stamped, setStamped] = useState(false);
  const columnRef = useRef<HTMLDivElement>(null);
  const [modalDone, setModalDone] = useState(false);
  const [modalDue, setModalDue] = useState<"after-stamp" | "now" | null>(null);
  const onImpact = useCallback((played: boolean) => {
    setStamped(true);
    setModalDue(played ? "after-stamp" : "now");
  }, []);

  const [state, setState] = useState<LoadState>({ kind: "loading" });
  /** Set when the order on screen is known to be out of date (a cancel just succeeded). */
  const staleAfterCancel = useRef(false);
  const [justCancelled, setJustCancelled] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const response = await fetch(`/api/o/${encodeURIComponent(token)}`, { cache: "no-store" });
        if (!active) return;
        if (response.status === 404) {
          setState({ kind: "notFound" });
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const order = (await response.json()) as OrderViewData;
        if (!active) return;
        myOrders.record(token, order.orderNo, Date.now());
        setState({ kind: "ready", order });
      } catch {
        // A background re-fetch failure keeps the order on screen, except right after a
        // cancel: then the shown order is known to be stale, so offer a retry instead.
        if (!active) return;
        const keepStale = !staleAfterCancel.current;
        setState((prev) => (keepStale && prev.kind === "ready" ? prev : { kind: "failed" }));
      } finally {
        if (active) staleAfterCancel.current = false;
      }
    })();
    return () => {
      active = false;
    };
  }, [token, reloadKey]);

  const ready = state.kind === "ready";
  // Save-link dialog timing. Fresh order: ~1.3 s after the stamp lands (D89); with reduced motion,
  // or when the stamp cannot play, at once. Later visit: a moment after the order has appeared.
  const [delayElapsed, setDelayElapsed] = useState(false);
  useEffect(() => {
    if (!saveDue || !ready || modalDone) return;
    let delay: number;
    if (isNew) {
      if (reduced || modalDue !== "after-stamp") return;
      delay = MODAL_DELAY_MS;
    } else {
      delay = reduced ? 0 : MODAL_LATER_DELAY_MS;
    }
    const timer = setTimeout(() => setDelayElapsed(true), delay);
    return () => clearTimeout(timer);
  }, [saveDue, isNew, ready, reduced, modalDue, modalDone]);
  const modalOpen =
    saveDue && ready && !modalDone && (isNew ? reduced || modalDue === "now" || delayElapsed : delayElapsed);

  const reload = useCallback(() => setReloadKey((k) => k + 1), []);
  const retry = useCallback(() => {
    setState({ kind: "loading" });
    reload();
  }, [reload]);

  if (state.kind === "notFound") return <NotFoundMessage />;
  if (state.kind === "loading" && !preBag) {
    return (
      <Frame>
        <OrderLoading />
      </Frame>
    );
  }
  if (state.kind === "failed") {
    return (
      <Frame>
        <div className="flex flex-col items-center gap-4 px-4 py-16 text-center">
          <p role="alert" className="text-base font-semibold text-c-ink">
            {t.loadFailed}
          </p>
          <button
            type="button"
            onClick={retry}
            className={`min-h-11 rounded-full border-[1.5px] border-c-ink px-6 text-base font-bold text-c-ink ${focusRing}`}
          >
            {t.retry}
          </button>
        </div>
      </Frame>
    );
  }

  // Loading with a bag to show, or ready: one tree, so the bag stays put when the order arrives.
  const order = state.kind === "ready" ? state.order : null;
  const pending = order?.statusKind === "PENDING";
  const finished = order?.statusKind === "COMPLETED" || order?.statusKind === "CANCELLED";
  const showCancel = !!order && (order.canCancel || !finished);
  const showFee = !!order && (order.fulfillment === "DELIVERY" || order.deliveryFeeCents > 0);
  const parts = order?.parts && order.parts.length > 1 ? order.parts : null;
  const onCancelled = () => {
    setJustCancelled(true);
    staleAfterCancel.current = true;
    reload();
  };
  const itemRows = (items: OrderViewData["items"]) =>
    items.map((item, i) => (
      <li key={i} className="flex items-baseline justify-between gap-3 text-[14.5px] leading-8">
        <span className="min-w-0 break-words text-c-grey">
          {fill(t.itemLine, { name: item.flavorName ? `${item.name}${copy.customer.home.flavorJoin}${item.flavorName}` : item.name, qty: item.qty })}
          {item.poolStatus ? (
            <small className={`ml-2 text-xs font-semibold ${item.willBake ? "text-c-ink" : item.poolStatus === "FAILED" ? "text-c-red" : ""}`} data-testid="order-pool">
              {item.willBake ? copy.customer.group.orderFormed : item.poolStatus === "FAILED" ? copy.customer.group.orderFailed : copy.customer.group.orderOpen}
            </small>
          ) : item.isGift ? (
            <small className="ml-2 text-xs font-semibold text-c-red">{copy.customer.thanksgiving.giftLine}</small>
          ) : item.stock ? (
            <small className="ml-2 text-xs font-semibold">{copy.customer.group.stockTag}</small>
          ) : null}
        </span>
        <span className="shrink-0 font-num font-bold tabular-nums">{formatCents(item.lineTotalCents)}</span>
      </li>
    ));
  const seq = isNew && !reduced ? (stamped ? "show" : "hide") : undefined;

  return (
    <div
      ref={columnRef}
      data-seq={seq}
      className="flex flex-col overflow-x-clip pb-[calc(30px+env(safe-area-inset-bottom))]"
    >
      <TopBar backHref="/" backLabel={copy.customer.brand.back} title={t.pageTitle} />

      {modalOpen && <SaveLinkModal token={token} backgroundRef={columnRef} onDone={() => setModalDone(true)} />}

      <div className="flex flex-col px-5">
        {justCancelled && (
          <p role="status" className="mt-5 rounded-2xl bg-c-paper p-3 text-center text-[15px] font-bold">
            {t.cancelled}
          </p>
        )}

        <OrderStage order={order && parts ? { ...order, items: parts.flatMap((p) => p.items) } : order} token={token} preBag={preBag} fresh={isNew} shakeRef={columnRef} onImpact={onImpact} />

        {order && (
          <>
            {isNew && (
              <div data-rest="" style={rest(0)}>
                <h2
                  data-testid="new-title"
                  className="m-0 text-center font-display text-[32px] leading-[1.15] tracking-[-0.045em]"
                >
                  {t.newTitle}
                </h2>
                <p className="mt-2.5 text-center text-[15px] leading-normal font-medium text-c-grey">
                  {copy.customer.brand.receiptLast}
                </p>
              </div>
            )}

            <h1
              data-testid="status-text"
              data-rest=""
              style={rest(1)}
              className="m-0 mt-4 break-words text-center text-[17px] leading-normal font-bold tracking-normal"
            >
              {parts ? fill(t.multiTitle, { n: parts.length }) : order.statusText}
            </h1>

            <section data-testid="order-card" data-rest="" style={rest(2)} className="mt-6 rounded-[24px] bg-c-paper p-5">
              <div className="mb-2 flex flex-wrap items-center justify-between gap-x-3 gap-y-2 border-b border-dashed border-c-line pb-3.5">
                <span
                  data-testid="order-no"
                  aria-label={fill(t.orderNo, { orderNo: order.orderNo })}
                  className="whitespace-nowrap font-num text-[34px] leading-none font-bold tracking-[-0.01em]"
                >
                  {order.orderNo}
                </span>
                <b className="ml-auto shrink-0 text-right text-base leading-tight font-bold">
                  {parts ? null : (
                    <>
                      <span>{order.pickupDateLabel}</span>
                      <span aria-hidden="true"> · </span>
                    </>
                  )}
                  <span>{order.fulfillment === "DELIVERY" ? t.delivery : t.pickup}</span>
                </b>
              </div>
              {order.fulfillment === "PICKUP" && order.pickupNote && (
                <p className="mb-2 break-words text-[13px] leading-normal text-c-grey">{order.pickupNote}</p>
              )}
              {parts ? (
                parts.map((p) => (
                  <div key={p.pickupDate} className="border-b border-dashed border-c-line py-2 last:border-b-0" data-testid="order-part">
                    <p className="flex flex-wrap items-baseline justify-between gap-x-3 text-[15px] leading-8 font-bold">
                      <span>{p.pickupDateLabel}</span>
                      <span className={`text-[13px] ${p.statusKind === "CANCELLED" ? "text-c-grey line-through" : "text-c-ink"}`} data-testid="order-part-status">
                        {p.statusText}
                      </span>
                    </p>
                    <ul className={`m-0 list-none p-0 ${p.statusKind === "CANCELLED" ? "opacity-50" : ""}`}>{itemRows(p.items)}</ul>
                    {p.deliveryFeeCents > 0 ? (
                      <div className="flex items-baseline justify-between text-[14.5px] leading-8">
                        <span className="text-c-grey">{t.deliveryFee}</span>
                        <span className="font-num font-bold tabular-nums">{formatCents(p.deliveryFeeCents)}</span>
                      </div>
                    ) : null}
                    {p.canCancel ? (
                      <div className="flex justify-end">
                        <CancelSection
                          token={token}
                          canCancel
                          cancelDeadlineLabel={null}
                          pickupDate={p.pickupDate}
                          label={t.partCancel}
                          confirmTitle={fill(t.partCancelTitle, { day: p.pickupDateLabel })}
                          onCancelled={onCancelled}
                          onRefused={reload}
                        />
                      </div>
                    ) : null}
                  </div>
                ))
              ) : (
                <ul className="m-0 list-none p-0">{itemRows(order.items)}</ul>
              )}
              <div className="my-2 border-t border-dashed border-c-line" />
              {showFee && !parts && (
                <div className="flex items-baseline justify-between text-[14.5px] leading-8">
                  <span className="text-c-grey">{t.deliveryFee}</span>
                  <span className="font-num font-bold tabular-nums">{formatCents(order.deliveryFeeCents)}</span>
                </div>
              )}
              {order.discountCents ? (
                <div className="flex items-baseline justify-between text-[14.5px] leading-8 text-c-red" data-testid="order-discount">
                  <span>{copy.customer.thanksgiving.couponLine}</span>
                  <span className="font-num font-bold tabular-nums">−{formatCents(order.discountCents)}</span>
                </div>
              ) : null}
              <div className="flex items-baseline justify-between font-black">
                <span className="text-[14.5px] leading-8">{t.total}</span>
                <span data-testid="total" className="font-num text-2xl font-bold tabular-nums">
                  {formatCents(order.totalCents)}
                </span>
              </div>
              {order.note && (
                <p className="mt-1 break-words text-[14.5px] leading-8 text-c-grey">{fill(t.note, { note: order.note })}</p>
              )}
              {/* Nothing is left to pay for after the order is finished or cancelled (D93). */}
              {!finished && <p className="mt-2 text-[13px] leading-normal text-c-grey">{t.payOnReceipt}</p>}
              {order.coinsOnPickup ? (
                <Link href="/game/shop" data-testid="order-coins" className="mt-2 inline-block text-[13px] leading-normal font-bold text-c-ink underline-offset-2 hover:underline">
                  {fill(order.statusKind === "COMPLETED" ? t.coinsEarned : t.coinsOnPickup, { n: order.coinsOnPickup })}
                </Link>
              ) : null}
            </section>

            {splitRest && (
              <section data-rest="" style={rest(3)} data-testid="split-rest" className="mt-4 flex items-center gap-3 rounded-[24px] bg-c-paper p-5">
                <p className="min-w-0 flex-1 text-[14.5px] leading-snug font-bold">{fill(t.splitRest, { items: splitRest })}</p>
                <Link
                  href="/checkout"
                  data-testid="split-rest-go"
                  className={`flex min-h-11 shrink-0 items-center rounded-full bg-c-ink px-4 text-sm font-bold text-c-paper ${focusRing}`}
                >
                  {t.splitRestButton}
                </Link>
              </section>
            )}

            <section data-rest="" style={rest(3)} className="mt-4 rounded-[24px] bg-c-paper p-5">
              <OrderLinkCopy token={token} />
              {order.drawCode && !order.drawUsed ? (
                <a href={`/?draw=${encodeURIComponent(order.drawCode)}`} className="tg-order-draw" data-testid="order-draw">
                  <img src="/brand/thanksgiving/wheel-hub.webp" alt="" width={44} height={44} />
                  <span>{copy.customer.thanksgiving.orderDraw}</span>
                  <b>{copy.customer.thanksgiving.orderDrawGo}</b>
                </a>
              ) : null}
              {order.ownerWechatId && <WechatBlock ownerWechatId={order.ownerWechatId} prominent={pending} />}
            </section>

            {showCancel && (
              <div data-rest="" style={rest(4)} className="mt-6">
                <CancelSection
                  token={token}
                  canCancel={order.canCancel}
                  cancelDeadlineLabel={parts ? null : order.cancelDeadlineLabel}
                  label={parts ? t.cancelAll : undefined}
                  onCancelled={onCancelled}
                  onRefused={reload}
                />
              </div>
            )}

            <Link
              href="/"
              data-rest=""
              style={rest(5)}
              className={`mx-auto mt-2 flex min-h-11 items-center px-4 text-sm font-bold text-c-grey ${focusRing}`}
            >
              {t.backHome}
            </Link>
          </>
        )}
      </div>
    </div>
  );
}
