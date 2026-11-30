"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { AdminCard } from "@/components/admin/AdminCard";
import { PageHeader } from "@/components/admin/PageHeader";
import { CopyButton, inputClass, primaryBtn, secondaryBtn } from "@/components/admin/orders/shared";
import { useProducts } from "@/components/admin/products/useProducts";
import { fill } from "@/components/customer/format";
import { copy } from "@/copy";
import { cutoffAt } from "@/domain/cutoff";
import { localDateOf } from "@/domain/dates";
import { formatCents } from "@/domain/pricing";
import { adminApi } from "@/lib/adminApi";

const t = copy.admin.draw;

interface Campaign {
  enabled: boolean;
  startAt: string;
  endAt: string;
  couponEndAt: string;
}
interface Prize {
  id: string;
  label: string;
  kind: "COUPON" | "GIFT";
  thresholdCents: number;
  amountCents: number;
  productId: string | null;
  flavorId: string | null;
  qty: number;
  weight: number;
  cap: number | null;
  awarded: number;
  sort: number;
  active: boolean;
}
interface Coupon {
  id: string;
  code: string;
  label: string;
  wechatIdNorm: string;
  source: string;
  status: string;
  voided: boolean;
  expiresAt: string;
  redeemedOrderId: string | null;
  createdAt: string;
}

const dollars = (cents: number) => (cents / 100).toFixed(cents % 100 ? 2 : 0);
const toCents = (v: string) => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : NaN;
};
/** Admin dates are Chicago days: start 00:00, ends 23:59. */
const dayOf = (iso: string) => localDateOf(new Date(iso));
const startOf = (d: string) => cutoffAt(d, 0, "00:00").toISOString();
const endOf = (d: string) => cutoffAt(d, 0, "23:59").toISOString();

type Draft = { label: string; kind: "COUPON" | "GIFT"; threshold: string; amount: string; productId: string; flavorId: string; qty: string; weight: string; cap: string; active: boolean };
const draftOf = (p?: Prize): Draft => ({
  label: p?.label ?? "",
  kind: p?.kind ?? "COUPON",
  threshold: p ? dollars(p.thresholdCents) : "",
  amount: p ? dollars(p.amountCents) : "",
  productId: p?.productId ?? "",
  flavorId: p?.flavorId ?? "",
  qty: String(p?.qty ?? 1),
  weight: String(p?.weight ?? 10),
  cap: p?.cap == null ? "" : String(p.cap),
  active: p?.active ?? true,
});

/** 感恩节抽奖: the campaign window and switch, the wheel's prizes, codes to send over WeChat, and who won what. */
export function DrawAdminPage() {
  const productsState = useProducts();
  const products = useMemo(() => (productsState.status === "ready" ? productsState.products.filter((p) => p.status !== "ARCHIVED") : []), [productsState]);
  const [campaign, setCampaign] = useState<Campaign | null>(null);
  const [prizes, setPrizes] = useState<Prize[]>([]);
  const [coupons, setCoupons] = useState<Coupon[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [tick, setTick] = useState(0);
  const [editing, setEditing] = useState<string | "new" | null>(null);
  const [draft, setDraft] = useState<Draft>(draftOf());
  const [count, setCount] = useState("20");
  const [fresh, setFresh] = useState<string[]>([]);

  useEffect(() => {
    const ctrl = new AbortController();
    void (async () => {
      const [d, c] = await Promise.all([
        adminApi<{ campaign: Campaign | null; prizes: Prize[] }>("/api/admin/draw", { signal: ctrl.signal }),
        adminApi<{ coupons: Coupon[] }>("/api/admin/draw/coupons", { signal: ctrl.signal }),
      ]);
      if (ctrl.signal.aborted) return;
      if (d.ok) {
        setCampaign(d.data.campaign);
        setPrizes(d.data.prizes);
      } else if (d.error !== "UNAUTHORIZED") setError(d.message || t.loadFailed);
      if (c.ok) setCoupons(c.data.coupons);
    })();
    return () => ctrl.abort();
  }, [tick]);

  const act = useCallback(async (path: string, method: string, body: unknown) => {
    setBusy(true);
    setError(null);
    const r = await adminApi<Record<string, unknown>>(path, { method, body });
    setBusy(false);
    if (!r.ok) {
      setError(r.message || t.failed);
      return null;
    }
    setTick((n) => n + 1);
    return r.data;
  }, []);

  const totalWeight = prizes.filter((p) => p.active).reduce((n, p) => n + p.weight, 0) || 1;
  const productName = (id: string | null) => products.find((p) => p.id === id)?.name ?? "";

  const savePrize = async () => {
    const threshold = draft.threshold.trim() === "" ? 0 : toCents(draft.threshold);
    const amount = draft.kind === "COUPON" ? toCents(draft.amount) : 0;
    const weight = Number(draft.weight);
    const cap = draft.cap.trim() === "" ? null : Number(draft.cap);
    if (!draft.label.trim() || Number.isNaN(threshold) || Number.isNaN(amount) || !Number.isInteger(weight) || weight < 1 || (cap !== null && (!Number.isInteger(cap) || cap < 0))) {
      setError(t.invalid);
      return;
    }
    const current = prizes.find((p) => p.id === editing);
    const body = {
      label: draft.label.trim(),
      kind: draft.kind,
      thresholdCents: threshold,
      amountCents: amount,
      productId: draft.kind === "GIFT" ? draft.productId || null : null,
      flavorId: draft.kind === "GIFT" ? draft.flavorId || null : null,
      qty: Math.max(1, Number(draft.qty) || 1),
      weight,
      cap,
      sort: current?.sort ?? Math.min(7, prizes.length),
      active: draft.active,
    };
    const ok = await act(editing === "new" ? "/api/admin/draw/prizes" : `/api/admin/draw/prizes/${editing}`, editing === "new" ? "POST" : "PATCH", body);
    if (ok) setEditing(null);
  };

  const move = (i: number, d: -1 | 1) => {
    const ids = prizes.map((p) => p.id);
    const j = i + d;
    if (j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    void act("/api/admin/draw/prizes/order", "PATCH", { ids });
  };

  const draftProduct = products.find((p) => p.id === draft.productId);

  return (
    <div>
      <PageHeader title={t.title} />
      {error ? (
        <p role="alert" className="mb-3 text-sm text-danger">
          {error}
        </p>
      ) : null}

      <AdminCard title={t.campaignTitle} className="mb-4">
        {campaign ? (
          <div className="flex flex-col gap-3">
            <label className="flex min-h-11 items-center gap-3">
              <input
                type="checkbox"
                className="size-5 accent-accent"
                checked={campaign.enabled}
                disabled={busy}
                onChange={(e) => void act("/api/admin/draw", "PATCH", { ...campaign, enabled: e.target.checked })}
                data-testid="draw-enabled"
              />
              <span className="font-medium">{campaign.enabled ? t.on : t.off}</span>
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  ["startAt", t.start, startOf],
                  ["endAt", t.end, endOf],
                  ["couponEndAt", t.couponEnd, endOf],
                ] as const
              ).map(([k, label, toIso]) => (
                <label key={k} className="flex flex-col gap-1 text-sm">
                  {label}
                  <input
                    type="date"
                    className={inputClass}
                    value={dayOf(campaign[k])}
                    disabled={busy}
                    onChange={(e) => e.target.value && void act("/api/admin/draw", "PATCH", { ...campaign, [k]: toIso(e.target.value) })}
                  />
                </label>
              ))}
            </div>
          </div>
        ) : (
          <p className="text-muted">{t.loading}</p>
        )}
      </AdminCard>

      <AdminCard title={t.prizesTitle} className="mb-4">
        <ul className="flex flex-col divide-y divide-line">
          {prizes.map((p, i) => (
            <li key={p.id} className={`py-2 ${p.active ? "" : "opacity-60"}`} data-testid="draw-prize">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <span className="font-medium">
                  {p.label}
                  <small className="ml-2 text-muted">
                    {p.kind === "COUPON"
                      ? fill(t.couponRule, { threshold: formatCents(p.thresholdCents), amount: formatCents(p.amountCents) })
                      : fill(t.giftRule, { name: productName(p.productId), qty: p.qty, threshold: formatCents(p.thresholdCents) })}
                  </small>
                </span>
                <span className="text-sm">
                  {fill(t.odds, { pct: p.active ? ((p.weight / totalWeight) * 100).toFixed(1) : "0" })} · {p.cap == null ? fill(t.awardedOpen, { n: p.awarded }) : fill(t.awardedCap, { n: p.awarded, cap: p.cap })}
                </span>
              </div>
              <div className="mt-1 flex gap-2">
                <button type="button" className={secondaryBtn} onClick={() => { setEditing(p.id); setDraft(draftOf(p)); }}>{t.edit}</button>
                <button type="button" aria-label={t.up} className={secondaryBtn} disabled={busy || i === 0} onClick={() => move(i, -1)}>↑</button>
                <button type="button" aria-label={t.down} className={secondaryBtn} disabled={busy || i === prizes.length - 1} onClick={() => move(i, 1)}>↓</button>
              </div>
            </li>
          ))}
        </ul>
        {editing ? (
          <div className="mt-3 grid grid-cols-2 gap-2 rounded-xl border border-line p-3" data-testid="draw-prize-form">
            <label className="col-span-2 flex flex-col gap-1 text-sm">{t.label}<input className={inputClass} value={draft.label} onChange={(e) => setDraft({ ...draft, label: e.target.value })} /></label>
            <label className="flex flex-col gap-1 text-sm">{t.kind}
              <select className={inputClass} value={draft.kind} onChange={(e) => setDraft({ ...draft, kind: e.target.value as Draft["kind"] })}>
                <option value="COUPON">{t.kindCoupon}</option>
                <option value="GIFT">{t.kindGift}</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-sm">{t.threshold}<input inputMode="decimal" className={inputClass} value={draft.threshold} onChange={(e) => setDraft({ ...draft, threshold: e.target.value })} /></label>
            {draft.kind === "COUPON" ? (
              <label className="flex flex-col gap-1 text-sm">{t.amount}<input inputMode="decimal" className={inputClass} value={draft.amount} onChange={(e) => setDraft({ ...draft, amount: e.target.value })} /></label>
            ) : (
              <>
                <label className="flex flex-col gap-1 text-sm">{t.product}
                  <select className={inputClass} value={draft.productId} onChange={(e) => setDraft({ ...draft, productId: e.target.value, flavorId: "" })}>
                    <option value="">—</option>
                    {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                  </select>
                </label>
                {(draftProduct?.flavors?.length ?? 0) > 0 ? (
                  <label className="flex flex-col gap-1 text-sm">{t.flavor}
                    <select className={inputClass} value={draft.flavorId} onChange={(e) => setDraft({ ...draft, flavorId: e.target.value })}>
                      <option value="">{t.flavorAny}</option>
                      {draftProduct!.flavors!.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                    </select>
                  </label>
                ) : null}
                <label className="flex flex-col gap-1 text-sm">{t.qty}<input inputMode="numeric" className={inputClass} value={draft.qty} onChange={(e) => setDraft({ ...draft, qty: e.target.value })} /></label>
              </>
            )}
            <label className="flex flex-col gap-1 text-sm">{t.weight}<input inputMode="numeric" className={inputClass} value={draft.weight} onChange={(e) => setDraft({ ...draft, weight: e.target.value })} /></label>
            <label className="flex flex-col gap-1 text-sm">{t.cap}<input inputMode="numeric" placeholder={t.capNone} className={inputClass} value={draft.cap} onChange={(e) => setDraft({ ...draft, cap: e.target.value })} /></label>
            <label className="col-span-2 flex min-h-11 items-center gap-3"><input type="checkbox" className="size-5 accent-accent" checked={draft.active} onChange={(e) => setDraft({ ...draft, active: e.target.checked })} />{t.active}</label>
            <div className="col-span-2 flex gap-2">
              <button type="button" className={primaryBtn} disabled={busy} onClick={() => void savePrize()} data-testid="draw-prize-save">{t.save}</button>
              <button type="button" className={secondaryBtn} onClick={() => setEditing(null)}>{t.cancel}</button>
            </div>
          </div>
        ) : prizes.length < 8 ? (
          <button type="button" className={`${secondaryBtn} mt-3`} onClick={() => { setEditing("new"); setDraft(draftOf()); }}>{t.addPrize}</button>
        ) : null}
        <p className="mt-2 text-sm text-muted">{t.prizesHint}</p>
      </AdminCard>

      <AdminCard title={t.codesTitle} className="mb-4">
        <p className="mb-2 text-sm text-muted">{t.codesHint}</p>
        <div className="flex items-center gap-2">
          <input inputMode="numeric" className={`${inputClass} w-24`} value={count} onChange={(e) => setCount(e.target.value)} aria-label={t.codesCount} />
          <button
            type="button"
            className={primaryBtn}
            disabled={busy}
            onClick={async () => {
              const n = Number(count);
              if (!Number.isInteger(n) || n < 1 || n > 1000) return setError(t.invalid);
              const r = (await act("/api/admin/draw/codes", "POST", { count: n })) as { codes?: string[] } | null;
              if (r?.codes) setFresh(r.codes);
            }}
            data-testid="draw-generate"
          >
            {t.generate}
          </button>
        </div>
        {fresh.length > 0 ? (
          <div className="mt-3">
            <textarea readOnly className={`${inputClass} h-40 w-full font-mono text-sm`} value={fresh.join("\n")} data-testid="draw-codes" />
            <CopyButton text={fresh.join("\n")} label={t.copyAll} className="mt-2" />
          </div>
        ) : null}
      </AdminCard>

      <AdminCard title={t.couponsTitle}>
        {coupons.length === 0 ? (
          <p className="text-muted">{t.noCoupons}</p>
        ) : (
          <ul className="flex flex-col divide-y divide-line text-sm">
            {coupons.map((c) => (
              <li key={c.id} className="flex flex-wrap items-center justify-between gap-2 py-2" data-testid="draw-coupon">
                <span>
                  <b>{c.label}</b> · {c.wechatIdNorm} · <span className="font-mono">{c.code}</span>
                </span>
                <span className="flex items-center gap-2">
                  <span className="text-muted">{c.voided ? t.voided : t.status[c.status as keyof typeof t.status] ?? c.status}</span>
                  {c.status === "AVAILABLE" && !c.voided ? (
                    <button type="button" className={secondaryBtn} disabled={busy} onClick={() => void act(`/api/admin/draw/coupons/${c.id}/void`, "POST", {})}>
                      {t.void}
                    </button>
                  ) : null}
                </span>
              </li>
            ))}
          </ul>
        )}
      </AdminCard>
    </div>
  );
}
