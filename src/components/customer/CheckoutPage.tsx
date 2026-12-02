"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Stepper } from "@/components/ui/Stepper";
import { AssistantEntry } from "./assistant/AssistantEntry";
import { TopBar } from "@/components/ui/TopBar";
import { focusRing } from "@/components/ui/focus";
import "@/components/ui/ui.css";
import { copy } from "@/copy";
import { dayLabel, weekdayOf } from "@/domain/dates";
import { formatCents } from "@/domain/pricing";
import {
  fetchAvailability,
  fetchMultiAvailability,
  submitOrder,
  uuidV4,
  type Availability,
  type DateHint,
  type CouponPreview,
  type DateOption,
  type Fulfillment,
  type MenuProduct,
  type MultiAvailability,
} from "@/lib/api";
import { applyMoves, movableTo, pickupGroups, type PickupGroup } from "@/lib/pickupGroups";
import { cart, clearPreferredDate, getPreferredDate, lineKey, setPreferredDate, useCart, useHydrated, type CartItem } from "@/lib/cart";
import { useMotionPrefs } from "@/lib/motion/react";
import { myOrders } from "@/lib/myOrders";
import { pendingSave } from "@/lib/pendingSave";
import { FieldError } from "./checkout/FieldError";
import { RollNumber } from "./checkout/RollNumber";
import { breakdownText, cartLineName, cartLineTotal, fill, formatDollars, weekdayList } from "./format";
import { PoolBar } from "./rack/GroupProgress";
import { openLots } from "./rack/StockOffer";
import { CouponBlock } from "./thanksgiving/CouponBlock";
import { addCoupon, forgetCoupon, usableCoupons, type CouponDetail } from "./thanksgiving/drawApi";
import { ProductPhoto } from "./ProductCard";
import { SiteFooter } from "./SiteFooter";
import { useMenu } from "./useMenu";

const t = copy.customer.checkout;
const home = copy.customer.home;
const bagCopy = copy.customer.bag;
const groupT = copy.customer.group;
const WECHAT_MAX = 40;
const NOTE_MAX = 300;
/** The character counter of the note only shows when the limit is getting close. */
const NOTE_COUNTER_FROM = 240;
const EASE = "cubic-bezier(0.2, 0.8, 0.2, 1)";
/** sessionStorage key the order page reads to draw the bag (G4). */
const LAST_BAG_KEY = "bunbunny:lastBag";
/** sessionStorage key the order page reads for the "second order is waiting" line (C1 split). */
const SPLIT_REST_KEY = "bunbunny:splitRest";

/** A split order in progress: this order takes `here`; `rest` stays in the bag for the second one. */
interface SplitPlan {
  here: CartItem[];
  rest: CartItem[];
  restDate: string | null;
}

const pieceCount = (list: readonly CartItem[]) => list.reduce((n, i) => n + i.qty, 0);

type AvailState =
  | { status: "idle" | "loading" | "error"; data: Availability | null }
  | { status: "ready"; data: Availability };

interface SubmitError {
  message: string;
  /** D200: the day of a multi-day order the error is about. */
  partDate?: string;
  /** FULL: the suggested date (YYYY-MM-DD). */
  suggestion?: string;
  /** Which block shows it: the date block, or just above the submit button. */
  where: "date" | "submit";
}

/** The new order goes into 我的订单 and its save-link dialog becomes due (D84, D89). */
function rememberOrder(token: string, orderNo: string): void {
  myOrders.record(token, orderNo, Date.now());
  pendingSave.add(token);
}

function safeDayLabel(date: string): string {
  try {
    return dayLabel(date);
  } catch {
    return date;
  }
}

/** "10/30 周五" -> ["10/30", "周五"] (display only). */
function splitDayLabel(date: string): [string, string] {
  const label = safeDayLabel(date);
  const i = label.indexOf(" ");
  return i < 0 ? [label, ""] : [label.slice(0, i), label.slice(i + 1)];
}

/** Numbered block (prototype `.blk`): number, title, optional note on the right. */
function Block({
  n,
  title,
  note,
  noteTestId,
  testId,
  children,
}: {
  n: number;
  title: string;
  note?: string;
  noteTestId?: string;
  testId?: string;
  children: ReactNode;
}) {
  return (
    <section className="mt-[34px]" data-rise="" data-testid={testId}>
      <h2 className="mb-3.5 flex items-baseline gap-2.5 font-display text-[19px] leading-[1.2] tracking-[-0.02em]">
        <span className="w-3.5 font-num text-[15px] font-semibold text-c-grey" aria-hidden="true">
          {n}
        </span>
        {title}
        {note ? (
          <small className="ml-auto font-sans text-[12.5px] leading-none font-medium tracking-normal text-c-grey" data-testid={noteTestId}>
            {note}
          </small>
        ) : null}
      </h2>
      {children}
    </section>
  );
}

function DateCard({
  option,
  selected,
  reduced,
  reason,
  onSelect,
}: {
  option: DateOption;
  selected: boolean;
  reduced: boolean;
  /** Blocked dates: which line blocks it, e.g. "泡芙仅周三", "开心果巴斯克已满". */
  reason?: string;
  onSelect: () => void;
}) {
  const available = option.state === "AVAILABLE";
  // A blocked date with hints, or with a line that explains it, can be tapped to show them; it still cannot be ordered as is.
  const tappable = available || (!!option.hints && option.hints.length > 0) || (!!reason && option.state !== "CUTOFF");
  const stateText =
    option.state === "AVAILABLE"
      ? (option.cutoffLabel ?? "")
      : option.state === "CUTOFF"
        ? t.stateCutoff
        : option.state === "WEEKDAY"
          ? (reason ?? t.stateFull)
          : option.state === "FULL"
            ? (reason ?? t.stateFull)
            : t.stateDeliveryFull;
  const [md, weekday] = splitDayLabel(option.date);
  // Closed days (cutoff, full) strike the date through; delivery-only-full stays readable.
  const struck = option.state === "CUTOFF" || option.state === "FULL" || option.state === "WEEKDAY";
  const tone = available
    ? selected
      ? "border-c-ink bg-c-ink text-c-paper"
      : "border-c-line bg-c-paper text-c-ink"
    : selected
      ? "border-c-ink bg-c-wash text-c-grey"
      : `${tappable ? "" : "cursor-not-allowed "}border-c-wash bg-c-wash text-c-grey/70`;
  return (
    <button
      type="button"
      className={`flex min-h-[112px] w-[100px] flex-none snap-start flex-col items-start justify-between rounded-[20px] border-[1.5px] px-3.5 pt-3.5 pb-[13px] text-left transition-[background-color,border-color,color,transform] duration-[250ms] ${tone} ${available ? "active:scale-[0.96] motion-reduce:active:scale-100" : ""} ${focusRing}`}
      disabled={!tappable}
      aria-pressed={selected}
      onClick={(e) => {
        const el = e.currentTarget;
        if (!reduced && typeof el.animate === "function") {
          el.animate([{ transform: "scale(.94)" }, { transform: "scale(1.03)", offset: 0.5 }, { transform: "none" }], {
            duration: 360,
            easing: EASE,
          });
        }
        onSelect();
      }}
      data-testid="date-card"
      data-date={option.date}
      data-state={option.state}
      data-hints={!available && tappable ? "true" : undefined}
    >
      <span className={`font-num text-[27px] leading-none font-bold ${struck ? "line-through decoration-2" : ""}`}>{md}</span>
      {" "}
      <span className="text-sm leading-none font-bold">{weekday}</span>
      <small className={`text-[11.5px] leading-tight font-medium ${available ? (selected ? "text-c-paper/65" : "text-c-grey") : ""}`}>
        {stateText}
      </small>
    </button>
  );
}

function HintButton({ label, onClick, testId = "hint-apply" }: { label: string; onClick: () => void; testId?: string }) {
  return (
    <button
      type="button"
      className={`min-h-11 shrink-0 rounded-full border-[1.5px] border-c-red px-4 text-sm font-bold text-c-red ${focusRing}`}
      data-testid={testId}
      onClick={onClick}
    >
      {label}
    </button>
  );
}

/** One-tap ways out of a full / weekday date (C1 hints). Quantities only. */
function HintRows({
  option,
  byId,
  onReduce,
  onSplit,
}: {
  option: DateOption;
  byId: Map<string, MenuProduct>;
  onReduce: (hint: Extract<DateHint, { kind: "REDUCE" }>) => void;
  onSplit: (hint: Extract<DateHint, { kind: "SPLIT" }>) => void;
}) {
  const day = safeDayLabel(option.date);
  const weekday = splitDayLabel(option.date)[1];
  const rows: ReactNode[] = [];
  (option.hints ?? []).forEach((hint, k) => {
    let text: string | null = null;
    let button: ReactNode = null;
    if (hint.kind === "REDUCE") {
      const parts = hint.remove.flatMap((r) => {
        const p = byId.get(r.productId);
        return p ? [fill(t.pieces, { n: r.qty, name: p.name })] : [];
      });
      if (parts.length === 0) return;
      text = fill(t.hintReduce, { remove: parts.join(t.pieceJoin), day });
      button = <HintButton label={t.hintReduceApply} onClick={() => onReduce(hint)} />;
    } else if (hint.kind === "SPLIT" && hint.reason === "CAPACITY") {
      if (!hint.restDate || hint.here.length === 0) return;
      text = fill(t.hintSplitCapacity, {
        day,
        here: pieceCount(hint.here),
        rest: pieceCount(hint.rest),
        restDay: safeDayLabel(hint.restDate),
      });
      button = <HintButton label={fill(t.hintSplitCapacityApply, { weekday })} onClick={() => onSplit(hint)} />;
    } else if (hint.kind === "SPLIT" && hint.reason === "WEEKDAY") {
      const restricted = byId.get(hint.rest[0]?.productId ?? "");
      if (!restricted || hint.here.length === 0) return;
      text = fill(t.hintSplitWeekday, { name: restricted.name, days: weekdayList(restricted.pickupWeekdays ?? []) });
      button = <HintButton label={fill(t.hintSplitWeekdayApply, { weekday })} onClick={() => onSplit(hint)} />;
    }
    if (!text) return;
    rows.push(
      <div key={k} className="mt-2 flex items-center gap-3" data-testid="hint-row" data-kind={hint.kind === "SPLIT" ? `SPLIT_${hint.reason}` : hint.kind}>
        <p className="min-w-0 flex-1">{text}</p>
        {button}
      </div>,
    );
  });
  return rows.length ? <>{rows}</> : null;
}

/** Four date cards while the dates load (same size as the real ones, so nothing jumps). */
function DatesSkeleton({ heading = false }: { heading?: boolean }) {
  return (
    <div className={heading ? "mt-[34px]" : undefined} aria-busy="true" data-testid="dates-skeleton">
      {heading ? <div className="ui-skel mb-3.5 h-6 w-28 rounded-full" aria-hidden="true" /> : null}
      <div className="-mx-5 flex gap-2.5 overflow-hidden px-5 pt-1 pb-2" aria-hidden="true">
        {[0, 1, 2, 3].map((i) => (
          <div key={i} className="ui-skel h-[112px] w-[100px] flex-none rounded-[20px]" />
        ))}
      </div>
      <p role="status" className="sr-only">
        {t.datesLoading}
      </p>
    </div>
  );
}

/** White page in the centred 430px column (the desktop shows the same column). */
function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-1 flex-col bg-c-wash text-c-ink">
      <div className="mx-auto flex w-full max-w-[430px] flex-1 flex-col overflow-x-clip bg-c-paper">{children}</div>
    </div>
  );
}

export function CheckoutPage() {
  const router = useRouter();
  const { status: menuStatus, menu, reload: reloadMenu } = useMenu();
  const liveItems = useCart();
  // Set when the order is created: the form stays on screen (button 提交中…) while the page navigates.
  const [frozen, setFrozen] = useState<readonly CartItem[] | null>(null);
  const cartItems = frozen ?? liveItems;
  // A split order: this order holds only `here`, the rest waits in the bag.
  // It belongs to the bag it was made from: when the bag changes the plan is void.
  const liveKey = JSON.stringify(liveItems);
  const [splitRaw, setSplitRaw] = useState<{ plan: SplitPlan; liveKey: string } | null>(null);
  const splitPlan = splitRaw && splitRaw.liveKey === liveKey ? splitRaw.plan : null;
  const setSplitPlan = (plan: SplitPlan | null) => setSplitRaw(plan ? { plan, liveKey } : null);
  // A full / weekday date the customer tapped to see its hints.
  const [hintDate, setHintDate] = useState<string | null>(null);
  const items = splitPlan ? splitPlan.here : cartItems;
  const hydrated = useHydrated();
  const { reduced } = useMotionPrefs();

  const [fulfillment, setFulfillment] = useState<Fulfillment>("PICKUP");
  /** D192: one answer for every 拼单 line of the order. */
  const [ifNotFormed, setIfNotFormed] = useState<"CONTACT" | "CANCEL">("CONTACT");
  const [selectedDate, setSelectedDate] = useState<string | null>(null);
  const [avail, setAvail] = useState<AvailState>({ status: "idle", data: null });
  const [availTick, setAvailTick] = useState(0);
  const [wechatId, setWechatId] = useState("");
  const [note, setNote] = useState("");
  const [website, setWebsite] = useState("");
  /** D197: 感恩节 coupons this phone holds (checked with the server), the one in use, a gift's flavour. */
  const [coupons, setCoupons] = useState<CouponDetail[]>([]);
  const [couponCode, setCouponCode] = useState<string | null>(null);
  const [giftFlavorId, setGiftFlavorId] = useState<string | null>(null);
  /** The coupon the server said no to for this bag / date. It stays on the phone for another order. */
  const [refusedCoupon, setRefusedCoupon] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    void usableCoupons().then((list) => {
      if (!live) return;
      setCoupons(list);
      setCouponCode((c) => c ?? list[0]?.code ?? null);
      // The coupon only works with the WeChat ID it was won with: start the form with it.
      if (list[0]) setWechatId((w) => w || list[0].wechatId);
    });
    return () => {
      live = false;
    };
  }, []);
  const coupon = coupons.find((c) => c.code === couponCode) ?? null;

  /**
   * D200: a bag whose lines cannot all be picked up the same day becomes one order over several days. The bag is
   * grouped by the weekdays each line allows (现货 by its lot's date); the customer may move a line to another day
   * it allows and picks one date per group. One group = the ordinary single-day checkout below, unchanged.
   */
  const [moves, setMoves] = useState<Record<string, number>>({});
  const [groupDates, setGroupDates] = useState<Record<number, string>>({});
  const [lotDates, setLotDates] = useState<ReadonlyMap<string, string>>(new Map());
  const hasStock = cartItems.some((i) => !!i.stockLotId);
  useEffect(() => {
    if (!hasStock) return;
    let live = true;
    void openLots().then((lots) => live && setLotDates(new Map(lots.map((l) => [l.lotId, l.date]))));
    return () => {
      live = false;
    };
  }, [hasStock]);
  const groupProducts = useMemo(() => new Map((menu?.products ?? []).map((p) => [p.id, p])), [menu]);
  const groups: PickupGroup[] = useMemo(
    () => (splitPlan || !menu ? [] : applyMoves(pickupGroups(cartItems, groupProducts, lotDates), moves, groupProducts, lineKey)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [liveKey, frozen, splitPlan, menu, lotDates, moves],
  );
  const multi = groups.length > 1;
  const groupsKey = JSON.stringify(groups.map((g) => g.items));
  /** Each group's dates, asked with that group's lines only. */
  const [groupAvail, setGroupAvail] = useState<{ key: string; dates: (DateOption[] | null)[] }>({ key: "", dates: [] });
  /** Totals, per-day state and the coupon once every group has a date. */
  const [multiAvail, setMultiAvail] = useState<{ key: string; data: MultiAvailability | null } | null>(null);
  const [wechatError, setWechatError] = useState<string | null>(null);
  const [submitError, setSubmitError] = useState<SubmitError | null>(null);
  // Bumped whenever an error is raised, so the error line shakes again even with the same text.
  const [errorSeq, setErrorSeq] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  const submittingRef = useRef(false);
  const keyRef = useRef<string>("");
  const availSeq = useRef(0);
  const pageRef = useRef<HTMLElement>(null);
  const mounted = useRef(true);
  // True once an order was created (here or after the customer had left) and nothing is in flight.
  const finished = useRef(false);
  /** The POST is on its way (the response has not arrived yet). */
  const inflight = useRef(false);
  // With cacheComponents this page stays mounted, hidden, after it navigates away, and the same
  // instance is shown again by the next visit. The effect re-runs on every show: after a finished
  // order the page starts over (new cart lines, enabled button, new key); a POST still in flight
  // keeps the lock.
  useEffect(() => {
    mounted.current = true;
    if (finished.current && !inflight.current) {
      finished.current = false;
      submittingRef.current = false;
      setFrozen(null);
      setSubmitting(false);
      setSubmitError(null);
      setWechatError(null);
      setSelectedDate(null);
      setSplitRaw(null);
      setHintDate(null);
      setMoves({});
      setGroupDates({});
      setAvailTick((n) => n + 1);
      keyRef.current = uuidV4();
    }
    return () => {
      mounted.current = false;
    };
  }, []);

  const cartKey = JSON.stringify(items);

  const menuReady = menuStatus === "ready";
  const showForm = hydrated && menuReady && !!menu && items.length > 0;

  const raiseSubmitError = (error: SubmitError) => {
    setSubmitError(error);
    setErrorSeq((n) => n + 1);
  };
  const raiseWechatError = (message: string) => {
    setWechatError(message);
    setErrorSeq((n) => n + 1);
  };

  // One idempotency key per submission: new on mount and whenever cart, date or fulfillment really
  // change. The effect also re-runs when this preserved page is shown again; then the signature is
  // the same and the key stays, so a retry after a NETWORK error is still the same order.
  const keyFor = useRef("");
  useEffect(() => {
    const sig = `${cartKey}|${selectedDate}|${fulfillment}|${multi ? `${groupsKey}|${JSON.stringify(groupDates)}` : ""}`;
    if (keyFor.current === sig) return;
    keyFor.current = sig;
    keyRef.current = uuidV4();
  }, [cartKey, selectedDate, fulfillment, multi, groupsKey, groupDates]);

  // Re-query availability whenever the cart or fulfillment changes (DELIVERY_FULL depends on it).
  useEffect(() => {
    if (!menuReady || items.length === 0) return;
    const seq = ++availSeq.current;
    const timer = setTimeout(() => {
      setAvail((prev) => ({ status: "loading", data: prev.data }) as AvailState);
      const withCoupon =
        coupon && selectedDate ? { couponCode: coupon.code, wechatId: coupon.wechatId, pickupDate: selectedDate, giftFlavorId } : undefined;
      // A coupon the server no longer takes must never block checkout: ask again without it.
      const query = () =>
        fetchAvailability(items, fulfillment, withCoupon).then((r) =>
          !r.ok && withCoupon ? fetchAvailability(items, fulfillment).then((plain) => ({ ...plain, couponRejected: true })) : { ...r, couponRejected: false },
        );
      query().then((result) => {
        if (seq !== availSeq.current) return; // a newer query is in flight
        // A coupon the server says no to for this bag or date is set aside for this order only; it is never
        // removed from the phone here (a spent or expired one is dropped by usableCoupons on the next visit).
        // A flavoured gift without its flavour yet is not a refusal: the block asks for the flavour.
        const preview = result.ok ? (result.data.couponPreview as { valid?: boolean; reason?: string } | null | undefined) : null;
        const refused = preview?.valid === false;
        const askFlavor = refused && preview?.reason === "FLAVOR_REQUIRED" && coupon?.kind === "GIFT" && !coupon.flavorId && !giftFlavorId;
        if ((result.couponRejected || refused) && coupon && !askFlavor) {
          setRefusedCoupon(coupon.label);
          setCouponCode(null);
        }
        if (!result.ok || !Array.isArray(result.data.dates)) {
          setAvail((prev) => ({ status: "error", data: prev.data }) as AvailState);
          return;
        }
        const data = result.data;
        setAvail({ status: "ready", data });
        // Hand-off from a split order / the assistant: preselect the preferred date once, if it is open.
        let preferred: string | null = null;
        if (!finished.current) {
          const pref = getPreferredDate();
          if (pref) {
            clearPreferredDate();
            if (data.dates.some((d) => d.date === pref && d.state === "AVAILABLE")) preferred = pref;
          }
        }
        setSelectedDate((current) =>
          current && data.dates.some((d) => d.date === current && d.state === "AVAILABLE") ? current : preferred,
        );
      });
    }, 150);
    return () => clearTimeout(timer);
    // `items` is captured through cartKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartKey, fulfillment, menuReady, availTick, couponCode, giftFlavorId, coupon ? selectedDate : null]);

  // D200: each group's dates (with its own lines), then the whole order once every group has a date.
  const groupAvailKey = `${groupsKey}|${fulfillment}|${availTick}`;
  useEffect(() => {
    if (!multi || !menuReady) return;
    let live = true;
    void Promise.all(groups.map((g) => fetchAvailability(g.items, fulfillment))).then((rs) => {
      if (live) setGroupAvail({ key: groupAvailKey, dates: rs.map((r) => (r.ok && Array.isArray(r.data.dates) ? r.data.dates : null)) });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multi, menuReady, groupAvailKey]);
  const groupDatesReady = groupAvail.key === groupAvailKey;
  /** The date chosen for group i, if that group can still take it (a 现货 group starts on its lot's date). */
  const dateOfGroup = (i: number): string | null => {
    const want = groupDates[i] ?? groups[i]?.date ?? null;
    const dates = groupDatesReady ? groupAvail.dates[i] : null;
    return want && dates?.some((d) => d.date === want && d.state === "AVAILABLE") ? want : null;
  };
  const chosen = multi ? groups.map((_, i) => dateOfGroup(i)) : [];
  const allChosen = multi && chosen.every((d) => !!d) && new Set(chosen).size === chosen.length;
  const multiKey = allChosen ? `${groupsKey}|${chosen.join(",")}|${fulfillment}|${couponCode}|${giftFlavorId}|${availTick}` : "";
  useEffect(() => {
    if (!multiKey) return;
    let live = true;
    const parts = groups.map((g, i) => ({ pickupDate: chosen[i]!, items: g.items }));
    const withCoupon = coupon ? { couponCode: coupon.code, wechatId: coupon.wechatId, giftFlavorId } : undefined;
    void fetchMultiAvailability(parts, fulfillment, withCoupon).then(async (r) => {
      let result = r;
      if (!r.ok && withCoupon) result = await fetchMultiAvailability(parts, fulfillment);
      if (!live) return;
      const preview = result.ok ? (result.data.couponPreview as { valid?: boolean; reason?: string } | null | undefined) : null;
      const refused = (!r.ok && !!withCoupon) || preview?.valid === false;
      const askFlavor = preview?.valid === false && preview.reason === "FLAVOR_REQUIRED" && coupon?.kind === "GIFT" && !coupon.flavorId && !giftFlavorId;
      if (refused && coupon && !askFlavor) {
        setRefusedCoupon(coupon.label);
        setCouponCode(null);
      }
      setMultiAvail({ key: multiKey, data: result.ok && Array.isArray(result.data.parts) ? result.data : null });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [multiKey]);
  const multiData = multiAvail && multiAvail.key === multiKey ? multiAvail.data : null;

  // Blocks rise in one after another when the form first shows (reduced motion: fade only).
  useEffect(() => {
    if (!showForm) return;
    const nodes = pageRef.current?.querySelectorAll<HTMLElement>("[data-rise]");
    nodes?.forEach((node, k) => {
      if (typeof node.animate !== "function") return;
      node.animate(
        [
          { opacity: 0, transform: reduced ? "none" : "translateY(16px)" },
          { opacity: 1, transform: "none" },
        ],
        { duration: 480, delay: 80 + k * 60, easing: EASE, fill: "backwards" },
      );
    });
    // Once per appearance of the form, not on every motion-pref change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [showForm]);

  // Keep the chosen date card in view in the horizontal list (e.g. after "switch to this date").
  useEffect(() => {
    if (!selectedDate) return;
    const card = pageRef.current?.querySelector<HTMLElement>(`[data-testid="date-card"][data-date="${selectedDate}"]`);
    if (card && typeof card.scrollIntoView === "function") {
      card.scrollIntoView({ block: "nearest", inline: "nearest", behavior: reduced ? "auto" : "smooth" });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedDate]);

  const requery = () => setAvailTick((n) => n + 1);

  const top = <TopBar backHref="/" backLabel={t.backToMenu} title={t.pageTitle} titleAs="h1" />;

  if (!hydrated || menuStatus === "loading") {
    return (
      <Shell>
        {top}
        <main className="flex flex-1 flex-col px-5 pb-[calc(30px+env(safe-area-inset-bottom))]" aria-busy="true">
          <p role="status" className="sr-only">
            {home.loading}
          </p>
          <ul className="mt-4 flex list-none flex-col divide-y divide-c-line p-0" aria-hidden="true" data-testid="lines-skeleton">
            {Array.from({ length: Math.min(Math.max(items.length, 1), 3) }, (_, i) => (
              <li key={i} className="flex items-center gap-3 py-3">
                <div className="ui-skel h-14 w-14 shrink-0 rounded-[14px]" />
                <div className="ui-skel h-5 w-32 rounded-full" />
              </li>
            ))}
          </ul>
          <DatesSkeleton heading />
        </main>
      </Shell>
    );
  }

  if (menuStatus === "error" || !menu) {
    return (
      <Shell>
        {top}
        <main className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
          <p role="alert" className="font-semibold text-c-red">
            {copy.customer.home.loadFailed}
          </p>
          <button
            type="button"
            className={`min-h-11 rounded-full border-[1.5px] border-c-ink px-5 font-bold ${focusRing}`}
            onClick={reloadMenu}
          >
            {copy.customer.home.retry}
          </button>
        </main>
      </Shell>
    );
  }

  if (items.length === 0) {
    return (
      <Shell>
        {top}
        <main className="flex flex-1 flex-col items-center justify-center gap-4 p-8 text-center" data-testid="empty-cart">
          <p className="font-display text-xl">{t.emptyCart}</p>
          <Link
            href="/"
            className={`flex min-h-11 items-center rounded-full bg-c-ink px-6 font-bold text-c-paper ${focusRing}`}
          >
            {t.emptyCartLink}
          </Link>
        </main>
      </Shell>
    );
  }

  const byId = new Map<string, MenuProduct>(menu.products.map((p) => [p.id, p]));
  const lines = items.flatMap((i) => {
    const product = byId.get(i.productId);
    return product ? [{ ...i, product }] : [];
  });
  const data = avail.data;
  // F2: flavours sold out on the chosen pickup date (advisory; the server rechecks on submit).
  const soldOutFlavors = new Set(data?.dates.find((d) => d.date === selectedDate)?.soldOutFlavorIds ?? []);
  const selectedPools = data?.dates.find((d) => d.date === selectedDate)?.groupPools ?? [];
  const rawPreview = multi ? (coupon && allChosen ? (multiData?.couponPreview ?? undefined) : undefined) : coupon && selectedDate ? data?.couponPreview : undefined;
  const couponPreview = rawPreview && (rawPreview as { valid?: boolean }).valid !== false ? (rawPreview as CouponPreview) : undefined;
  const couponUsable = !!couponPreview && couponPreview.missingCents === 0 && (coupon?.kind !== "GIFT" || couponPreview.capacityAvailable);
  const giftProduct = coupon?.kind === "GIFT" && coupon.productId ? byId.get(coupon.productId) : undefined;
  const needGiftFlavor = !!giftProduct && !coupon?.flavorId && (giftProduct.flavors?.length ?? 0) > 0 && !giftFlavorId;
  const groupLines = lines.filter((l) => l.product.saleMode === "GROUP" && !l.stockLotId);
  const problems = new Map<string, string>();
  for (const p of data?.cartProblems ?? []) if (!problems.has(p.productId)) problems.set(p.productId, p.error);
  // D96: the product with the longest lead time (ties: the first in the bag) names the hint.
  const leadLine = lines.reduce<(typeof lines)[number] | null>(
    (best, l) => (l.product.leadDays > 1 && (!best || l.product.leadDays > best.product.leadDays) ? l : best),
    null,
  );
  const leadHint = leadLine ? fill(t.leadDaysHint, { name: leadLine.product.name, n: leadLine.product.leadDays }) : undefined;
  const orderingEnabled = menu.orderingEnabled && (data ? data.orderingEnabled : true);
  const gap = data?.pricing.freeDeliveryGapCents ?? 0;
  // CAPACITY_RULES §7 rules 3–4: a cart with a paused/unavailable product or a qty over the
  // per-item max cannot check out. The offending lines explain why.
  const hasUnavailable = lines.some((l) => l.product.status === "PAUSED" || problems.get(l.productId) === "PRODUCT_UNAVAILABLE");
  const hasCartProblem =
    hasUnavailable || lines.some((l) => problems.has(l.productId) || l.qty > menu.maxQtyPerItem);
  // Say why 确认提交预订 is disabled (the totals themselves always come from the server).
  const blockedReason = hasUnavailable ? t.blockedUnavailable : hasCartProblem ? copy.errors.QTY_LIMIT : null;

  /** After an order: empty the bag, or leave the rest of a split in it (with its preferred date). */
  function leaveRest(split: SplitPlan | null) {
    if (!split) {
      cart.clear();
      return;
    }
    cart.replace(split.rest);
    if (split.restDate) setPreferredDate(split.restDate);
  }

  const applyReduce = (hint: Extract<DateHint, { kind: "REDUCE" }>) => {
    for (const r of hint.remove) {
      const key = lineKey(r as { productId: string; flavorId?: string | null });
      const current = cart.getItems().find((i) => lineKey(i) === key)?.qty ?? 0;
      cart.setQty(key, current - r.qty, current);
    }
    if (hintDate) setSelectedDate(hintDate);
    setHintDate(null);
    setSubmitError(null);
  };
  const applySplit = (hint: Extract<DateHint, { kind: "SPLIT" }>) => {
    setSplitPlan({ here: hint.here, rest: hint.rest, restDate: hint.restDate });
    if (hintDate) setSelectedDate(hintDate);
    setHintDate(null);
    setSubmitError(null);
  };

  async function onSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (submittingRef.current) return;
    setSubmitError(null);
    setWechatError(null);
    const trimmed = wechatId.trim();
    let invalid = false;
    if (!trimmed) {
      raiseWechatError(t.wechatRequired);
      invalid = true;
    }
    if (multi ? !allChosen : !selectedDate) {
      raiseSubmitError({ message: multi ? t.multiPickAll : t.pickDate, where: "date" });
      invalid = true;
    }
    if (coupon && couponUsable && trimmed && trimmed !== coupon.wechatId) {
      raiseSubmitError({ message: fill(copy.customer.thanksgiving.couponWechat, { wechat: coupon.wechatId }), where: "submit" });
      invalid = true;
    }
    if (coupon && couponUsable && needGiftFlavor) {
      raiseSubmitError({ message: copy.customer.thanksgiving.giftFlavorNeeded, where: "submit" });
      invalid = true;
    }
    if (invalid || (!multi && !selectedDate)) return;

    submittingRef.current = true;
    inflight.current = true;
    setSubmitting(true);
    const wire = (list: readonly CartItem[]) =>
      list.map(({ productId, qty, flavorId, stockLotId }) => ({
        productId,
        qty,
        ...(flavorId ? { flavorId } : {}),
        ...(stockLotId ? { stockLotId } : byId.get(productId)?.saleMode === "GROUP" ? { ifNotFormed } : {}),
      }));
    const result = await submitOrder({
      ...(multi
        ? { parts: groups.map((g, i) => ({ pickupDate: chosen[i]!, items: wire(g.items) })) }
        : { items: wire(items), pickupDate: selectedDate! }),
      ...(couponUsable && coupon ? { couponCode: coupon.code, ...(giftFlavorId ? { giftFlavorId } : {}) } : {}),
      fulfillment,
      wechatId: trimmed.slice(0, WECHAT_MAX),
      note: note.slice(0, NOTE_MAX),
      idempotencyKey: keyRef.current,
      website,
    });

    inflight.current = false;
    const split = splitPlan;
    const liveAtSubmit = JSON.stringify(cartItems);
    if (result.ok) {
      // Everything below also runs when the customer has already left this page: the response is
      // still handled, so the order is in 我的订单 and its save-link modal is still due.
      const { orderNo, viewToken } = result.data;
      // Best effort: the order page draws the ordered bread in the bag (G4). Never blocks the redirect.
      try {
        sessionStorage.setItem(
          LAST_BAG_KEY,
          JSON.stringify({
            orderNo,
            token: viewToken,
            items: lines.map((l) => ({ name: cartLineName(l, l.product), imageUrl: l.product.imageUrl, qty: l.qty })),
          }),
        );
      } catch {
        /* storage unavailable (private mode, quota): the order page falls back */
      }
      rememberOrder(viewToken, orderNo);
      if (couponUsable && coupon) forgetCoupon(coupon.code);
      if (split) {
        // The second order is a normal order the customer places themselves (C1 split).
        try {
          sessionStorage.setItem(
            SPLIT_REST_KEY,
            JSON.stringify({
              token: viewToken,
              items: split.rest.flatMap((r) => {
                const p = byId.get(r.productId);
                const flavorId = (r as { flavorId?: string | null }).flavorId;
                return p ? [{ productId: r.productId, ...(flavorId ? { flavorId } : {}), name: cartLineName(r as { flavorId?: string | null }, p), qty: r.qty }] : [];
              }),
            }),
          );
        } catch {
          /* optional */
        }
      }
      keyRef.current = uuidV4();
      finished.current = true;
      if (mounted.current) {
        setFrozen(items);
        leaveRest(split);
        router.replace(`/o/${encodeURIComponent(viewToken)}?new=1`);
        return; // stay locked while navigating; the next show of this page starts over
      }
      // Gone already: do not pull them to the order page; only empty the bag if it is still this
      // order, and unlock so a later visit to this (preserved) page is not stuck on 提交中…
      if (JSON.stringify(cart.getItems()) === liveAtSubmit) leaveRest(split);
      submittingRef.current = false;
      setSubmitting(false);
      return;
    }

    submittingRef.current = false;
    setSubmitting(false);
    const err = result.error;
    if (err.error === "NETWORK") {
      // No response: the order may exist; retry with the same key.
      raiseSubmitError({ message: copy.errors.fallback, where: "submit" });
      return;
    }
    requery();
    if (multi && err.pickupDate) {
      // D200: say which day failed; the customer changes that day's date or its lines.
      const named = (copy.errors as Record<string, unknown>)[err.error];
      const known = typeof named === "string" ? named : copy.errors.fallback;
      raiseSubmitError({ message: fill(t.multiDayError, { day: safeDayLabel(err.pickupDate), message: known }), where: "date", partDate: err.pickupDate });
      return;
    }
    if (err.error === "FULL" || err.error === "WEEKDAY_UNAVAILABLE") setHintDate(selectedDate);
    switch (err.error) {
      case "WEEKDAY_UNAVAILABLE":
        raiseSubmitError({ message: copy.errors.WEEKDAY_UNAVAILABLE, where: "date" });
        break;
      case "FULL":
        raiseSubmitError(
          typeof err.suggestion === "string" && err.suggestion
            ? { message: copy.errors.FULL, suggestion: err.suggestion, where: "date" }
            : { message: copy.errors.FULL_NO_SUGGESTION, where: "date" },
        );
        break;
      case "FLAVOR_FULL":
      case "DELIVERY_FULL":
      case "CUTOFF_PASSED":
      case "DATE_CLOSED":
        raiseSubmitError({ message: copy.errors[err.error], where: "date" });
        break;
      case "ORDERING_DISABLED":
      case "RATE_LIMITED":
      case "PRODUCT_UNAVAILABLE":
      case "QTY_LIMIT":
        raiseSubmitError({ message: copy.errors[err.error], where: "submit" });
        break;
      case "VALIDATION":
        // The server rejects a reused key with different contents: always start a new one.
        keyRef.current = uuidV4();
        if (err.fields?.wechatId) raiseWechatError(err.fields.wechatId);
        else raiseSubmitError({ message: copy.errors.fallback, where: "submit" });
        break;
      default:
        raiseSubmitError({ message: copy.errors.fallback, where: "submit" });
    }
  }

  // Why a WEEKDAY date is closed: the first cart product (in bag order) that cannot be picked up that day.
  /**
   * Why a date cannot take this cart, named after the line that blocks it (owner 11/29): a flavour or product
   * that is not picked up that weekday (D115/D193), a flavour already full that day (F2), a 拼单 pool the owner
   * called off (D192), or a line that needs ordering earlier. Undefined when no single line explains it.
   * `short` goes on the date card; `kind` picks the full sentence and the ways out shown under the dates.
   */
  type Blocker = { kind: "WEEKDAY" | "FLAVOR_FULL" | "POOL_FAILED" | "LEAD"; short: string; line: (typeof lines)[number]; days?: number[]; lead?: number };
  const blockerFor = (option: DateOption): Blocker | undefined => {
    if (option.state === "AVAILABLE" || option.state === "DELIVERY_FULL") return undefined;
    const wd = weekdayOf(option.date);
    const preorder = lines.filter((l) => !l.stockLotId);
    // The date card is small: a flavoured line goes by its flavour there; the panel below has the full name.
    const cardName = (l: (typeof lines)[number]) => (l.flavorId ? l.product.flavors?.find((f) => f.id === l.flavorId)?.name : undefined) ?? l.product.name;
    for (const l of preorder) {
      const flavor = l.flavorId ? l.product.flavors?.find((f) => f.id === l.flavorId) : undefined;
      const days = flavor?.pickupWeekdays?.length ? flavor.pickupWeekdays : l.product.pickupWeekdays;
      if (days && days.length > 0 && !days.includes(wd)) {
        return { kind: "WEEKDAY", line: l, days, short: fill(t.stateWeekday, { name: cardName(l), days: weekdayList(days) }) };
      }
    }
    if (option.state === "CUTOFF") {
      // The cart's cutoff follows its longest lead: name that line when the others need less.
      const most = Math.max(...preorder.map((l) => l.product.leadDays));
      const late = preorder.filter((l) => l.product.leadDays === most);
      if (late.length > 0 && late.length < preorder.length && most > 1) {
        return { kind: "LEAD", line: late[0], lead: most, short: fill(t.stateLead, { name: late[0].product.name, n: most }) };
      }
      return undefined;
    }
    const soldOut = new Set(option.soldOutFlavorIds ?? []);
    for (const l of preorder) {
      if (l.flavorId && soldOut.has(l.flavorId)) return { kind: "FLAVOR_FULL", line: l, short: fill(t.stateFlavorFull, { name: cardName(l) }) };
      const pool = option.groupPools?.find((g) => g.productId === l.productId && (g.flavorId ?? null) === (l.flavorId ?? null));
      if (pool?.status === "FAILED") return { kind: "POOL_FAILED", line: l, short: fill(t.statePoolFailed, { name: cardName(l) }) };
    }
    return undefined;
  };
  /** Flavours of the blocked line's bread that this date can take (its rotation days, not full, pool not called off). */
  const flavorsFor = (b: Blocker, option: DateOption) => {
    if (!b.line.flavorId) return [];
    const wd = weekdayOf(option.date);
    const soldOut = new Set(option.soldOutFlavorIds ?? []);
    return (b.line.product.flavors ?? []).filter(
      (f) =>
        f.id !== b.line.flavorId &&
        (!f.pickupWeekdays?.length || f.pickupWeekdays.includes(wd)) &&
        ((b.line.product.pickupWeekdays?.length ?? 0) === 0 || b.line.product.pickupWeekdays!.includes(wd)) &&
        !soldOut.has(f.id),
    );
  };
  /** Same bread, other flavour: the pieces move over (merged with that flavour if it is already in the bag). */
  const switchFlavor = (b: Blocker, flavorId: string) => {
    const from = lineKey(b.line);
    const to = lineKey({ productId: b.line.productId, flavorId });
    const have = cart.getItems().find((i) => lineKey(i) === to)?.qty ?? 0;
    cart.remove(from);
    cart.setQty(to, have + b.line.qty, menu.maxQtyPerItem);
  };
  const hintOption = hintDate ? data?.dates.find((d) => d.date === hintDate) : undefined;
  const hintRows =
    !splitPlan && hintOption && (hintOption.state === "FULL" || hintOption.state === "WEEKDAY") && hintOption.hints?.length ? (
      <HintRows option={hintOption} byId={byId} onReduce={applyReduce} onSplit={applySplit} />
    ) : null;
  const hintBlocker = hintOption && !hintRows ? blockerFor(hintOption) : undefined;
  let blockerRow: ReactNode = null;
  if (hintOption && hintBlocker) {
    const b = hintBlocker;
    const name = cartLineName(b.line, b.line.product);
    const day = safeDayLabel(hintOption.date);
    const why =
      b.kind === "WEEKDAY"
        ? fill(b.line.flavorId ? t.whyFlavorDays : t.whyDays, { name, days: weekdayList(b.days ?? []), day })
        : b.kind === "FLAVOR_FULL"
          ? fill(t.whyFlavorFull, { name, day })
          : b.kind === "POOL_FAILED"
            ? fill(t.whyPoolFailed, { name, day })
            : fill(t.whyLead, { name, n: b.lead ?? 0, day });
    const others = flavorsFor(b, hintOption).slice(0, 3);
    // The nearest date the whole bag can take as it is.
    const nextOk = data?.dates.find((d) => d.state === "AVAILABLE");
    blockerRow = (
      <div className="mt-2.5 rounded-2xl bg-c-wash p-3.5 text-[13.5px] leading-snug" role="status" data-testid="blocker-row">
        <p className="font-semibold text-c-ink">{why}</p>
        <p className="mt-1 text-c-grey">{t.blockerAsk}</p>
        <div className="mt-2.5 flex flex-wrap gap-2">
          {others.map((f) => (
            <HintButton key={f.id} label={fill(t.blockerSwitch, { flavor: f.name })} onClick={() => switchFlavor(b, f.id)} testId="blocker-switch" />
          ))}
          {nextOk ? (
            <HintButton
              label={fill(t.blockerMove, { day: safeDayLabel(nextOk.date) })}
              onClick={() => {
                setSelectedDate(nextOk.date);
                setHintDate(null);
              }}
              testId="blocker-move"
            />
          ) : null}
          <HintButton label={fill(t.blockerRemove, { name })} onClick={() => cart.remove(lineKey(b.line))} testId="blocker-remove" />
        </div>
      </div>
    );
  }
  const delivery = fulfillment === "DELIVERY";
  const dateError = submitError?.where === "date" ? submitError : null;
  const bottomError = submitError?.where === "submit" ? submitError : null;

  return (
    <Shell>
      {top}
      <main ref={pageRef} className="flex flex-1 flex-col px-5 pb-[calc(30px+env(safe-area-inset-bottom))]">
        {!orderingEnabled ? (
          <p className="mt-1 text-sm font-semibold text-c-red" data-testid="ordering-closed">
            {copy.home.orderingClosed}
          </p>
        ) : null}

        <form onSubmit={onSubmit} className="flex flex-col" noValidate>
          {splitPlan ? (
            <div className="mt-3 flex items-center gap-3 text-[13.5px] leading-snug font-semibold" data-testid="split-notice">
              <p className="min-w-0 flex-1">{fill(t.splitNotice, { n: pieceCount(splitPlan.rest) })}</p>
              <button
                type="button"
                className={`min-h-11 shrink-0 px-2 text-sm font-bold underline ${focusRing}`}
                data-testid="split-undo"
                onClick={() => {
                  setSplitPlan(null);
                  setSelectedDate(null);
                }}
              >
                {t.splitUndo}
              </button>
            </div>
          ) : null}

          {/* Cart lines */}
          <ul className="mt-3 flex flex-col divide-y divide-c-line" aria-label={t.cartTitle} data-rise="">
            {lines.map((line) => {
              const { productId, qty, product } = line;
              const key = lineKey(line);
              const problem = problems.get(productId);
              const flavorFull = !!line.flavorId && soldOutFlavors.has(line.flavorId);
              const unavailable = product.status === "PAUSED" || problem === "PRODUCT_UNAVAILABLE";
              const overLimit = problem === "QTY_LIMIT" || qty > menu.maxQtyPerItem;
              const atMax = qty >= menu.maxQtyPerItem;
              return (
                <li key={key} className="flex items-center gap-3 py-3" data-testid="cart-line" data-product-id={productId}>
                  <ProductPhoto
                    product={product}
                    variant="thumb"
                    className={`h-14 w-14 shrink-0 overflow-hidden rounded-[14px] ${unavailable || flavorFull ? "opacity-50 grayscale" : ""}`}
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-[15px] leading-snug font-bold break-words">{cartLineName(line, product)}</p>
                    {line.stockLotId ? (
                      <span className="text-xs font-semibold text-c-red" data-testid="line-stock">{groupT.stockTag}</span>
                    ) : product.saleMode === "GROUP" ? (() => {
                      const pool = selectedPools.find((g) => g.productId === productId && (g.flavorId ?? null) === (line.flavorId ?? null));
                      return pool ? <PoolBar pool={pool} batch={product.batchYield ?? 1} mine={qty} testId="line-pool" /> : <span className="text-xs font-semibold text-c-grey">{groupT.tag}</span>;
                    })() : null}
                    <p className="font-num text-[13px] leading-snug font-semibold text-c-grey" data-testid="line-breakdown">
                      {line.flavorId ? formatCents(cartLineTotal(line, product)) : breakdownText(qty, product)}
                    </p>
                    {unavailable ? (
                      <p className="text-xs font-semibold text-c-red">{home.paused}</p>
                    ) : flavorFull ? (
                      <p className="text-xs font-semibold text-c-red" data-testid="line-flavor-full">{t.stateFull}</p>
                    ) : overLimit || atMax ? (
                      <p className="text-xs font-semibold text-c-red">{home.maxReached}</p>
                    ) : null}
                  </div>
                  {unavailable ? (
                    <button
                      type="button"
                      className={`min-h-11 shrink-0 px-2 text-sm font-bold underline ${focusRing}`}
                      disabled={submitting}
                      onClick={() => cart.remove(key)}
                    >
                      {t.remove}
                    </button>
                  ) : splitPlan ? null : (
                    <Stepper
                      size="md"
                      tone="wash"
                      qty={qty}
                      canIncrease={!atMax && !submitting}
                      canDecrease={qty > 0 && !submitting}
                      decreaseLabel={fill(bagCopy.decreaseNamed, { name: product.name })}
                      increaseLabel={fill(bagCopy.increaseNamed, { name: product.name })}
                      qtyLabel={fill(bagCopy.qtyNamed, { name: product.name, qty })}
                      qtyTestId="qty"
                      onDecrease={() => cart.decrement(key)}
                      onIncrease={() => cart.increment(key, menu.maxQtyPerItem)}
                    />
                  )}
                </li>
              );
            })}
          </ul>
          {groupLines.length > 0 ? (
            <div className="mt-2 rounded-2xl bg-c-wash p-3.5" data-testid="group-choice">
              <p className="text-sm font-semibold">{fill(groupT.checkoutNote, { min: groupLines[0].product.groupMin ?? 0 })}</p>
              <div className="mt-2 flex gap-2" role="radiogroup">
                {(["CONTACT", "CANCEL"] as const).map((v) => (
                  <button
                    key={v}
                    type="button"
                    role="radio"
                    aria-checked={ifNotFormed === v}
                    onClick={() => setIfNotFormed(v)}
                    className={`min-h-10 flex-1 rounded-full px-3 text-sm font-bold ${ifNotFormed === v ? "bg-c-ink text-c-paper" : "bg-c-paper text-c-ink"} ${focusRing}`}
                    data-testid={`group-if-${v.toLowerCase()}`}
                  >
                    {v === "CONTACT" ? groupT.ifContact : groupT.ifCancel}
                  </button>
                ))}
              </div>
            </div>
          ) : null}

          {/* 1. Dates — D200: one row of dates per group when the order spans several days */}
          {multi ? (
            <Block n={1} title={t.datesTitle} note={fill(t.multiNote, { n: groups.length })} noteTestId="multi-note" testId="dates">
              {groups.map((g, i) => {
                const dates = groupDatesReady ? groupAvail.dates[i] : undefined;
                const shown = (dates ?? []).filter((d) => g.days.includes(weekdayOf(d.date)) && (!g.date || d.date === g.date));
                return (
                  <div key={i} className={i > 0 ? "mt-6" : undefined} data-testid="multi-group">
                    <p className="mb-2 flex items-baseline gap-2 text-[14px] font-bold">
                      {fill(t.multiGroup, { n: i + 1 })}
                      <span className="text-[12.5px] font-medium text-c-grey">{weekdayList(g.days)}</span>
                    </p>
                    <ul className="mb-2.5 flex flex-wrap gap-1.5">
                      {g.items.map((item) => {
                        const p = byId.get(item.productId);
                        if (!p) return null;
                        const to = g.items.length > 1 ? movableTo(groups, i, item, groupProducts) : [];
                        return (
                          <li key={lineKey(item)} className="flex min-h-9 items-center gap-1.5 rounded-full bg-c-wash py-1 pr-1 pl-3 text-[13px] font-semibold" data-testid="multi-line">
                            <span>
                              {cartLineName(item, p)} <span className="font-num">×{item.qty}</span>
                            </span>
                            {to.length > 0 ? (
                              <button
                                type="button"
                                className={`min-h-8 rounded-full bg-c-paper px-2.5 text-xs font-bold ${focusRing}`}
                                onClick={() => setMoves((m) => ({ ...m, [lineKey(item)]: to[0] }))}
                                data-testid="multi-move"
                              >
                                {fill(t.multiMove, { n: to[0] + 1 })}
                              </button>
                            ) : (
                              <span className="w-1.5" aria-hidden="true" />
                            )}
                          </li>
                        );
                      })}
                    </ul>
                    {dates === undefined ? (
                      <DatesSkeleton />
                    ) : dates === null ? (
                      <div className="flex items-center gap-3">
                        <p role="alert" className="text-sm font-semibold text-c-red">{t.datesFailed}</p>
                        <button type="button" className={`min-h-11 px-2 text-sm font-bold underline ${focusRing}`} onClick={requery}>
                          {t.retry}
                        </button>
                      </div>
                    ) : shown.length === 0 ? (
                      <p className="text-sm text-c-grey" data-testid="multi-no-dates">{t.multiNoDates}</p>
                    ) : (
                      <div className="-mx-5 flex snap-x snap-mandatory scroll-px-5 gap-2.5 overflow-x-auto px-5 pt-1 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                        {shown.map((d) => (
                          <DateCard
                            key={d.date}
                            option={d}
                            selected={chosen[i] === d.date}
                            reduced={reduced}
                            onSelect={() => {
                              if (d.state !== "AVAILABLE") return;
                              setSubmitError(null);
                              setGroupDates((x) => ({ ...x, [i]: d.date }));
                            }}
                          />
                        ))}
                      </div>
                    )}
                  </div>
                );
              })}
              {dateError ? <FieldError message={dateError.message} seq={errorSeq} testId="submit-error" /> : null}
            </Block>
          ) : (
          <Block
            n={1}
            title={t.datesTitle}
            note={leadHint}
            noteTestId="lead-hint"
            testId="dates"
          >
            {data ? (
              data.dates.length === 0 ? (
                <p className="text-sm text-c-grey" data-testid="no-dates">
                  {t.noDates}
                </p>
              ) : (
                <div className="-mx-5 flex snap-x snap-mandatory scroll-px-5 gap-2.5 overflow-x-auto px-5 pt-1 pb-2 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
                  {data.dates.map((d) => (
                    <DateCard
                      key={d.date}
                      option={d}
                      selected={selectedDate === d.date || hintDate === d.date}
                      reduced={reduced}
                      reason={blockerFor(d)?.short}
                      onSelect={() => {
                        setSubmitError(null);
                        if (d.state === "AVAILABLE") {
                          setSelectedDate(d.date);
                          setHintDate(null);
                        } else {
                          setHintDate(d.date);
                        }
                      }}
                    />
                  ))}
                </div>
              )
            ) : avail.status === "error" ? null : (
              <DatesSkeleton />
            )}
            {avail.status === "error" ? (
              <div className="mt-2 flex items-center gap-3">
                <p role="alert" className="text-sm font-semibold text-c-red">
                  {t.datesFailed}
                </p>
                <button type="button" className={`min-h-11 px-2 text-sm font-bold underline ${focusRing}`} onClick={requery}>
                  {t.retry}
                </button>
              </div>
            ) : null}
            {dateError ? (
              <FieldError message={dateError.message} seq={errorSeq} testId="submit-error">
                {hintRows}
                {dateError.suggestion && !hintRows ? (
                  <button
                    type="button"
                    className={`mt-2 min-h-11 rounded-full border-[1.5px] border-c-red px-4 text-sm font-bold text-c-red ${focusRing}`}
                    data-testid="suggestion"
                    onClick={() => {
                      setSelectedDate(dateError.suggestion!);
                      setHintDate(null);
                      setSubmitError(null);
                    }}
                  >
                    {fill(t.switchDate, { day: safeDayLabel(dateError.suggestion) })}
                  </button>
                ) : null}
              </FieldError>
            ) : null}
            {!dateError && blockerRow}
            {!dateError && hintRows ? (
              <div role="status" className="mt-2.5 text-[13.5px] leading-snug font-semibold text-c-red" data-testid="hints">
                {hintRows}
              </div>
            ) : null}
          </Block>
          )}

          {/* 2. Pickup or delivery */}
          <Block n={2} title={t.fulfillmentTitle}>
            <div
              role="radiogroup"
              className="relative grid h-[58px] grid-cols-2 rounded-[18px] bg-c-wash p-1"
            >
              <i
                aria-hidden="true"
                className="absolute top-1 bottom-1 left-1 w-[calc(50%-4px)] rounded-[14px] bg-c-paper shadow-[0_2px_10px_rgba(0,0,0,0.08)] transition-transform duration-[450ms] ease-[var(--ease)] motion-reduce:transition-none"
                style={{ transform: delivery ? "translateX(100%)" : "none" }}
              />
              {(["PICKUP", "DELIVERY"] as const).map((f) => {
                const checked = fulfillment === f;
                return (
                  <label
                    key={f}
                    className={`relative flex cursor-pointer items-center justify-center rounded-[14px] text-base font-bold transition-colors duration-300 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-[3px] has-[:focus-visible]:outline-current ${checked ? "text-c-ink" : "text-c-grey"}`}
                  >
                    <input
                      type="radio"
                      name="fulfillment"
                      value={f}
                      checked={checked}
                      onChange={() => setFulfillment(f)}
                      className="absolute inset-0 h-full w-full cursor-pointer opacity-0"
                    />
                    {f === "PICKUP" ? t.pickup : t.delivery}
                  </label>
                );
              })}
            </div>
            <div className="mt-2.5 text-[13px] leading-[1.55] text-c-grey">
              {delivery ? (
                <>
                  <p>
                    <span data-testid="delivery-fee">
                      {fill(t.deliveryFee, {
                        fee: formatDollars(menu.deliveryFeeCents),
                        min: formatDollars(menu.freeDeliveryMinCents),
                      })}
                    </span>
                    {gap > 0 && !multi ? (
                      <>
                        {t.deliveryGapJoin}
                        <b className="font-bold text-c-red" data-testid="delivery-gap">
                          {fill(t.freeDeliveryGap, { gap: formatCents(gap) })}
                        </b>
                      </>
                    ) : null}
                  </p>
                  <p>{t.deliveryArrange}</p>
                </>
              ) : (
                <p className="break-words" data-testid="pickup-note">
                  {menu.pickupNote}
                </p>
              )}
            </div>
          </Block>

          {/* 3. WeChat ID */}
          <Block n={3} title={t.wechatLabel}>
            <input
              name="wechatId"
              aria-label={t.wechatLabel}
              placeholder={t.wechatHint}
              className="w-full rounded-none border-0 border-b-2 border-c-line bg-transparent pt-2 pb-2.5 text-[21px] leading-[1.3] font-semibold text-c-ink outline-none transition-[border-color,box-shadow] duration-200 placeholder:font-medium placeholder:text-c-grey focus:border-c-ink focus:shadow-[0_1px_0_0_var(--c-ink)] aria-[invalid=true]:border-c-red aria-[invalid=true]:shadow-[0_1px_0_0_var(--c-red)]"
              value={wechatId}
              maxLength={WECHAT_MAX}
              required
              autoComplete="off"
              autoCapitalize="none"
              autoCorrect="off"
              spellCheck={false}
              aria-invalid={wechatError ? true : undefined}
              aria-describedby={wechatError ? "wechat-error" : undefined}
              onChange={(e) => {
                setWechatId(e.target.value);
                setWechatError(null);
              }}
            />
            {wechatError ? (
              <FieldError
                id="wechat-error"
                message={wechatError}
                seq={errorSeq}
                scroll={!dateError}
                testId="wechat-error"
              />
            ) : null}
          </Block>

          {/* 4. Note */}
          <Block n={4} title={t.noteLabel} note={t.noteOptional}>
            <textarea
              name="note"
              aria-label={t.noteLabel}
              rows={3}
              className="min-h-[92px] w-full resize-none rounded-2xl border-[1.5px] border-c-line px-3.5 py-3 text-base leading-normal text-c-ink outline-none transition-colors focus:border-c-ink"
              value={note}
              maxLength={NOTE_MAX}
              onChange={(e) => setNote(e.target.value.slice(0, NOTE_MAX))}
            />
            {note.length >= NOTE_COUNTER_FROM ? (
              <p className="mt-1.5 text-right text-xs text-c-grey tabular-nums" data-testid="note-counter">
                {fill(t.noteCounter, { count: note.length, max: NOTE_MAX })}
              </p>
            ) : null}
          </Block>

          {/* Honeypot for bots: hidden from people and assistive tech. */}
          <div aria-hidden="true" style={{ position: "absolute", left: "-10000px", width: 1, height: 1, overflow: "hidden" }}>
            <input
              type="text"
              name="website"
              tabIndex={-1}
              autoComplete="off"
              aria-hidden="true"
              value={website}
              onChange={(e) => setWebsite(e.target.value)}
            />
          </div>

          <CouponBlock
            coupons={coupons}
            selected={coupon}
            onSelect={(code) => {
              setCouponCode(code);
              setGiftFlavorId(null);
              setRefusedCoupon(null);
            }}
            refused={refusedCoupon}
            onAdd={async (code) => {
              const c = await addCoupon(code, wechatId);
              if (!c) return false;
              setCoupons((all) => [c, ...all.filter((x) => x.code !== c.code)]);
              setCouponCode(c.code);
              setGiftFlavorId(null);
              setRefusedCoupon(null);
              return true;
            }}
            wechatId={wechatId}
            preview={couponPreview}
            needDate={!!coupon && (multi ? !allChosen : !selectedDate)}
            byId={byId}
            giftFlavorId={giftFlavorId}
            onGiftFlavor={setGiftFlavorId}
            wechatMismatch={!!coupon && !!wechatId.trim() && wechatId.trim() !== coupon.wechatId}
          />

          {/* Totals (server-computed, display only) */}
          <section className="mt-[34px] border-t-[1.5px] border-c-ink pt-[18px]" data-rise="" data-testid="totals">
            {multi ? (
              multiData ? (
                <>
                  {multiData.parts.map((p) => (
                    <div key={p.pickupDate} className="flex items-baseline justify-between text-[15px] leading-8" data-testid="total-part">
                      <span>{fill(t.multiPartLine, { day: safeDayLabel(p.pickupDate) })}</span>
                      <span className="font-num font-semibold">{formatCents(p.pricing.subtotalCents + p.pricing.deliveryFeeCents)}</span>
                    </div>
                  ))}
                  {couponUsable && couponPreview && couponPreview.discountCents > 0 ? (
                    <div className="flex items-baseline justify-between text-[15px] leading-8 text-c-red" data-testid="total-discount">
                      <span>{copy.customer.thanksgiving.couponLine}</span>
                      <span className="font-num font-semibold">−{formatCents(couponPreview.discountCents)}</span>
                    </div>
                  ) : null}
                  <div className="mt-1.5 flex items-baseline justify-between font-display text-lg leading-none">
                    <span>{t.total}</span>
                    <RollNumber value={formatCents(multiData.pricing.totalCents)} className="font-num text-[40px] leading-[1.15] font-bold" testId="total-total" />
                  </div>
                </>
              ) : allChosen ? (
                <div className="ui-skel h-12 rounded-2xl" aria-hidden="true" />
              ) : (
                <p className="text-sm text-c-grey" data-testid="multi-total-wait">{t.multiPickAll}</p>
              )
            ) : data ? (
              <>
                {delivery ? (
                  <div className="flex items-baseline justify-between text-[15px] leading-8">
                    <span>{t.deliveryFeeLabel}</span>
                    <RollNumber value={formatCents(data.pricing.deliveryFeeCents)} className="font-num font-semibold" testId="total-fee" />
                  </div>
                ) : null}
                {couponUsable && couponPreview && couponPreview.discountCents > 0 ? (
                  <div className="flex items-baseline justify-between text-[15px] leading-8 text-c-red" data-testid="total-discount">
                    <span>{copy.customer.thanksgiving.couponLine}</span>
                    <span className="font-num font-semibold">−{formatCents(couponPreview.discountCents)}</span>
                  </div>
                ) : null}
                <div className="mt-1.5 flex items-baseline justify-between font-display text-lg leading-none">
                  <span>{t.total}</span>
                  <RollNumber value={formatCents(data.pricing.totalCents)} className="font-num text-[40px] leading-[1.15] font-bold" testId="total-total" />
                </div>
              </>
            ) : (
              <div className="ui-skel h-12 rounded-2xl" aria-hidden="true" />
            )}
          </section>

          <p className="mt-3.5 mb-[18px] text-[13px] leading-normal text-c-grey">{t.payLater}</p>

          {bottomError ? <FieldError message={bottomError.message} seq={errorSeq} testId="submit-error" /> : null}
          {blockedReason ? (
            <p className="mt-3 text-[13.5px] leading-snug font-semibold text-c-red" data-testid="submit-blocked">
              {blockedReason}
            </p>
          ) : null}

          <button
            type="submit"
            className={`mt-3 flex h-[58px] w-full items-center justify-center rounded-[29px] bg-c-ink text-base leading-none font-bold text-c-paper transition-transform duration-[180ms] active:scale-95 disabled:opacity-35 motion-reduce:active:scale-100 ${focusRing}`}
            disabled={submitting || !orderingEnabled || hasCartProblem}
            data-testid="submit"
          >
            {submitting ? t.submitting : t.submit}
          </button>
        </form>
      </main>
      <SiteFooter ownerWechatId={menu.ownerWechatId} />
      <AssistantEntry mode="checkout" products={menu.products} maxQty={menu.maxQtyPerItem} fulfillment={fulfillment} />
    </Shell>
  );
}
