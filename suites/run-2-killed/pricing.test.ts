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
    expiresAt: '2026-12-31T00:00:00Z',
    maxUses: 5,
    uses: 0,
    ...overrides,
  };
}

function throwsCode(fn: () => unknown, status: number, code: string) {
  assert.throws(fn, (err: unknown) => {
    assert.ok(err instanceof OrderError);
    assert.equal(err.status, status);
    assert.equal(err.message, code);
    return true;
  });
}

describe('validateLines', () => {
  test('returns valid lines unchanged', () => {
    const lines = [
      { sku: 'mug', qty: 1 },
      { sku: 'tee', qty: MAX_QTY },
    ];
    assert.equal(validateLines(lines), lines);
  });

  test('rejects a non-array, an empty list and too many lines', () => {
    throwsCode(() => validateLines(undefined), 400, 'invalid_items');
    throwsCode(() => validateLines({ sku: 'mug', qty: 1 }), 400, 'invalid_items');
    throwsCode(() => validateLines([]), 400, 'invalid_items');
    const tooMany = Array.from({ length: MAX_LINES + 1 }, () => ({ sku: 'mug', qty: 1 }));
    throwsCode(() => validateLines(tooMany), 400, 'invalid_items');
  });

  test('accepts exactly MAX_LINES lines', () => {
    const lines = Array.from({ length: MAX_LINES }, () => ({ sku: 'mug', qty: 1 }));
    assert.equal(validateLines(lines).length, MAX_LINES);
  });

  test('rejects an unknown or missing sku', () => {
    throwsCode(() => validateLines([{ sku: 'hat', qty: 1 }]), 400, 'unknown_sku');
    throwsCode(() => validateLines([{ qty: 1 }]), 400, 'unknown_sku');
    throwsCode(() => validateLines([null]), 400, 'unknown_sku');
  });

  test('rejects a quantity out of range or not an integer', () => {
    for (const qty of [0, -1, MAX_QTY + 1, 1.5, '2', undefined]) {
      throwsCode(() => validateLines([{ sku: 'mug', qty }]), 400, 'invalid_qty');
    }
  });

  test('checks every line, not just the first', () => {
    throwsCode(
      () =>
        validateLines([
          { sku: 'mug', qty: 1 },
          { sku: 'mug', qty: 0 },
        ]),
      400,
      'invalid_qty',
    );
  });
});

describe('applyCoupon', () => {
  test('returns the rounded percentage of the subtotal', () => {
    assert.equal(applyCoupon(coupon(), 10000, NOW), 1000);
    assert.equal(applyCoupon(coupon({ percentOff: 15 }), 1250, NOW), 188); // 187.5 rounds up
    assert.equal(applyCoupon(coupon({ percentOff: 10 }), 1234, NOW), 123); // 123.4 rounds down
  });

  test('rejects a missing coupon', () => {
    throwsCode(() => applyCoupon(undefined, 10000, NOW), 400, 'invalid_coupon');
  });

  test('expires at expiresAt, not after it', () => {
    const c = coupon({ expiresAt: NOW.toISOString() });
    throwsCode(() => applyCoupon(c, 10000, NOW), 400, 'coupon_expired');
    const oneMsBefore = new Date(NOW.getTime() - 1);
    assert.equal(applyCoupon(c, 10000, oneMsBefore), 1000);
  });

  test('needs the subtotal to reach minSubtotal', () => {
    const c = coupon({ minSubtotal: 5000 });
    assert.equal(applyCoupon(c, 5000, NOW), 500);
    throwsCode(() => applyCoupon(c, 4999, NOW), 400, 'coupon_minimum_not_met');
  });

  test('is used up once uses reaches maxUses', () => {
    assert.equal(applyCoupon(coupon({ maxUses: 2, uses: 1 }), 10000, NOW), 1000);
    throwsCode(
      () => applyCoupon(coupon({ maxUses: 2, uses: 2 }), 10000, NOW),
      400,
      'coupon_used_up',
    );
  });

  test('checks expiry before the minimum and the minimum before uses', () => {
    const all = coupon({ expiresAt: '2000-01-01T00:00:00Z', minSubtotal: 99999, uses: 5 });
    throwsCode(() => applyCoupon(all, 100, NOW), 400, 'coupon_expired');
    const minAndUses = coupon({ minSubtotal: 99999, uses: 5 });
    throwsCode(() => applyCoupon(minAndUses, 100, NOW), 400, 'coupon_minimum_not_met');
  });
});

describe('quote', () => {
  test('prices a small order with shipping and tax', () => {
    // 2 mugs + 1 sticker = 2700; tax 8.25% = 222.75 -> 223
    const q = quote(
      [
        { sku: 'mug', qty: 2 },
        { sku: 'sticker', qty: 1 },
      ],
      undefined,
      NOW,
      false,
    );
    assert.deepEqual(q, { subtotal: 2700, discount: 0, shipping: SHIPPING, tax: 223, total: 3422 });
  });

  test('ships free from FREE_SHIPPING_FROM', () => {
    // 2 tees = 5000 exactly
    const atThreshold = quote([{ sku: 'tee', qty: 2 }], undefined, NOW, false);
    assert.equal(atThreshold.subtotal, FREE_SHIPPING_FROM);
    assert.equal(atThreshold.shipping, 0);
    assert.equal(atThreshold.tax, 413); // 412.5 rounds up
    assert.equal(atThreshold.total, 5413);
  });

  test('decides shipping on the discounted amount', () => {
    // 4 tees = 10000, 50% off = 5000: free
    const half = coupon({ percentOff: 50 });
    const free = quote([{ sku: 'tee', qty: 4 }], half, NOW, true);
    assert.equal(free.discount, 5000);
    assert.equal(free.shipping, 0);
    // 2 tees = 5000, 10% off = 4500: under the threshold, shipping applies
    const paid = quote([{ sku: 'tee', qty: 2 }], coupon(), NOW, true);
    assert.deepEqual(paid, {
      subtotal: 5000,
      discount: 500,
      shipping: SHIPPING,
      tax: 371, // 4500 * 8.25% = 371.25
      total: 4500 + SHIPPING + 371,
    });
  });

  test('charges shipping one cent under the threshold', () => {
    // 5300 with 301 off = 4999
    const q = quote(
      [
        { sku: 'tee', qty: 2 },
        { sku: 'sticker', qty: 1 },
      ],
      coupon({ percentOff: 5.68 }),
      NOW,
      true,
    );
    assert.equal(q.subtotal - q.discount, FREE_SHIPPING_FROM - 1);
    assert.equal(q.shipping, SHIPPING);
  });

  test('charges shipping below the threshold without a coupon', () => {
    const q = quote(
      [
        { sku: 'tee', qty: 1 },
        { sku: 'cap', qty: 1 },
        { sku: 'sticker', qty: 2 },
      ],
      undefined,
      NOW,
      false,
    );
    assert.equal(q.subtotal, 4900);
    assert.equal(q.shipping, SHIPPING);
  });

  test('a code with no matching coupon fails; no code means no discount', () => {
    throwsCode(() => quote([{ sku: 'mug', qty: 1 }], undefined, NOW, true), 400, 'invalid_coupon');
    const q = quote([{ sku: 'mug', qty: 1 }], coupon(), NOW, false);
    assert.equal(q.discount, 0);
  });

  test('taxes the discounted amount', () => {
    const q = quote([{ sku: 'mug', qty: 10 }], coupon({ percentOff: 20 }), NOW, true);
    // 12000 - 2400 = 9600; tax 792
    assert.deepEqual(q, { subtotal: 12000, discount: 2400, shipping: 0, tax: 792, total: 10392 });
  });
});
