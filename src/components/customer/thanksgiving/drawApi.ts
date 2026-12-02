// 感恩节抽奖 (D196–D198) client side: the public wheel config, a spin, and the coupons this phone has won.
// Everything about the campaign lives in this folder; removing it and the two mount points takes it off the site.

export interface DrawPrizeView {
  slot: number;
  label: string;
  kind: "COUPON" | "GIFT";
}
export interface DrawConfig {
  active: boolean;
  endAt: string | null;
  prizes: DrawPrizeView[];
}
export interface WonCoupon {
  code: string;
  /** Kept on this phone only, to fill checkout; the coupon is bound to it on the server. */
  wechatId: string;
  label: string;
  kind: "COUPON" | "GIFT";
  expiresAt: string;
}
export type SpinResult =
  | { ok: true; slot: number; coupon: WonCoupon }
  | { ok: false; message: string };

const STORE = "bb_tg_coupons_v1";

export async function fetchDraw(): Promise<DrawConfig | null> {
  try {
    const r = await fetch("/api/draw", { cache: "no-store" });
    return r.ok ? ((await r.json()) as DrawConfig) : null;
  } catch {
    return null;
  }
}

/**
 * The server refuses a bad, used or out-of-time code with one generic answer (no guessing which codes exist);
 * the customer sees our own line for it, and a separate one when they tried too often.
 */
export async function spin(code: string, wechatId: string, fallback: string, tooMany = fallback): Promise<SpinResult> {
  try {
    const r = await fetch("/api/draw/spin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code.trim(), wechatId: wechatId.trim() }),
      cache: "no-store",
    });
    const j = (await r.json().catch(() => null)) as
      | { slot?: number; label?: string; kind?: "COUPON" | "GIFT"; coupon?: { code: string; expiresAt: string }; message?: string }
      | null;
    if (r.status === 429) return { ok: false, message: tooMany };
    if (!r.ok || !j || typeof j.slot !== "number" || j.slot < 0 || !j.coupon || !j.label || !j.kind) return { ok: false, message: fallback };
    const coupon: WonCoupon = { code: j.coupon.code, expiresAt: j.coupon.expiresAt, label: j.label, kind: j.kind, wechatId: wechatId.trim() };
    saveCoupon(coupon);
    return { ok: true, slot: j.slot, coupon };
  } catch {
    return { ok: false, message: fallback };
  }
}

export function readCoupons(now = Date.now()): WonCoupon[] {
  try {
    const list = JSON.parse(localStorage.getItem(STORE) ?? "[]") as WonCoupon[];
    return Array.isArray(list) ? list.filter((c) => c && typeof c.code === "string" && Date.parse(c.expiresAt) > now) : [];
  } catch {
    return [];
  }
}

function saveCoupon(c: WonCoupon) {
  try {
    const list = readCoupons().filter((x) => x.code !== c.code);
    localStorage.setItem(STORE, JSON.stringify([c, ...list].slice(0, 20)));
  } catch {
    /* private mode: the result card still shows the code to screenshot */
  }
}

export function forgetCoupon(code: string) {
  try {
    localStorage.setItem(STORE, JSON.stringify(readCoupons().filter((c) => c.code !== code)));
  } catch {
    /* ignore */
  }
}

/**
 * Puts a coupon back on this phone by its code (won on another phone or browser, or lost). The server only
 * answers for the WeChat ID it was won with; returns null when it is unknown, spent or expired.
 */
export async function addCoupon(code: string, wechatId: string): Promise<CouponDetail | null> {
  try {
    const r = await fetch("/api/draw/coupons", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ codes: [code.trim().toUpperCase()], wechatId: wechatId.trim() }),
      cache: "no-store",
    });
    if (!r.ok) return null;
    const j = (await r.json()) as { coupons?: Omit<CouponDetail, "wechatId">[] };
    const c = j.coupons?.find((x) => x.status === "AVAILABLE");
    if (!c) return null;
    saveCoupon({ code: c.code, wechatId: wechatId.trim(), label: c.label, kind: c.kind, expiresAt: c.expiresAt });
    return { ...c, wechatId: wechatId.trim() };
  } catch {
    return null;
  }
}

/** The server's view of a coupon this phone holds (only returned for the matching WeChat ID). */
export interface CouponDetail {
  code: string;
  label: string;
  kind: "COUPON" | "GIFT";
  thresholdCents: number;
  amountCents: number;
  productId: string | null;
  flavorId: string | null;
  qty: number | null;
  expiresAt: string;
  status: "AVAILABLE" | "REDEEMED" | "EXPIRED";
  wechatId: string;
}

/** Checks this phone's coupons with the server; keeps the usable ones, drops spent or expired ones from the phone. */
export async function usableCoupons(): Promise<CouponDetail[]> {
  const mine = readCoupons();
  const byWechat = new Map<string, string[]>();
  for (const c of mine) byWechat.set(c.wechatId, [...(byWechat.get(c.wechatId) ?? []), c.code]);
  const out: CouponDetail[] = [];
  for (const [wechatId, codes] of byWechat) {
    try {
      const r = await fetch("/api/draw/coupons", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ codes, wechatId }),
        cache: "no-store",
      });
      if (!r.ok) continue;
      const j = (await r.json()) as { coupons?: Omit<CouponDetail, "wechatId">[] };
      for (const c of j.coupons ?? []) {
        if (c.status === "AVAILABLE") out.push({ ...c, wechatId });
        else forgetCoupon(c.code);
      }
    } catch {
      /* offline: no coupon this time */
    }
  }
  // The biggest saving first; a gift counts as the best.
  return out.sort((a, b) => (b.kind === "GIFT" ? 1 : 0) - (a.kind === "GIFT" ? 1 : 0) || b.amountCents - a.amountCents);
}
