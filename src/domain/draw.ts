// Pure draw selection and post-bundle pricing. Randomness and time belong to callers.
export interface WeightedPrize {
    active: boolean;
    weight: number;
    cap: number | null;
    awarded: number;
}
export function eligiblePrizes<T extends WeightedPrize>(prizes: T[]): T[] {
    return prizes.filter(p => p.active && p.weight > 0 && (p.cap === null || p.awarded < p.cap));
}
export function pickPrize<T extends WeightedPrize>(prizes: T[], ticket: number): T {
    if (!Number.isInteger(ticket) || ticket < 0)
        throw new RangeError('Invalid ticket');
    for (const p of prizes) {
        if (ticket < p.weight)
            return p;
        ticket -= p.weight;
    }
    throw new RangeError('No prize for ticket');
}
export function couponMath(subtotalCents: number, deliveryFeeCents: number, thresholdCents: number, amountCents: number) {
    for (const n of [subtotalCents, deliveryFeeCents, thresholdCents, amountCents])
        if (!Number.isSafeInteger(n) || n < 0)
            throw new RangeError('Invalid cents');
    const missingCents = Math.max(0, thresholdCents - subtotalCents);
    const discountCents = missingCents ? 0 : Math.min(subtotalCents, amountCents);
    return { discountCents, missingCents, totalCents: subtotalCents - discountCents + deliveryFeeCents };
}
