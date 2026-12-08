import { formatCents, parseDecimalToCents, standardProcessorFee } from '../../src/money';
import { assertBalanced, UnbalancedJournalError } from '../../src/ledger';
import { signBody, verifySignature } from '../../src/repayments';

describe('money', () => {
  it('parses decimal strings to integer cents without float math', () => {
    expect(parseDecimalToCents('12.34')).toBe(1234);
    expect(parseDecimalToCents('12')).toBe(1200);
    expect(parseDecimalToCents('12.3')).toBe(1230);
    expect(parseDecimalToCents('0.10')).toBe(10);
    expect(parseDecimalToCents('-0.50')).toBe(-50);
    // Float math would get this wrong: 19.99 * 100 === 1998.9999999999998
    expect(parseDecimalToCents('19.99')).toBe(1999);
  });

  it('rejects ambiguous or malformed amounts instead of guessing', () => {
    for (const bad of ['12.345', 'abc', '1,000.00', '', '12.']) {
      expect(() => parseDecimalToCents(bad)).toThrow();
    }
  });

  it('computes the 2.9% + 30c fee with half-up rounding in integer math', () => {
    expect(standardProcessorFee(10000)).toBe(320); // 290 + 30
    expect(standardProcessorFee(50000)).toBe(1480);
    expect(standardProcessorFee(12345)).toBe(388); // 2.9% of 12345 = 358.005 -> 358, + 30
  });

  it('formats cents for display', () => {
    expect(formatCents(123456)).toBe('CAD 1234.56');
    expect(formatCents(-5)).toBe('-CAD 0.05');
  });
});

describe('double-entry guard', () => {
  it('accepts a balanced journal', () => {
    expect(() => assertBalanced([{ account: 'a', debit: 100 }, { account: 'b', credit: 100 }])).not.toThrow();
  });

  it('refuses unbalanced, one-sided, negative or fractional entries', () => {
    expect(() => assertBalanced([{ account: 'a', debit: 100 }, { account: 'b', credit: 99 }])).toThrow(UnbalancedJournalError);
    expect(() => assertBalanced([{ account: 'a', debit: 100 }])).toThrow(UnbalancedJournalError);
    expect(() => assertBalanced([{ account: 'a', debit: 100, credit: 100 }, { account: 'b' }])).toThrow(UnbalancedJournalError);
    expect(() => assertBalanced([{ account: 'a', debit: -5 }, { account: 'b', credit: -5 }])).toThrow(UnbalancedJournalError);
    expect(() => assertBalanced([{ account: 'a', debit: 1.5 }, { account: 'b', credit: 1.5 }])).toThrow(UnbalancedJournalError);
  });
});

describe('webhook signatures', () => {
  const secret = 'test-secret';
  const body = Buffer.from('{"event_id":"evt_1"}');

  it('accepts the correct HMAC-SHA256 signature', () => {
    expect(verifySignature(body, signBody(body, secret), secret)).toBe(true);
  });

  it('rejects a wrong secret, a tampered body, and malformed headers', () => {
    expect(verifySignature(body, signBody(body, 'other'), secret)).toBe(false);
    expect(verifySignature(Buffer.from('{"event_id":"evt_2"}'), signBody(body, secret), secret)).toBe(false);
    expect(verifySignature(body, undefined, secret)).toBe(false);
    expect(verifySignature(body, 'not-hex', secret)).toBe(false);
    expect(verifySignature(body, signBody(body, secret).slice(0, 10), secret)).toBe(false);
  });
});
