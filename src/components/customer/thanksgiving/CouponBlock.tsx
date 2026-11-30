"use client";

import { copy } from "@/copy";
import { formatCents } from "@/domain/pricing";
import type { CouponPreview, MenuProduct } from "@/lib/api";
import { fill } from "../format";
import type { CouponDetail } from "./drawApi";

const t = copy.customer.thanksgiving;

/**
 * D197 at checkout: the 感恩节 coupon this phone holds, applied automatically. Shows what it takes off, or how much
 * more the bag needs ("再买 $4.20 就能用"), a flavour pick for a flavoured gift, and a note when the order's WeChat
 * ID is not the one the coupon is bound to.
 */
export function CouponBlock({
  coupons,
  selected,
  onSelect,
  preview,
  needDate,
  byId,
  giftFlavorId,
  onGiftFlavor,
  wechatMismatch,
}: Readonly<{
  coupons: CouponDetail[];
  selected: CouponDetail | null;
  onSelect: (code: string | null) => void;
  preview: CouponPreview | null | undefined;
  needDate: boolean;
  byId: Map<string, MenuProduct>;
  giftFlavorId: string | null;
  onGiftFlavor: (id: string) => void;
  wechatMismatch: boolean;
}>) {
  if (coupons.length === 0) return null;
  const giftProduct = selected?.kind === "GIFT" && selected.productId ? byId.get(selected.productId) : undefined;
  const giftFlavors = giftProduct && !selected?.flavorId ? (giftProduct.flavors ?? []) : [];
  let line: string;
  if (!selected) line = t.couponNone;
  else if (needDate) line = t.couponPickDate;
  else if (!preview) line = t.couponChecking;
  else if (preview.missingCents > 0) line = fill(t.couponMissing, { gap: formatCents(preview.missingCents), label: selected.label });
  else if (selected.kind === "GIFT") line = preview.capacityAvailable ? fill(t.couponGift, { label: selected.label }) : t.couponGiftFull;
  else line = fill(t.couponSaved, { amount: formatCents(preview.discountCents) });
  const good = !!preview && preview.missingCents === 0 && (selected?.kind !== "GIFT" || preview.capacityAvailable);
  return (
    <section className="tg-coupon" data-testid="tg-checkout-coupon">
      <div className="tg-coupon-h">
        <img src="/brand/thanksgiving/icon-coupon.webp" alt="" width={36} height={36} />
        <div className="min-w-0 flex-1">
          <p className="tg-coupon-t">{selected ? selected.label : t.mineTitle}</p>
          <p className={`tg-coupon-s ${good ? "is-good" : ""}`} data-testid="tg-coupon-line">
            {line}
          </p>
        </div>
      </div>
      {coupons.length > 1 || selected ? (
        <select
          aria-label={t.couponChoose}
          className="tg-coupon-pick"
          value={selected?.code ?? ""}
          onChange={(e) => onSelect(e.target.value || null)}
          data-testid="tg-coupon-select"
        >
          {coupons.map((c) => (
            <option key={c.code} value={c.code}>
              {c.label}
            </option>
          ))}
          <option value="">{t.couponNotNow}</option>
        </select>
      ) : null}
      {giftFlavors.length > 0 ? (
        <div className="tg-coupon-flavors" role="radiogroup" aria-label={t.giftFlavor}>
          {giftFlavors.map((f) => (
            <button key={f.id} type="button" role="radio" aria-checked={giftFlavorId === f.id} onClick={() => onGiftFlavor(f.id)} data-testid="tg-gift-flavor">
              {f.name}
            </button>
          ))}
        </div>
      ) : null}
      {selected && wechatMismatch ? (
        <p className="tg-coupon-warn" data-testid="tg-coupon-wechat">
          {fill(t.couponWechat, { wechat: selected.wechatId })}
        </p>
      ) : null}
    </section>
  );
}
