// Pricing rules for the orders API: line items, coupons, shipping and tax.
// Every amount is an integer number of cents.

export const CATALOG: Record<string, number> = {
  mug: 1200,
  tee: 2500,
  cap: 1800,
  sticker: 300,
};

export const MAX_LINES = 10;
export const MAX_QTY = 20;
export const FREE_SHIPPING_FROM = 5000;
export const SHIPPING = 499;
export const TAX_BASIS_POINTS = 825; // 8.25%

export type Line = { sku: string; qty: number };

export type Coupon = {
  code: string;
  percentOff: number;
  minSubtotal: number;
  expiresAt: string;
  maxUses: number;
  uses: number;
};

export type Quote = {
  subtotal: number;
  discount: number;
  shipping: number;
  tax: number;
  total: number;
};

export class OrderError extends Error {
  status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

export function validateLines(lines: unknown): Line[] {
  if (!Array.isArray(lines) || lines.length === 0 || lines.length > MAX_LINES) {
    throw new OrderError(400, 'invalid_items');
  }
  for (const line of lines) {
    if (!(line?.sku in CATALOG)) throw new OrderError(400, 'unknown_sku');
    if (!Number.isInteger(line.qty) || line.qty < 1 || line.qty > MAX_QTY) {
      throw new OrderError(400, 'invalid_qty');
    }
  }
  return lines as Line[];
}

// #region applyCoupon
export function applyCoupon(coupon: Coupon | undefined, subtotal: number, now: Date): number {
  if (!coupon) throw new OrderError(400, 'invalid_coupon');
  if (now.getTime() >= Date.parse(coupon.expiresAt)) throw new OrderError(400, 'coupon_expired');
  if (subtotal < coupon.minSubtotal) throw new OrderError(400, 'coupon_minimum_not_met');
  if (coupon.uses >= coupon.maxUses) throw new OrderError(400, 'coupon_used_up');
  return Math.round((subtotal * coupon.percentOff) / 100);
}
// #endregion

// #region quote
export function quote(
  lines: Line[],
  coupon: Coupon | undefined,
  now: Date,
  hasCode: boolean,
): Quote {
  const subtotal = lines.reduce((sum, line) => sum + CATALOG[line.sku] * line.qty, 0);
  const discount = hasCode ? applyCoupon(coupon, subtotal, now) : 0;
  const discounted = subtotal - discount;
  const shipping = discounted >= FREE_SHIPPING_FROM ? 0 : SHIPPING;
  const tax = Math.round((discounted * TAX_BASIS_POINTS) / 10000);
  return { subtotal, discount, shipping, tax, total: discounted + shipping + tax };
}
// #endregion
