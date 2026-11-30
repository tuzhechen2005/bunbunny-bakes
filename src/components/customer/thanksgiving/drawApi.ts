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

export async function spin(code: string, wechatId: string, fallback: string): Promise<SpinResult> {
  try {
    const r = await fetch("/api/draw/spin", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: code.trim(), wechatId: wechatId.trim() }),
      cache: "no-store",
    });
    const j = (await r.json().catch(() => null)) as
      | { slot?: number; prize?: { label: string; kind: "COUPON" | "GIFT" }; coupon?: { code: string; expiresAt: string }; message?: string }
      | null;
    if (!r.ok || !j || typeof j.slot !== "number" || !j.coupon || !j.prize) return { ok: false, message: j?.message || fallback };
    const coupon: WonCoupon = { code: j.coupon.code, expiresAt: j.coupon.expiresAt, label: j.prize.label, kind: j.prize.kind, wechatId: wechatId.trim() };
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
