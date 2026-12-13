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
    code: 'SAVE10',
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

describe('constants', () => {
  test('match the documented rules', () => {
    assert.equal(MAX_LINES, 10);
    assert.equal(MAX_QTY, 20);
    assert.equal(FREE_SHIPPING_FROM, 5000);
    assert.equal(SHIPPING, 499);
  });
});

describe('validateLines', () => {
  test('returns valid lines unchanged', () => {
    const lines = [
      { sku: 'mug', qty: 1 },
      { sku: 'tee', qty: 2 },
    ];
    assert.equal(validateLines(lines), lines);
  });

  test('rejects a non-array', () => {
    rejects(() => validateLines(undefined), 400, 'invalid_items');
    rejects(() => validateLines(null), 400, 'invalid_items');
    rejects(() => validateLines({ sku: 'mug', qty: 1 }), 400, 'invalid_items');
    rejects(() => validateLines('mug'), 400, 'invalid_items');
  });

  test('rejects an empty array', () => {
    rejects(() => validateLines([]), 400, 'invalid_items');
  });

  test('accepts exactly MAX_LINES lines and rejects one more', () => {
    const lines = Array.from({ length: MAX_LINES }, () => ({ sku: 'sticker', qty: 1 }));
    assert.equal(validateLines(lines).length, MAX_LINES);
    rejects(() => validateLines([...lines, { sku: 'sticker', qty: 1 }]), 400, 'invalid_items');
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

  test('accepts qty 1 and MAX_QTY', () => {
    assert.doesNotThrow(() => validateLines([{ sku: 'mug', qty: 1 }]));
    assert.doesNotThrow(() => validateLines([{ sku: 'mug', qty: MAX_QTY }]));
  });

  test('rejects qty outside 1..MAX_QTY or not an integer', () => {
    for (const qty of [0, -1, MAX_QTY + 1, 1.5, '2', null, undefined, Number.NaN]) {
      rejects(() => validateLines([{ sku: 'mug', qty }]), 400, 'invalid_qty');
    }
  });
});

describe('applyCoupon', () => {
  test('returns the rounded percentage of the subtotal', () => {
    assert.equal(applyCoupon(coupon({ percentOff: 10 }), 2500, NOW), 250);
    assert.equal(applyCoupon(coupon({ percentOff: 15 }), 1250, NOW), 188); // 187.5 rounds up
    assert.equal(applyCoupon(coupon({ percentOff: 15 }), 1230, NOW), 185); // 184.5 rounds up
    assert.equal(applyCoupon(coupon({ percentOff: 33 }), 1001, NOW), 330); // 330.33 rounds down
    assert.equal(applyCoupon(coupon({ percentOff: 100 }), 4300, NOW), 4300);
  });

  test('rejects a missing coupon', () => {
    rejects(() => applyCoupon(undefined, 1000, NOW), 400, 'invalid_coupon');
  });

  test('is valid until just before expiresAt and expired from that instant', () => {
    const expiresAt = '2026-06-01T12:00:00.000Z';
    const before = new Date(Date.parse(expiresAt) - 1);
    assert.equal(applyCoupon(coupon({ expiresAt }), 1000, before), 100);
    rejects(
      () => applyCoupon(coupon({ expiresAt }), 1000, new Date(expiresAt)),
      400,
      'coupon_expired',
    );
    rejects(
      () => applyCoupon(coupon({ expiresAt }), 1000, new Date(Date.parse(expiresAt) + 1)),
      400,
      'coupon_expired',
    );
  });

  test('requires the subtotal to reach minSubtotal', () => {
    assert.equal(applyCoupon(coupon({ minSubtotal: 3000 }), 3000, NOW), 300);
    rejects(
      () => applyCoupon(coupon({ minSubtotal: 3000 }), 2999, NOW),
      400,
      'coupon_minimum_not_met',
    );
  });

  test('allows the last use and rejects once used up', () => {
    assert.equal(applyCoupon(coupon({ maxUses: 3, uses: 2 }), 1000, NOW), 100);
    rejects(() => applyCoupon(coupon({ maxUses: 3, uses: 3 }), 1000, NOW), 400, 'coupon_used_up');
    rejects(() => applyCoupon(coupon({ maxUses: 3, uses: 4 }), 1000, NOW), 400, 'coupon_used_up');
  });

  test('checks expiry before minimum before uses', () => {
    const allBad = coupon({ expiresAt: '2020-01-01T00:00:00Z', minSubtotal: 99999, uses: 5 });
    rejects(() => applyCoupon(allBad, 100, NOW), 400, 'coupon_expired');
    const minAndUses = coupon({ minSubtotal: 99999, uses: 5 });
    rejects(() => applyCoupon(minAndUses, 100, NOW), 400, 'coupon_minimum_not_met');
  });

  test('does not change the coupon', () => {
    const c = coupon();
    const before = { ...c };
    applyCoupon(c, 1000, NOW);
    assert.deepEqual(c, before);
  });
});

describe('quote', () => {
  test('small order without a coupon pays shipping and tax', () => {
    // 2 mugs = 2400; tax 8.25% = 198; shipping 499
    assert.deepEqual(quote([{ sku: 'mug', qty: 2 }], undefined, NOW, false), {
      subtotal: 2400,
      discount: 0,
      shipping: 499,
      tax: 198,
      total: 3097,
    });
  });

  test('sums every line by its catalog price', () => {
    const q = quote(
      [
        { sku: 'mug', qty: 1 },
        { sku: 'tee', qty: 1 },
        { sku: 'cap', qty: 1 },
        { sku: 'sticker', qty: 3 },
      ],
      undefined,
      NOW,
      false,
    );
    assert.equal(q.subtotal, 1200 + 2500 + 1800 + 900);
  });

  test('shipping is free from exactly FREE_SHIPPING_FROM', () => {
    // 2 tees = 5000
    const atThreshold = quote([{ sku: 'tee', qty: 2 }], undefined, NOW, false);
    assert.equal(atThreshold.shipping, 0);
    assert.deepEqual(atThreshold, {
      subtotal: 5000,
      discount: 0,
      shipping: 0,
      tax: 413,
      total: 5413,
    });

    // 1 tee + 1 cap + 2 stickers = 4900
    const below = quote(
      [
        { sku: 'tee', qty: 1 },
        { sku: 'cap', qty: 1 },
        { sku: 'sticker', qty: 2 },
      ],
      undefined,
      NOW,
      false,
    );
    assert.equal(below.subtotal, 4900);
    assert.equal(below.shipping, SHIPPING);
  });

  test('tax rounds to the nearest cent', () => {
    // 300 * 8.25% = 24.75 -> 25
    assert.equal(quote([{ sku: 'sticker', qty: 1 }], undefined, NOW, false).tax, 25);
    // 1200 * 8.25% = 99
    assert.equal(quote([{ sku: 'mug', qty: 1 }], undefined, NOW, false).tax, 99);
    // 1800 * 8.25% = 148.5 -> 149
    assert.equal(quote([{ sku: 'cap', qty: 1 }], undefined, NOW, false).tax, 149);
  });

  test('the discount comes off before shipping and tax are worked out', () => {
    // 2 tees = 5000, 10% off = 500, discounted 4500: shipping is due again, tax on 4500
    assert.deepEqual(quote([{ sku: 'tee', qty: 2 }], coupon(), NOW, true), {
      subtotal: 5000,
      discount: 500,
      shipping: 499,
      tax: 371,
      total: 4500 + 499 + 371,
    });
  });

  test('ignores the coupon when no code was given', () => {
    const q = quote([{ sku: 'tee', qty: 2 }], coupon(), NOW, false);
    assert.equal(q.discount, 0);
  });

  test('an unknown code fails the quote', () => {
    rejects(() => quote([{ sku: 'mug', qty: 1 }], undefined, NOW, true), 400, 'invalid_coupon');
  });

  test('coupon errors propagate', () => {
    rejects(
      () => quote([{ sku: 'mug', qty: 1 }], coupon({ minSubtotal: 5000 }), NOW, true),
      400,
      'coupon_minimum_not_met',
    );
  });

  test('total is the sum of its parts', () => {
    const q = quote([{ sku: 'cap', qty: 3 }], coupon({ percentOff: 25 }), NOW, true);
    assert.equal(q.total, q.subtotal - q.discount + q.shipping + q.tax);
  });
});

describe('OrderError', () => {
  test('carries a status and a code', () => {
    const err = new OrderError(409, 'conflict');
    assert.ok(err instanceof Error);
    assert.equal(err.status, 409);
    assert.equal(err.message, 'conflict');
  });
});
