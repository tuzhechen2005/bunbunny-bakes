"use client";

import { forwardRef, useImperativeHandle, useRef } from "react";
import type { DrawPrizeView } from "./drawApi";

const ICON: Record<string, string> = {
  COUPON: "/brand/thanksgiving/icon-coupon.webp",
};
/** Gift icons by a word in the label; anything else gets the coupon ticket. */
function iconFor(p: DrawPrizeView): string {
  if (p.kind === "GIFT") {
    if (p.label.includes("巴斯克")) return "/brand/thanksgiving/icon-basque.webp";
    if (p.label.includes("布蕾")) return "/brand/thanksgiving/icon-brulee.webp";
    return "/brand/thanksgiving/icon-redbean.webp";
  }
  return ICON.COUPON;
}

/** What fits on a slice: no 送 / 大奖 / ×1, at most 8 characters. The full name shows on the win card. */
function wheelLabel(label: string): string {
  const short = label.replace(/^大奖\s*/, "").replace(/^送/, "").replace(/\s*[×x]\s*1$/, "").trim();
  return [...short].length > 8 ? [...short].slice(0, 8).join("") : short;
}
const isGrand = (p: DrawPrizeView) => p.label.includes("大奖");

export interface WheelHandle {
  /** Turns to `slot` (at the pointer, top) and resolves when it has stopped. */
  spinTo(slot: number, reduced: boolean): Promise<void>;
}

const SIZE = 320;
const R = SIZE / 2;
const SPIN_MS = 4600;

/**
 * The prize wheel: one slice per prize, alternating cream and orange, an icon and the short label on each.
 * The server picks the slot; the wheel only turns there (a few full turns, easing out).
 */
export const Wheel = forwardRef<WheelHandle, { prizes: DrawPrizeView[] }>(function Wheel({ prizes }, ref) {
  const disc = useRef<SVGGElement>(null);
  const turned = useRef(0);
  const n = Math.max(1, prizes.length);
  const step = 360 / n;

  useImperativeHandle(ref, () => ({
    spinTo(slot, reduced) {
      const g = disc.current;
      if (!g) return Promise.resolve();
      // Slice `slot` is centred at slot*step from the top; bring it back under the pointer.
      const at = (360 - slot * step) % 360;
      const base = turned.current - (turned.current % 360);
      const target = base + (reduced ? 360 : 360 * 6) + at;
      turned.current = target;
      g.style.transition = reduced ? "transform 300ms ease-out" : `transform ${SPIN_MS}ms cubic-bezier(0.15, 0.85, 0.2, 1)`;
      g.style.transform = `rotate(${target}deg)`;
      return new Promise((done) => setTimeout(done, reduced ? 320 : SPIN_MS + 80));
    },
  }));

  const slice = (i: number) => {
    const a0 = ((i - 0.5) * step - 90) * (Math.PI / 180);
    const a1 = ((i + 0.5) * step - 90) * (Math.PI / 180);
    const r = R - 6;
    return `M${R},${R} L${R + r * Math.cos(a0)},${R + r * Math.sin(a0)} A${r},${r} 0 0 1 ${R + r * Math.cos(a1)},${R + r * Math.sin(a1)} Z`;
  };

  return (
    <div className="tg-wheel" data-testid="tg-wheel">
      <svg viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden="true">
        <circle cx={R} cy={R} r={R - 1} className="tg-rim" />
        <g ref={disc} style={{ transformOrigin: "50% 50%" }}>
          {prizes.map((p, i) => (
            <g key={p.slot}>
              <path d={slice(i)} className={isGrand(p) ? "tg-slice-grand" : i % 2 ? "tg-slice-b" : "tg-slice-a"} />
              <g transform={`rotate(${i * step} ${R} ${R})`}>
                <image href={iconFor(p)} x={R - 15} y={16} width={30} height={30} />
                <text x={R} y={62} textAnchor="middle" className="tg-slice-t">
                  {wheelLabel(p.label)}
                </text>
              </g>
            </g>
          ))}
        </g>
      </svg>
      <img src="/brand/thanksgiving/wheel-hub.webp" alt="" className="tg-hub" />
      <span className="tg-pointer" aria-hidden="true" />
    </div>
  );
});
