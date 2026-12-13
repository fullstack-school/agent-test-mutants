import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import { type AppOptions, CANCEL_WINDOW_MS, createApp } from '../../src/app.ts';
import type { Coupon } from '../../src/pricing.ts';

const ALICE = 'alice-token';
const BOB = 'bob-token';
const START = Date.parse('2026-06-01T12:00:00Z');

type Api = {
  clock: { ms: number };
  request: (
    method: string,
    path: string,
    opts?: { token?: string | null; body?: unknown; raw?: string; auth?: string },
  ) => Promise<{ status: number; body: Record<string, unknown>; contentType: string | null }>;
  order: (
    body: unknown,
    token?: string,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
};

const servers: ReturnType<typeof createApp>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

function coupon(overrides: Partial<Coupon> = {}): Coupon {
  return {
    code: 'SAVE10',
    percentOff: 10,
    minSubtotal: 0,
    expiresAt: '2026-07-01T00:00:00Z',
    maxUses: 1,
    uses: 0,
    ...overrides,
  };
}

async function start(options: Partial<AppOptions> = {}): Promise<Api> {
  const clock = { ms: START };
  const server = createApp({
    tokens: { [ALICE]: 'alice', [BOB]: 'bob' },
    now: () => new Date(clock.ms),
    ...options,
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address() as AddressInfo;

  const request: Api['request'] = async (method, path, opts = {}) => {
    const headers: Record<string, string> = {};
    const token = opts.token === undefined ? ALICE : opts.token;
    if (opts.auth !== undefined) headers.authorization = opts.auth;
    else if (token !== null) headers.authorization = `Bearer ${token}`;
    let payload: string | undefined = opts.raw;
    if (opts.body !== undefined) {
      payload = JSON.stringify(opts.body);
      headers['content-type'] = 'application/json';
    }
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body: payload });
    return {
      status: res.status,
      body: await res.json(),
      contentType: res.headers.get('content-type'),
    };
  };
  const order: Api['order'] = (body, token = ALICE) => request('POST', '/orders', { token, body });
  return { clock, request, order };
}

const ONE_MUG = { items: [{ sku: 'mug', qty: 1 }] };

describe('authentication', () => {
  test('rejects a request with no authorization header', async () => {
    const api = await start();
    const res = await api.request('POST', '/orders', { token: null, body: ONE_MUG });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: 'unauthorized' });
  });

  test('rejects an unknown token', async () => {
    const api = await start();
    const res = await api.request('GET', '/orders/1', { token: 'nope' });
    assert.equal(res.status, 401);
    assert.deepEqual(res.body, { error: 'unauthorized' });
  });

  test('rejects a valid token without the Bearer scheme', async () => {
    const api = await start();
    for (const auth of [ALICE, `Basic ${ALICE}`, `bearer ${ALICE}`, `Bearer`, `Bearer `]) {
      const res = await api.request('POST', '/orders', { auth, body: ONE_MUG });
      assert.equal(res.status, 401, auth);
    }
  });

  test('checks auth before routing', async () => {
    const api = await start();
    const res = await api.request('GET', '/nowhere', { token: null });
    assert.equal(res.status, 401);
  });
});

describe('routing', () => {
  test('unknown routes answer 404 as JSON, even next to a real order', async () => {
    const api = await start();
    // Order 1 exists, so a request routed to the wrong handler would find it instead of 404ing.
    const created = await api.order(ONE_MUG);
    assert.equal(created.body.id, '1');
    for (const [method, path] of [
      ['GET', '/'],
      ['GET', '/orders'],
      ['DELETE', '/orders/1'],
      ['PUT', '/orders/1'],
      ['PATCH', '/orders/1/cancel'],
      ['POST', '/orders/1'],
      ['GET', '/orders/1/cancel'],
      ['POST', '/orders/1/other'],
      ['GET', '/orders/1/2'],
      ['GET', '/orders/1/cancel/extra'],
      ['POST', '/orders/1/cancel/extra'],
      ['GET', '/api/orders/1'],
      ['POST', '/api/orders/1/cancel'],
    ]) {
      const res = await api.request(method, path);
      assert.equal(res.status, 404, `${method} ${path}`);
      assert.deepEqual(res.body, { error: 'not_found' }, `${method} ${path}`);
      assert.equal(res.contentType, 'application/json');
    }
    const read = await api.request('GET', '/orders/1');
    assert.equal(read.status, 200);
    assert.equal(read.body.status, 'placed');
  });

  test('reads and cancels orders with multi-digit ids', async () => {
    const api = await start();
    for (let i = 0; i < 12; i++) await api.order(ONE_MUG);
    const read = await api.request('GET', '/orders/12');
    assert.equal(read.status, 200);
    assert.equal(read.body.id, '12');
    const cancelled = await api.request('POST', '/orders/12/cancel');
    assert.equal(cancelled.status, 200);
    assert.equal(cancelled.body.status, 'cancelled');
    assert.equal((await api.request('GET', '/orders/1')).body.status, 'placed');
  });

  test('ignores the query string', async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    const res = await api.request('GET', `/orders/${created.body.id}?x=1`);
    assert.equal(res.status, 200);
    assert.equal(res.body.id, created.body.id);
  });
});

describe('POST /orders', () => {
  test('creates an order with the priced quote', async () => {
    const api = await start();
    const res = await api.order({ items: [{ sku: 'mug', qty: 2 }] });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, {
      id: '1',
      userId: 'alice',
      status: 'placed',
      createdAt: START,
      couponCode: null,
      subtotal: 2400,
      discount: 0,
      shipping: 499,
      tax: 198,
      total: 3097,
    });
  });

  test('gives each order the next id', async () => {
    const api = await start();
    const a = await api.order(ONE_MUG);
    const b = await api.order(ONE_MUG, BOB);
    const c = await api.order(ONE_MUG);
    assert.deepEqual([a.body.id, b.body.id, c.body.id], ['1', '2', '3']);
    assert.equal(b.body.userId, 'bob');
  });

  test('separate apps keep separate state', async () => {
    const one = await start();
    const two = await start();
    await one.order(ONE_MUG);
    const res = await two.order(ONE_MUG);
    assert.equal(res.body.id, '1');
    assert.equal((await two.request('GET', '/orders/2')).status, 404);
  });

  test('rejects a body that is not JSON', async () => {
    const api = await start();
    for (const raw of ['not json', '', '{"items":']) {
      const res = await api.request('POST', '/orders', { raw });
      assert.equal(res.status, 400, JSON.stringify(raw));
      assert.deepEqual(res.body, { error: 'invalid_json' });
    }
  });

  test('rejects invalid items with the pricing error', async () => {
    const api = await start();
    const cases: [unknown, string][] = [
      [{}, 'invalid_items'],
      [null, 'invalid_items'],
      [{ items: [] }, 'invalid_items'],
      [{ items: Array(11).fill({ sku: 'mug', qty: 1 }) }, 'invalid_items'],
      [{ items: [{ sku: 'hat', qty: 1 }] }, 'unknown_sku'],
      [{ items: [{ sku: 'mug', qty: 0 }] }, 'invalid_qty'],
      [{ items: [{ sku: 'mug', qty: 21 }] }, 'invalid_qty'],
    ];
    for (const [body, error] of cases) {
      const res = await api.order(body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.deepEqual(res.body, { error });
    }
  });

  test('a rejected order does not use up an id', async () => {
    const api = await start();
    await api.order({ items: [] });
    const res = await api.order(ONE_MUG);
    assert.equal(res.body.id, '1');
  });

  test('applies a coupon and records its code', async () => {
    const api = await start({ coupons: [coupon({ maxUses: 5 })] });
    const res = await api.order({ items: [{ sku: 'tee', qty: 2 }], coupon: 'SAVE10' });
    assert.equal(res.status, 201);
    assert.equal(res.body.couponCode, 'SAVE10');
    assert.equal(res.body.subtotal, 5000);
    assert.equal(res.body.discount, 500);
    assert.equal(res.body.shipping, 499);
    assert.equal(res.body.tax, 371);
    assert.equal(res.body.total, 5370);
  });

  test('ignores a coupon that is not a string', async () => {
    const api = await start({ coupons: [coupon()] });
    const res = await api.order({ ...ONE_MUG, coupon: 123 });
    assert.equal(res.status, 201);
    assert.equal(res.body.couponCode, null);
    assert.equal(res.body.discount, 0);
  });

  test('rejects an unknown or empty coupon code', async () => {
    const api = await start({ coupons: [coupon()] });
    for (const code of ['NOPE', 'save10', '']) {
      const res = await api.order({ ...ONE_MUG, coupon: code });
      assert.equal(res.status, 400, JSON.stringify(code));
      assert.deepEqual(res.body, { error: 'invalid_coupon' });
    }
  });

  test('rejects an expired coupon using the injected clock', async () => {
    const api = await start({ coupons: [coupon({ expiresAt: '2026-06-01T13:00:00Z' })] });
    api.clock.ms = Date.parse('2026-06-01T13:00:00Z');
    const res = await api.order({ ...ONE_MUG, coupon: 'SAVE10' });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'coupon_expired' });
  });

  test('rejects a coupon below its minimum', async () => {
    const api = await start({ coupons: [coupon({ minSubtotal: 2000 })] });
    const res = await api.order({ ...ONE_MUG, coupon: 'SAVE10' });
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'coupon_minimum_not_met' });
  });

  test('counts coupon uses across users and stops at maxUses', async () => {
    const api = await start({ coupons: [coupon({ maxUses: 2 })] });
    const withCode = { ...ONE_MUG, coupon: 'SAVE10' };
    assert.equal((await api.order(withCode)).status, 201);
    assert.equal((await api.order(withCode, BOB)).status, 201);
    const third = await api.order(withCode);
    assert.equal(third.status, 400);
    assert.deepEqual(third.body, { error: 'coupon_used_up' });
  });

  test('a rejected coupon order does not count a use', async () => {
    const api = await start({ coupons: [coupon({ maxUses: 1, minSubtotal: 2000 })] });
    await api.order({ ...ONE_MUG, coupon: 'SAVE10' }); // below minimum
    const res = await api.order({ items: [{ sku: 'tee', qty: 1 }], coupon: 'SAVE10' });
    assert.equal(res.status, 201);
  });

  test('does not change the coupon objects it was given', async () => {
    const given = coupon({ maxUses: 1 });
    const api = await start({ coupons: [given] });
    await api.order({ ...ONE_MUG, coupon: 'SAVE10' });
    assert.equal(given.uses, 0);
  });
});

describe('GET /orders/:id', () => {
  test('returns your own order', async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    const res = await api.request('GET', `/orders/${created.body.id}`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, created.body);
  });

  test("someone else's order answers 404, the same as a missing one", async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    const theirs = await api.request('GET', `/orders/${created.body.id}`, { token: BOB });
    const missing = await api.request('GET', '/orders/999', { token: BOB });
    assert.equal(theirs.status, 404);
    assert.deepEqual(theirs.body, { error: 'not_found' });
    assert.deepEqual(theirs, missing);
  });
});

describe('POST /orders/:id/cancel', () => {
  test('cancels your own order', async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    const res = await api.request('POST', `/orders/${created.body.id}/cancel`);
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ...created.body, status: 'cancelled' });
    const read = await api.request('GET', `/orders/${created.body.id}`);
    assert.equal(read.body.status, 'cancelled');
  });

  test("cannot cancel someone else's order", async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    const res = await api.request('POST', `/orders/${created.body.id}/cancel`, { token: BOB });
    assert.equal(res.status, 404);
    assert.deepEqual(res.body, { error: 'not_found' });
    const read = await api.request('GET', `/orders/${created.body.id}`);
    assert.equal(read.body.status, 'placed');
  });

  test('cancelling a missing order answers 404', async () => {
    const api = await start();
    const res = await api.request('POST', '/orders/42/cancel');
    assert.equal(res.status, 404);
  });

  test('cannot cancel twice', async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    await api.request('POST', `/orders/${created.body.id}/cancel`);
    const res = await api.request('POST', `/orders/${created.body.id}/cancel`);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'not_cancellable' });
  });

  test('the window is 30 minutes', () => {
    assert.equal(CANCEL_WINDOW_MS, 30 * 60 * 1000);
  });

  test('can cancel at exactly 30 minutes', async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    api.clock.ms = START + CANCEL_WINDOW_MS;
    const res = await api.request('POST', `/orders/${created.body.id}/cancel`);
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelled');
  });

  test('cannot cancel 1 ms after the window closes', async () => {
    const api = await start();
    const created = await api.order(ONE_MUG);
    api.clock.ms = START + CANCEL_WINDOW_MS + 1;
    const res = await api.request('POST', `/orders/${created.body.id}/cancel`);
    assert.equal(res.status, 409);
    assert.deepEqual(res.body, { error: 'cancel_window_closed' });
    const read = await api.request('GET', `/orders/${created.body.id}`);
    assert.equal(read.body.status, 'placed');
  });

  test('cancelling gives the coupon use back', async () => {
    const api = await start({ coupons: [coupon({ maxUses: 1 })] });
    const withCode = { ...ONE_MUG, coupon: 'SAVE10' };
    const first = await api.order(withCode);
    assert.equal((await api.order(withCode, BOB)).status, 400);
    await api.request('POST', `/orders/${first.body.id}/cancel`);
    const again = await api.order(withCode, BOB);
    assert.equal(again.status, 201);
    assert.equal(again.body.discount, 120);
  });

  test('a failed cancel does not give the coupon use back', async () => {
    const api = await start({ coupons: [coupon({ maxUses: 1 })] });
    const withCode = { ...ONE_MUG, coupon: 'SAVE10' };
    const first = await api.order(withCode);
    api.clock.ms = START + CANCEL_WINDOW_MS + 1;
    await api.request('POST', `/orders/${first.body.id}/cancel`);
    const res = await api.order(withCode, BOB);
    assert.equal(res.status, 400);
    assert.deepEqual(res.body, { error: 'coupon_used_up' });
  });

  test('cancelling twice gives the use back only once', async () => {
    const api = await start({ coupons: [coupon({ maxUses: 1 })] });
    const withCode = { ...ONE_MUG, coupon: 'SAVE10' };
    const first = await api.order(withCode);
    await api.request('POST', `/orders/${first.body.id}/cancel`);
    await api.request('POST', `/orders/${first.body.id}/cancel`);
    assert.equal((await api.order(withCode, BOB)).status, 201);
    assert.equal((await api.order(withCode, BOB)).status, 400);
  });
});

describe('default clock', () => {
  test('without a now option, orders are stamped with the real time and can be cancelled', async () => {
    const api = await start({ now: undefined });
    const before = Date.now();
    const res = await api.order(ONE_MUG);
    const after = Date.now();
    assert.equal(res.status, 201);
    assert.equal(typeof res.body.createdAt, 'number');
    assert.ok((res.body.createdAt as number) >= before && (res.body.createdAt as number) <= after);
    const cancelled = await api.request('POST', `/orders/${res.body.id}/cancel`);
    assert.equal(cancelled.status, 200);
  });
});

describe('errors', () => {
  test('an unexpected error answers 500 without details', async () => {
    const api = await start({
      now: () => {
        throw new Error('clock broke');
      },
    });
    const res = await api.order(ONE_MUG);
    assert.equal(res.status, 500);
    assert.deepEqual(res.body, { error: 'internal' });
  });
});
