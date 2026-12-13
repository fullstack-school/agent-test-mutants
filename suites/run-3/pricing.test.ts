import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  applyCoupon,
  type Coupon,
  FREE_SHIPPING_FROM,
  MAX_LINES,
  MAX_QTY,
  OrderError,
  quote,
  SHIPPING,
  validateLines,
} from '../../src/pricing.ts';

const NOW = new Date('2026-06-01T12:00:00Z');

function coupon(overrides: Partial<Coupon> = {}): Coupon {
  return {
    code: 'TEN',
    percentOff: 10,
    minSubtotal: 0,
    expiresAt: '2026-07-01T00:00:00Z',
    maxUses: 5,
    uses: 0,
    ...overrides,
  };
}

function rejects(fn: () => unknown, status: number, code: string) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof OrderError);
    assert.equal(err.status, status);
    assert.equal(err.message, code);
    return true;
  });
}

describe('validateLines', () => {
  test('accepts valid lines and returns them', () => {
    const lines = [
      { sku: 'mug', qty: 1 },
      { sku: 'tee', qty: MAX_QTY },
    ];
    assert.deepEqual(validateLines(lines), lines);
  });

  test('rejects a non-array, an empty array and too many lines', () => {
    rejects(() => validateLines(undefined), 400, 'invalid_items');
    rejects(() => validateLines('mug'), 400, 'invalid_items');
    rejects(() => validateLines({ sku: 'mug', qty: 1 }), 400, 'invalid_items');
    rejects(() => validateLines([]), 400, 'invalid_items');
    const tooMany = Array.from({ length: MAX_LINES + 1 }, () => ({ sku: 'mug', qty: 1 }));
    rejects(() => validateLines(tooMany), 400, 'invalid_items');
  });

  test('accepts exactly MAX_LINES lines', () => {
    const lines = Array.from({ length: MAX_LINES }, () => ({ sku: 'mug', qty: 1 }));
    assert.equal(validateLines(lines).length, MAX_LINES);
  });

  test('rejects an unknown or missing sku', () => {
    rejects(() => validateLines([{ sku: 'hat', qty: 1 }]), 400, 'unknown_sku');
    rejects(() => validateLines([{ qty: 1 }]), 400, 'unknown_sku');
    rejects(() => validateLines([null]), 400, 'unknown_sku');
    rejects(
      () =>
        validateLines([
          { sku: 'mug', qty: 1 },
          { sku: 'nope', qty: 1 },
        ]),
      400,
      'unknown_sku',
    );
  });

  test('rejects quantities outside 1..MAX_QTY or not integers', () => {
    for (const qty of [0, -1, MAX_QTY + 1, 1.5, '2', null, undefined, Number.NaN]) {
      rejects(() => validateLines([{ sku: 'mug', qty }]), 400, 'invalid_qty');
    }
  });

  test('accepts the quantity bounds 1 and MAX_QTY', () => {
    assert.doesNotThrow(() => validateLines([{ sku: 'mug', qty: 1 }]));
    assert.doesNotThrow(() => validateLines([{ sku: 'mug', qty: MAX_QTY }]));
  });
});

describe('applyCoupon', () => {
  test('returns the percentage of the subtotal', () => {
    assert.equal(applyCoupon(coupon({ percentOff: 10 }), 2500, NOW), 250);
    assert.equal(applyCoupon(coupon({ percentOff: 100 }), 2500, NOW), 2500);
  });

  test('rounds the discount to the nearest cent', () => {
    assert.equal(applyCoupon(coupon({ percentOff: 12.5 }), 300, NOW), 38); // 37.5
    assert.equal(applyCoupon(coupon({ percentOff: 12.4 }), 300, NOW), 37); // 37.2
  });

  test('rejects a missing coupon', () => {
    rejects(() => applyCoupon(undefined, 1000, NOW), 400, 'invalid_coupon');
  });

  test('is expired at and after expiresAt, valid just before', () => {
    const c = coupon({ expiresAt: NOW.toISOString() });
    rejects(() => applyCoupon(c, 1000, NOW), 400, 'coupon_expired');
    rejects(() => applyCoupon(c, 1000, new Date(NOW.getTime() + 1)), 400, 'coupon_expired');
    assert.equal(applyCoupon(c, 1000, new Date(NOW.getTime() - 1)), 100);
  });

  test('requires the minimum subtotal, inclusive', () => {
    const c = coupon({ minSubtotal: 3000 });
    assert.equal(applyCoupon(c, 3000, NOW), 300);
    rejects(() => applyCoupon(c, 2999, NOW), 400, 'coupon_minimum_not_met');
  });

  test('is used up once uses reaches maxUses', () => {
    assert.equal(applyCoupon(coupon({ maxUses: 2, uses: 1 }), 1000, NOW), 100);
    rejects(() => applyCoupon(coupon({ maxUses: 2, uses: 2 }), 1000, NOW), 400, 'coupon_used_up');
    rejects(() => applyCoupon(coupon({ maxUses: 2, uses: 3 }), 1000, NOW), 400, 'coupon_used_up');
  });

  test('checks expiry before minimum before uses', () => {
    const all = coupon({ expiresAt: NOW.toISOString(), minSubtotal: 5000, maxUses: 0 });
    rejects(() => applyCoupon(all, 1000, NOW), 400, 'coupon_expired');
    rejects(
      () => applyCoupon({ ...all, expiresAt: '2030-01-01T00:00:00Z' }, 1000, NOW),
      400,
      'coupon_minimum_not_met',
    );
  });
});

describe('quote', () => {
  test('prices lines, adds shipping under the free threshold and rounds tax', () => {
    // 300 cents, tax 300 * 8.25% = 24.75 -> 25
    assert.deepEqual(quote([{ sku: 'sticker', qty: 1 }], undefined, NOW, false), {
      subtotal: 300,
      discount: 0,
      shipping: SHIPPING,
      tax: 25,
      total: 300 + SHIPPING + 25,
    });
  });

  test('sums several lines by quantity', () => {
    const q = quote(
      [
        { sku: 'mug', qty: 2 },
        { sku: 'cap', qty: 1 },
      ],
      undefined,
      NOW,
      false,
    );
    assert.equal(q.subtotal, 2 * 1200 + 1800);
  });

  test('ships free at exactly the threshold', () => {
    const q = quote([{ sku: 'tee', qty: 2 }], undefined, NOW, false);
    assert.equal(q.subtotal, FREE_SHIPPING_FROM);
    assert.equal(q.shipping, 0);
    assert.equal(q.tax, 413); // 5000 * 8.25% = 412.5 -> 413
    assert.equal(q.total, 5413);
  });

  test('charges shipping just under the threshold', () => {
    // 2 mugs + 1 tee = 4900
    assert.equal(
      quote(
        [
          { sku: 'mug', qty: 2 },
          { sku: 'tee', qty: 1 },
        ],
        undefined,
        NOW,
        false,
      ).shipping,
      SHIPPING,
    );
  });

  test('applies the discount before shipping and tax', () => {
    // 2 tees = 5000, 10% off = 4500: below free shipping, taxed on 4500
    const q = quote([{ sku: 'tee', qty: 2 }], coupon(), NOW, true);
    assert.deepEqual(q, {
      subtotal: 5000,
      discount: 500,
      shipping: SHIPPING,
      tax: 371, // 4500 * 8.25% = 371.25
      total: 4500 + SHIPPING + 371,
    });
  });

  test('ignores the coupon when no code was given', () => {
    const q = quote([{ sku: 'tee', qty: 2 }], coupon(), NOW, false);
    assert.equal(q.discount, 0);
  });

  test('rejects a code that matched no coupon', () => {
    rejects(() => quote([{ sku: 'mug', qty: 1 }], undefined, NOW, true), 400, 'invalid_coupon');
  });
});
