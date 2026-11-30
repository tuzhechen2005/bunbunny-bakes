"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { copy } from "@/copy";
import { haptic, useMotionPrefs } from "@/lib/motion/react";
import { pushOverlay } from "@/lib/overlayHistory";
import { fetchDraw, readCoupons, spin, type DrawConfig, type WonCoupon } from "./drawApi";
import { Wheel, type WheelHandle } from "./Wheel";
import "./thanksgiving.css";

const t = copy.customer.thanksgiving;
const WECHAT_KEY = "bb_tg_wechat";

const shortDate = (iso: string) =>
  new Intl.DateTimeFormat("zh-CN", { timeZone: "America/Chicago", month: "numeric", day: "numeric" }).format(new Date(iso));

/**
 * 感恩节 on the home page (D196): a warm banner at the very top while the campaign runs, opening the full-screen
 * wheel. A spin needs a 抽奖码 (from the owner over WeChat, or from a confirmed order) and the WeChat ID the
 * coupon is bound to. Renders nothing when the campaign is off or over, so it can stay mounted until removed.
 */
export function ThanksgivingDraw() {
  const { reduced } = useMotionPrefs();
  const [config, setConfig] = useState<DrawConfig | null>(null);
  const [open, setOpen] = useState(false);
  const [coupons, setCoupons] = useState<WonCoupon[]>([]);
  const [code, setCode] = useState("");
  const [wechatId, setWechatId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [spinning, setSpinning] = useState(false);
  const [won, setWon] = useState<WonCoupon | null>(null);
  const wheel = useRef<WheelHandle>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const leave = useRef<(() => void) | null>(null);

  useEffect(() => {
    let live = true;
    void fetchDraw().then((c) => {
      if (!live) return;
      setConfig(c);
      setCoupons(readCoupons());
      try {
        setWechatId(localStorage.getItem(WECHAT_KEY) ?? "");
        // An order page link brings its code: /?draw=CODE opens the wheel with it filled in.
        const fromLink = new URLSearchParams(window.location.search).get("draw");
        if (fromLink && c?.active) {
          setCode(fromLink);
          setOpen(true);
        }
      } catch {
        /* storage blocked: the form just starts empty */
      }
    });
    return () => {
      live = false;
    };
  }, []);

  const shut = useCallback(() => {
    if (dialog.current?.open) dialog.current.close();
    setOpen(false);
    setWon(null);
    setError(null);
  }, []);

  useEffect(() => {
    if (!open) return;
    dialog.current?.showModal();
    leave.current = pushOverlay(shut);
  }, [open, shut]);

  const close = () => {
    if (spinning) return;
    leave.current?.();
    leave.current = null;
    shut();
  };

  async function go(e: FormEvent) {
    e.preventDefault();
    if (spinning) return;
    if (!code.trim()) return setError(t.needCode);
    if (!wechatId.trim()) return setError(t.needWechat);
    setError(null);
    setSpinning(true);
    const r = await spin(code, wechatId, t.failed, t.tooMany);
    if (!r.ok) {
      setSpinning(false);
      return setError(r.message);
    }
    try {
      localStorage.setItem(WECHAT_KEY, wechatId.trim());
    } catch {
      /* ignore */
    }
    await wheel.current?.spinTo(r.slot, reduced);
    haptic(30);
    setSpinning(false);
    setCode("");
    setWon(r.coupon);
    setCoupons(readCoupons());
  }

  if (!config?.active) return null;

  return (
    <>
      {/* A paper ticket on the page's own colour, stamped like the rest of the shop. */}
      <div className="tg-entry">
        <button type="button" className="tg-banner" onClick={() => setOpen(true)} data-testid="tg-banner">
          <img src="/brand/thanksgiving/banner-bunny.webp" alt="" className="tg-banner-art" />
          <span className="tg-banner-t">
            <b>{t.bannerTitle}</b>
            <small>{coupons.length > 0 ? `${t.bannerMine} · ${coupons.length}` : config.endAt ? `${t.bannerSub} · ${shortDate(config.endAt)} ${t.ends}` : t.bannerSub}</small>
          </span>
          <span className="tg-banner-stamp" aria-hidden="true">
            {coupons.length > 0 ? t.stampMine : t.stampGo}
          </span>
        </button>
      </div>

      {open ? (
        <dialog
          ref={dialog}
          className="tg-sheet"
          aria-label={t.bannerTitle}
          onCancel={(e) => {
            e.preventDefault();
            close();
          }}
          data-testid="tg-sheet"
        >
          <button type="button" className="tg-x" aria-label={t.close} onClick={close} disabled={spinning}>
            ×
          </button>
          <h2 className="tg-title">{t.bannerTitle}</h2>
          <Wheel ref={wheel} prizes={config.prizes} />

          {won ? (
            <div className="tg-won" role="status" data-testid="tg-won">
              <span className="tg-won-stamp" aria-hidden="true">
                {t.wonStamp}
              </span>
              <p className="tg-won-p">{won.label}</p>
              <p className="tg-won-code" data-testid="tg-coupon-code">
                {won.code}
              </p>
              <p className="tg-won-note">{`${t.wonNote} · ${shortDate(won.expiresAt)} ${t.ends}`}</p>
              <button type="button" className="tg-cta" onClick={close} data-testid="tg-go-shop">
                {t.goShop}
              </button>
            </div>
          ) : (
            <form className="tg-form" onSubmit={go}>
              <input
                aria-label={t.codeLabel}
                placeholder={t.codeLabel}
                value={code}
                autoCapitalize="characters"
                autoComplete="off"
                spellCheck={false}
                onChange={(e) => setCode(e.target.value)}
                data-testid="tg-code"
              />
              <input
                aria-label={t.wechatLabel}
                placeholder={t.wechatLabel}
                value={wechatId}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={(e) => setWechatId(e.target.value)}
                data-testid="tg-wechat"
              />
              {error ? (
                <p className="tg-err" role="alert" data-testid="tg-error">
                  {error}
                </p>
              ) : (
                <p className="tg-hint">{t.howToGet}</p>
              )}
              <button type="submit" className="tg-cta" disabled={spinning} data-testid="tg-spin">
                {spinning ? t.spinning : t.spin}
              </button>
            </form>
          )}

          {coupons.length > 0 ? (
            <section className="tg-mine" data-testid="tg-mine">
              <h3>{t.mineTitle}</h3>
              <ul>
                {coupons.map((c) => (
                  <li key={c.code}>
                    <b>{c.label}</b>
                    <span>{c.code}</span>
                    <small>{`${shortDate(c.expiresAt)} ${t.ends}`}</small>
                  </li>
                ))}
              </ul>
              <p className="tg-hint">{t.mineNote}</p>
            </section>
          ) : null}
        </dialog>
      ) : null}
    </>
  );
}
