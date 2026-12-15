/**
 * Exact decimal money (conformance spec §5.1): amounts are rounded to 2 places with banker's rounding
 * (half to even) on their decimal digits, and line totals and sums are computed in integer cents.
 * A JavaScript number only carries the value; it is never used for money arithmetic.
 */

const MONEY_TEXT = /^(-?)(\d+)(?:\.(\d+))?(?:e([+-]?\d+))?$/i;

/** Converts an amount to integer cents, rounding its decimal digits half to even. */
export function toCents(amount: number | string): bigint {
  // String(number) yields the shortest text that round-trips, so 12.345 is read as "12.345", not 12.3449999...
  const match = MONEY_TEXT.exec(String(amount).trim());
  if (!match) {
    throw new RangeError(`Not a finite decimal amount: ${String(amount)}`);
  }
  const [, sign = "", whole = "0", fraction = "", exponent = "0"] = match;
  const digits = BigInt(whole + fraction);
  const shift = Number(exponent) - fraction.length + 2;
  let cents: bigint;
  if (shift >= 0) {
    cents = digits * 10n ** BigInt(shift);
  } else {
    const divisor = 10n ** BigInt(-shift);
    const quotient = digits / divisor;
    const twiceRemainder = (digits % divisor) * 2n;
    const roundUp = twiceRemainder > divisor || (twiceRemainder === divisor && quotient % 2n === 1n);
    cents = roundUp ? quotient + 1n : quotient;
  }
  return sign === "-" ? -cents : cents;
}

/** Converts integer cents back to the nearest number, e.g. 804n -> 8.04. */
export function fromCents(cents: bigint): number {
  const negative = cents < 0n;
  const magnitude = negative ? -cents : cents;
  const text = `${negative ? "-" : ""}${magnitude / 100n}.${(magnitude % 100n).toString().padStart(2, "0")}`;
  return Number(text);
}

/** Rounds an amount to 2 places, half to even: 12.345 -> 12.34, 12.355 -> 12.36. */
export function roundMoney(amount: number | string): number {
  return fromCents(toCents(amount));
}

/** unitPrice x quantity, exactly. */
export function multiplyMoney(unitPrice: number, quantity: number): number {
  return fromCents(toCents(unitPrice) * BigInt(quantity));
}

/** The exact sum of amounts. */
export function sumMoney(amounts: readonly number[]): number {
  return fromCents(amounts.reduce((total, amount) => total + toCents(amount), 0n));
}
