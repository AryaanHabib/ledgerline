/**
 * Money helpers. Amounts are integer cents everywhere in the system.
 * Floats are only allowed at the edge (parsing "12.34" from a partner file),
 * and are converted with string arithmetic, never by multiplying a float by 100.
 */

const DECIMAL = /^-?\d+(\.\d{1,2})?$/;

/** "12.34" -> 1234, "12" -> 1200, "12.3" -> 1230. Rejects "12.345" and "abc". */
export function parseDecimalToCents(input: string): number {
  const s = input.trim();
  if (!DECIMAL.test(s)) throw new Error(`Invalid money amount: "${input}"`);
  const negative = s.startsWith('-');
  const [whole, frac = ''] = s.replace('-', '').split('.');
  const cents = Number(whole) * 100 + Number(frac.padEnd(2, '0'));
  if (!Number.isSafeInteger(cents)) throw new Error(`Amount out of range: "${input}"`);
  return negative ? -cents : cents;
}

export function formatCents(cents: number, currency = 'CAD'): string {
  const sign = cents < 0 ? '-' : '';
  const abs = Math.abs(cents);
  return `${sign}${currency} ${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, '0')}`;
}

/**
 * The partner's standard card fee: 2.9% + 30 cents, rounded half-up to the cent.
 * Computed in integer math: (amount * 29 + 500) / 1000 rounds 2.9% to the nearest cent.
 */
export function standardProcessorFee(amountCents: number): number {
  return Math.floor((amountCents * 29 + 500) / 1000) + 30;
}
