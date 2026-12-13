import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import { type AppOptions, CANCEL_WINDOW_MS, createApp, type Order } from '../../src/app.ts';
import type { Coupon } from '../../src/pricing.ts';

const START = new Date('2026-06-01T12:00:00Z').getTime();
const TOKENS = { 'token-alice': 'alice', 'token-bob': 'bob' };

type Client = {
  clock: { ms: number };
  request: (
    method: string,
    path: string,
    opts?: { token?: string | null; body?: unknown; raw?: string; auth?: string },
  ) => Promise<{ status: number; body: Partial<Order> & { error?: string } }>;
};

const servers: ReturnType<typeof createApp>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map((s) => new Promise((r) => s.close(r))));
});

async function start(options: Partial<AppOptions> = {}): Promise<Client> {
  const clock = { ms: START };
  const server = createApp({ tokens: TOKENS, now: () => new Date(clock.ms), ...options });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    clock,
    async request(method, path, opts = {}) {
      const headers: Record<string, string> = {};
      if (opts.auth !== undefined) headers.authorization = opts.auth;
      else if (opts.token !== null) headers.authorization = `Bearer ${opts.token ?? 'token-alice'}`;
      let body: string | undefined;
      if (opts.raw !== undefined) body = opts.raw;
      else if (opts.body !== undefined) body = JSON.stringify(opts.body);
      const res = await fetch(`http://127.0.0.1:${port}${path}`, { method, headers, body });
      assert.equal(res.headers.get('content-type'), 'application/json');
      return { status: res.status, body: await res.json() };
    },
  };
}

function coupon(overrides: Partial<Coupon> = {}): Coupon {
  return {
    code: 'SAVE10',
    percentOff: 10,
    minSubtotal: 0,
    expiresAt: '2026-12-31T00:00:00Z',
    maxUses: 1,
    uses: 0,
    ...overrides,
  };
}

const ONE_MUG = { items: [{ sku: 'mug', qty: 1 }] };

describe('auth', () => {
  test('rejects a missing header, another scheme and an unknown token', async () => {
    const app = await start();
    for (const opts of [
      { token: null },
      { auth: 'token-alice' },
      { auth: 'Basic token-alice' },
      { auth: 'bearer token-alice' },
      { token: 'nope' },
      { auth: 'Bearer ' },
    ]) {
      const res = await app.request('POST', '/orders', { ...opts, body: ONE_MUG });
      assert.deepEqual(res, { status: 401, body: { error: 'unauthorized' } }, JSON.stringify(opts));
    }
  });

  test('checks auth before routing', async () => {
    const app = await start();
    const res = await app.request('GET', '/nowhere', { token: null });
    assert.equal(res.status, 401);
  });
});

describe('POST /orders', () => {
  test('creates an order priced by the pricing rules', async () => {
    const app = await start();
    const res = await app.request('POST', '/orders', {
      body: {
        items: [
          { sku: 'mug', qty: 2 },
          { sku: 'sticker', qty: 1 },
        ],
      },
    });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, {
      id: '1',
      userId: 'alice',
      status: 'placed',
      createdAt: START,
      couponCode: null,
      subtotal: 2700,
      discount: 0,
      shipping: 499,
      tax: 223,
      total: 3422,
    });
  });

  test('gives sequential ids', async () => {
    const app = await start();
    const a = await app.request('POST', '/orders', { body: ONE_MUG });
    const b = await app.request('POST', '/orders', { token: 'token-bob', body: ONE_MUG });
    assert.equal(a.body.id, '1');
    assert.equal(b.body.id, '2');
    assert.equal(b.body.userId, 'bob');
  });

  test('answers 400 for invalid JSON and invalid items', async () => {
    const app = await start();
    assert.deepEqual(await app.request('POST', '/orders', { raw: '{nope' }), {
      status: 400,
      body: { error: 'invalid_json' },
    });
    assert.deepEqual(await app.request('POST', '/orders', { raw: '' }), {
      status: 400,
      body: { error: 'invalid_json' },
    });
    assert.deepEqual(await app.request('POST', '/orders', { body: {} }), {
      status: 400,
      body: { error: 'invalid_items' },
    });
    assert.deepEqual(await app.request('POST', '/orders', { body: null }), {
      status: 400,
      body: { error: 'invalid_items' },
    });
    assert.deepEqual(
      await app.request('POST', '/orders', { body: { items: [{ sku: 'hat', qty: 1 }] } }),
      { status: 400, body: { error: 'unknown_sku' } },
    );
    assert.deepEqual(
      await app.request('POST', '/orders', { body: { items: [{ sku: 'mug', qty: 0 }] } }),
      { status: 400, body: { error: 'invalid_qty' } },
    );
  });

  test('a failed order does not use up an id', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: {} });
    const res = await app.request('POST', '/orders', { body: ONE_MUG });
    assert.equal(res.body.id, '1');
  });

  test('applies a coupon and records its code', async () => {
    const app = await start({ coupons: [coupon()] });
    const res = await app.request('POST', '/orders', {
      body: { items: [{ sku: 'mug', qty: 10 }], coupon: 'SAVE10' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.couponCode, 'SAVE10');
    assert.equal(res.body.discount, 1200);
    assert.equal(res.body.total, 10800 + Math.round(10800 * 0.0825));
  });

  test('rejects an unknown coupon code, including an empty one', async () => {
    const app = await start({ coupons: [coupon()] });
    for (const code of ['NOPE', 'save10', '']) {
      const res = await app.request('POST', '/orders', { body: { ...ONE_MUG, coupon: code } });
      assert.deepEqual(res, { status: 400, body: { error: 'invalid_coupon' } });
    }
  });

  test('ignores a coupon that is not a string', async () => {
    const app = await start({ coupons: [coupon()] });
    const res = await app.request('POST', '/orders', { body: { ...ONE_MUG, coupon: 42 } });
    assert.equal(res.status, 201);
    assert.equal(res.body.couponCode, null);
    assert.equal(res.body.discount, 0);
  });

  test('rejects an expired coupon using the injected clock', async () => {
    const app = await start({ coupons: [coupon({ expiresAt: new Date(START).toISOString() })] });
    const res = await app.request('POST', '/orders', { body: { ...ONE_MUG, coupon: 'SAVE10' } });
    assert.deepEqual(res, { status: 400, body: { error: 'coupon_expired' } });
    app.clock.ms = START - 1;
    const ok = await app.request('POST', '/orders', { body: { ...ONE_MUG, coupon: 'SAVE10' } });
    assert.equal(ok.status, 201);
  });

  test('counts coupon uses across users', async () => {
    const app = await start({ coupons: [coupon({ maxUses: 2 })] });
    const body = { ...ONE_MUG, coupon: 'SAVE10' };
    assert.equal((await app.request('POST', '/orders', { body })).status, 201);
    assert.equal((await app.request('POST', '/orders', { token: 'token-bob', body })).status, 201);
    assert.deepEqual(await app.request('POST', '/orders', { body }), {
      status: 400,
      body: { error: 'coupon_used_up' },
    });
  });

  test('a rejected coupon does not count as a use', async () => {
    const app = await start({ coupons: [coupon({ minSubtotal: 2000 })] });
    const small = await app.request('POST', '/orders', { body: { ...ONE_MUG, coupon: 'SAVE10' } });
    assert.deepEqual(small, { status: 400, body: { error: 'coupon_minimum_not_met' } });
    const big = await app.request('POST', '/orders', {
      body: { items: [{ sku: 'mug', qty: 2 }], coupon: 'SAVE10' },
    });
    assert.equal(big.status, 201);
  });

  test('does not change the coupon objects it was given', async () => {
    const given = coupon();
    const app = await start({ coupons: [given] });
    await app.request('POST', '/orders', { body: { ...ONE_MUG, coupon: 'SAVE10' } });
    assert.equal(given.uses, 0);
  });

  test('keeps coupon uses per app instance', async () => {
    const given = coupon();
    const a = await start({ coupons: [given] });
    const b = await start({ coupons: [given] });
    const body = { ...ONE_MUG, coupon: 'SAVE10' };
    assert.equal((await a.request('POST', '/orders', { body })).status, 201);
    assert.equal((await b.request('POST', '/orders', { body })).status, 201);
  });
});

describe('GET /orders/:id', () => {
  test('returns your own order', async () => {
    const app = await start();
    const created = await app.request('POST', '/orders', { body: ONE_MUG });
    const res = await app.request('GET', `/orders/${created.body.id}`);
    assert.deepEqual(res, { status: 200, body: created.body });
  });

  test("answers 404 for someone else's order, the same as a missing one", async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    const other = await app.request('GET', '/orders/1', { token: 'token-bob' });
    const missing = await app.request('GET', '/orders/999', { token: 'token-bob' });
    assert.deepEqual(other, { status: 404, body: { error: 'not_found' } });
    assert.deepEqual(missing, other);
  });

  test('ignores the query string', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    const res = await app.request('GET', '/orders/1?x=1');
    assert.equal(res.status, 200);
  });
});

describe('POST /orders/:id/cancel', () => {
  test('cancels your order', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    const res = await app.request('POST', '/orders/1/cancel');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelled');
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'cancelled');
  });

  test('cannot cancel twice', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    await app.request('POST', '/orders/1/cancel');
    const again = await app.request('POST', '/orders/1/cancel');
    assert.deepEqual(again, { status: 409, body: { error: 'not_cancellable' } });
  });

  test("cannot cancel someone else's order", async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    const res = await app.request('POST', '/orders/1/cancel', { token: 'token-bob' });
    assert.deepEqual(res, { status: 404, body: { error: 'not_found' } });
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'placed');
  });

  test('allows cancelling at exactly 30 minutes', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    app.clock.ms = START + CANCEL_WINDOW_MS;
    const res = await app.request('POST', '/orders/1/cancel');
    assert.equal(res.status, 200);
  });

  test('refuses one millisecond after the window closes', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    app.clock.ms = START + CANCEL_WINDOW_MS + 1;
    const res = await app.request('POST', '/orders/1/cancel');
    assert.deepEqual(res, { status: 409, body: { error: 'cancel_window_closed' } });
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'placed');
  });

  test('the window is 30 minutes', () => {
    assert.equal(CANCEL_WINDOW_MS, 30 * 60 * 1000);
  });

  test('gives the coupon use back', async () => {
    const app = await start({ coupons: [coupon({ maxUses: 1 })] });
    const body = { ...ONE_MUG, coupon: 'SAVE10' };
    await app.request('POST', '/orders', { body });
    assert.equal((await app.request('POST', '/orders', { body })).body.error, 'coupon_used_up');
    await app.request('POST', '/orders/1/cancel');
    const again = await app.request('POST', '/orders', { body });
    assert.equal(again.status, 201);
    assert.equal(again.body.id, '2');
  });

  test('a refused cancel does not give the coupon use back', async () => {
    const app = await start({ coupons: [coupon({ maxUses: 1 })] });
    const body = { ...ONE_MUG, coupon: 'SAVE10' };
    await app.request('POST', '/orders', { body });
    await app.request('POST', '/orders/1/cancel');
    await app.request('POST', '/orders', { body }); // takes the returned use
    await app.request('POST', '/orders/1/cancel'); // already cancelled: 409
    const res = await app.request('POST', '/orders', { body });
    assert.deepEqual(res, { status: 400, body: { error: 'coupon_used_up' } });
  });
});

describe('routing', () => {
  test('answers 404 for unknown routes and methods', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    for (const [method, path] of [
      ['GET', '/'],
      ['GET', '/orders'],
      ['GET', '/orders/1/cancel'],
      ['DELETE', '/orders/1'],
      ['PUT', '/orders/1'],
      ['POST', '/orders/1'],
      ['POST', '/orders/1/cancel/extra'],
      ['GET', '/orders/'],
    ]) {
      const res = await app.request(method, path);
      assert.deepEqual(res, { status: 404, body: { error: 'not_found' } }, `${method} ${path}`);
    }
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'placed');
  });
});

describe('defaults and errors', () => {
  test('uses the real clock when no now option is given', async () => {
    const app = await start({ now: undefined });
    const before = Date.now();
    const res = await app.request('POST', '/orders', { body: ONE_MUG });
    assert.equal(res.status, 201);
    assert.ok(typeof res.body.createdAt === 'number');
    assert.ok(res.body.createdAt >= before && res.body.createdAt <= Date.now());
  });

  test('answers 500 internal for an unexpected error', async () => {
    const app = await start({
      now: () => {
        throw new Error('clock broke');
      },
    });
    const res = await app.request('POST', '/orders', { body: ONE_MUG });
    assert.deepEqual(res, { status: 500, body: { error: 'internal' } });
  });
});

describe('routing ids', () => {
  test('reads and cancels ids with more than one character', async () => {
    const app = await start();
    for (let i = 0; i < 10; i++) await app.request('POST', '/orders', { body: ONE_MUG });
    const read = await app.request('GET', '/orders/10');
    assert.equal(read.status, 200);
    assert.equal(read.body.id, '10');
    const cancel = await app.request('POST', '/orders/10/cancel');
    assert.equal(cancel.status, 200);
  });

  test('only matches /orders at the start of the path', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: ONE_MUG });
    for (const [method, path] of [
      ['GET', '/api/orders/1'],
      ['POST', '/x/orders/1/cancel'],
    ]) {
      const res = await app.request(method, path);
      assert.deepEqual(res, { status: 404, body: { error: 'not_found' } }, `${method} ${path}`);
    }
    assert.equal((await app.request('GET', '/orders/1')).body.status, 'placed');
  });
});
