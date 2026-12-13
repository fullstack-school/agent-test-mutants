import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, test } from 'node:test';
import { type AppOptions, CANCEL_WINDOW_MS, createApp } from '../../src/app.ts';
import { type Coupon, SHIPPING } from '../../src/pricing.ts';

const START = new Date('2026-06-01T12:00:00Z').getTime();
const TOKENS = { 'alice-token': 'alice', 'bob-token': 'bob' };
const ALICE = 'Bearer alice-token';
const BOB = 'Bearer bob-token';
const MUG = { items: [{ sku: 'mug', qty: 1 }] };

type Res = { status: number; body: Record<string, unknown> };
type Req = { auth?: string | null; body?: unknown; raw?: string };
type Client = {
  clock: { t: number };
  request: (method: string, path: string, opts?: Req) => Promise<Res>;
  close: () => Promise<void>;
};

const open: Client[] = [];

async function start(options: Partial<AppOptions> = {}): Promise<Client> {
  const clock = { t: START };
  const server = createApp({ tokens: TOKENS, now: () => new Date(clock.t), ...options });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const client: Client = {
    clock,
    async request(method, path, opts = {}) {
      const auth = opts.auth === undefined ? ALICE : opts.auth;
      const headers: Record<string, string> = { 'content-type': 'application/json' };
      if (auth !== null) headers.authorization = auth;
      const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
      const res = await fetch(`http://127.0.0.1:${port}${path}`, {
        method,
        headers,
        body,
        signal: AbortSignal.timeout(2000),
      });
      assert.match(res.headers.get('content-type') ?? '', /application\/json/);
      return { status: res.status, body: await res.json() };
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) => (err ? reject(err) : resolve()));
      }),
  };
  open.push(client);
  return client;
}

afterEach(async () => {
  await Promise.all(open.splice(0).map((c) => c.close()));
});

function tenOff(overrides: Partial<Coupon> = {}): Coupon {
  return {
    code: 'TEN',
    percentOff: 10,
    minSubtotal: 0,
    expiresAt: '2026-07-01T00:00:00Z',
    maxUses: 1,
    uses: 0,
    ...overrides,
  };
}

describe('authentication', () => {
  test('rejects a missing Authorization header', async () => {
    const app = await start();
    const res = await app.request('POST', '/orders', { auth: null, body: MUG });
    assert.deepEqual(res, { status: 401, body: { error: 'unauthorized' } });
  });

  test('rejects an unknown token', async () => {
    const app = await start();
    const res = await app.request('POST', '/orders', { auth: 'Bearer nope', body: MUG });
    assert.deepEqual(res, { status: 401, body: { error: 'unauthorized' } });
  });

  test('rejects a known token without the Bearer scheme', async () => {
    const app = await start();
    for (const auth of ['alice-token', 'Basic alice-token', 'bearer alice-token', 'Bearer']) {
      const res = await app.request('POST', '/orders', { auth, body: MUG });
      assert.equal(res.status, 401, auth);
    }
  });

  test('checks auth before routing, so unknown paths answer 401 too', async () => {
    const app = await start();
    const res = await app.request('GET', '/nowhere', { auth: null });
    assert.equal(res.status, 401);
  });
});

describe('POST /orders', () => {
  test('creates an order for the caller with its price', async () => {
    const app = await start();
    const res = await app.request('POST', '/orders', { body: MUG });
    assert.equal(res.status, 201);
    assert.deepEqual(res.body, {
      id: '1',
      userId: 'alice',
      status: 'placed',
      createdAt: START,
      couponCode: null,
      subtotal: 1200,
      discount: 0,
      shipping: SHIPPING,
      tax: 99, // 1200 * 8.25%
      total: 1200 + SHIPPING + 99,
    });
  });

  test('gives each order the next id', async () => {
    const app = await start();
    const a = await app.request('POST', '/orders', { body: MUG });
    const b = await app.request('POST', '/orders', { auth: BOB, body: MUG });
    assert.equal(a.body.id, '1');
    assert.equal(b.body.id, '2');
    assert.equal(b.body.userId, 'bob');
  });

  test('rejects a body that is not JSON', async () => {
    const app = await start();
    for (const raw of ['{', 'not json', '']) {
      const res = await app.request('POST', '/orders', { raw });
      assert.deepEqual(res, { status: 400, body: { error: 'invalid_json' } }, JSON.stringify(raw));
    }
  });

  test('rejects missing or invalid items', async () => {
    const app = await start();
    const cases: [unknown, string][] = [
      [{}, 'invalid_items'],
      [null, 'invalid_items'],
      [{ items: [] }, 'invalid_items'],
      [{ items: [{ sku: 'hat', qty: 1 }] }, 'unknown_sku'],
      [{ items: [{ sku: 'mug', qty: 0 }] }, 'invalid_qty'],
    ];
    for (const [body, error] of cases) {
      const res = await app.request('POST', '/orders', { body });
      assert.deepEqual(res, { status: 400, body: { error } }, JSON.stringify(body));
    }
  });

  test('a rejected order does not use up an id', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: { items: [] } });
    const res = await app.request('POST', '/orders', { body: MUG });
    assert.equal(res.body.id, '1');
  });

  test('applies a coupon and records its code', async () => {
    const app = await start({ coupons: [tenOff()] });
    const res = await app.request('POST', '/orders', {
      body: { items: [{ sku: 'tee', qty: 2 }], coupon: 'TEN' },
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.couponCode, 'TEN');
    assert.equal(res.body.subtotal, 5000);
    assert.equal(res.body.discount, 500);
    assert.equal(res.body.shipping, SHIPPING);
    assert.equal(res.body.tax, 371);
    assert.equal(res.body.total, 4500 + SHIPPING + 371);
  });

  test('rejects an unknown coupon code, including an empty one', async () => {
    const app = await start({ coupons: [tenOff()] });
    for (const coupon of ['NOPE', '', 'ten']) {
      const res = await app.request('POST', '/orders', { body: { ...MUG, coupon } });
      assert.deepEqual(res, { status: 400, body: { error: 'invalid_coupon' } }, coupon);
    }
  });

  test('ignores a coupon that is not a string', async () => {
    const app = await start({ coupons: [tenOff()] });
    const res = await app.request('POST', '/orders', { body: { ...MUG, coupon: 42 } });
    assert.equal(res.status, 201);
    assert.equal(res.body.couponCode, null);
    assert.equal(res.body.discount, 0);
  });

  test('rejects an expired coupon using the app clock', async () => {
    const app = await start({ coupons: [tenOff({ expiresAt: new Date(START).toISOString() })] });
    const res = await app.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } });
    assert.deepEqual(res, { status: 400, body: { error: 'coupon_expired' } });
    app.clock.t = START - 1;
    const ok = await app.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } });
    assert.equal(ok.status, 201);
  });

  test('rejects a coupon below its minimum subtotal', async () => {
    const app = await start({ coupons: [tenOff({ minSubtotal: 1201 })] });
    const res = await app.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } });
    assert.deepEqual(res, { status: 400, body: { error: 'coupon_minimum_not_met' } });
  });

  test('counts coupon uses across orders and users', async () => {
    const app = await start({ coupons: [tenOff({ maxUses: 2 })] });
    const body = { ...MUG, coupon: 'TEN' };
    assert.equal((await app.request('POST', '/orders', { body })).status, 201);
    assert.equal((await app.request('POST', '/orders', { auth: BOB, body })).status, 201);
    const res = await app.request('POST', '/orders', { body });
    assert.deepEqual(res, { status: 400, body: { error: 'coupon_used_up' } });
  });

  test('a rejected order does not consume a coupon use', async () => {
    const app = await start({ coupons: [tenOff({ maxUses: 1, minSubtotal: 2000 })] });
    const small = await app.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } });
    assert.equal(small.status, 400);
    const big = await app.request('POST', '/orders', {
      body: { items: [{ sku: 'tee', qty: 1 }], coupon: 'TEN' },
    });
    assert.equal(big.status, 201);
  });

  test('does not mutate the coupons passed in', async () => {
    const coupons = [tenOff({ maxUses: 3 })];
    const app = await start({ coupons });
    await app.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } });
    assert.equal(coupons[0].uses, 0);
  });

  test('each app keeps its own coupon counts', async () => {
    const coupons = [tenOff({ maxUses: 1 })];
    const a = await start({ coupons });
    const b = await start({ coupons });
    assert.equal(
      (await a.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } })).status,
      201,
    );
    assert.equal(
      (await b.request('POST', '/orders', { body: { ...MUG, coupon: 'TEN' } })).status,
      201,
    );
  });
});

describe('GET /orders/:id', () => {
  test('returns the caller’s own order', async () => {
    const app = await start();
    const created = await app.request('POST', '/orders', { body: MUG });
    const res = await app.request('GET', '/orders/1');
    assert.deepEqual(res, { status: 200, body: created.body });
  });

  test('ignores a query string', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    const res = await app.request('GET', '/orders/1?x=1');
    assert.equal(res.status, 200);
  });

  test('answers 404 for a missing order', async () => {
    const app = await start();
    const res = await app.request('GET', '/orders/99');
    assert.deepEqual(res, { status: 404, body: { error: 'not_found' } });
  });

  test('answers 404, not 403, for someone else’s order', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    const res = await app.request('GET', '/orders/1', { auth: BOB });
    assert.deepEqual(res, { status: 404, body: { error: 'not_found' } });
  });
});

describe('POST /orders/:id/cancel', () => {
  test('cancels the caller’s order', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    const res = await app.request('POST', '/orders/1/cancel');
    assert.equal(res.status, 200);
    assert.equal(res.body.status, 'cancelled');
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'cancelled');
  });

  test('refuses to cancel twice', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    await app.request('POST', '/orders/1/cancel');
    const res = await app.request('POST', '/orders/1/cancel');
    assert.deepEqual(res, { status: 409, body: { error: 'not_cancellable' } });
  });

  test('allows cancelling at exactly the end of the window', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    app.clock.t = START + CANCEL_WINDOW_MS;
    const res = await app.request('POST', '/orders/1/cancel');
    assert.equal(res.status, 200);
  });

  test('refuses to cancel after the window closes', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    app.clock.t = START + CANCEL_WINDOW_MS + 1;
    const res = await app.request('POST', '/orders/1/cancel');
    assert.deepEqual(res, { status: 409, body: { error: 'cancel_window_closed' } });
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'placed');
  });

  test('the window runs from when the order was placed', async () => {
    const app = await start();
    app.clock.t = START + 60 * 60 * 1000;
    await app.request('POST', '/orders', { body: MUG });
    app.clock.t += CANCEL_WINDOW_MS;
    assert.equal((await app.request('POST', '/orders/1/cancel')).status, 200);
  });

  test('answers 404 for a missing order and for someone else’s order', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    assert.deepEqual(await app.request('POST', '/orders/2/cancel'), {
      status: 404,
      body: { error: 'not_found' },
    });
    assert.deepEqual(await app.request('POST', '/orders/1/cancel', { auth: BOB }), {
      status: 404,
      body: { error: 'not_found' },
    });
    const read = await app.request('GET', '/orders/1');
    assert.equal(read.body.status, 'placed');
  });

  test('gives the coupon use back', async () => {
    const app = await start({ coupons: [tenOff({ maxUses: 1 })] });
    const body = { ...MUG, coupon: 'TEN' };
    await app.request('POST', '/orders', { body });
    assert.equal((await app.request('POST', '/orders', { body })).body.error, 'coupon_used_up');
    await app.request('POST', '/orders/1/cancel');
    assert.equal((await app.request('POST', '/orders', { body })).status, 201);
  });

  test('gives a coupon use back only once', async () => {
    const app = await start({ coupons: [tenOff({ maxUses: 2 })] });
    const body = { ...MUG, coupon: 'TEN' };
    await app.request('POST', '/orders', { body }); // uses: 1
    await app.request('POST', '/orders/1/cancel'); // uses: 0
    await app.request('POST', '/orders/1/cancel'); // 409, still 0
    assert.equal((await app.request('POST', '/orders', { body })).status, 201); // 1
    assert.equal((await app.request('POST', '/orders', { body })).status, 201); // 2
    assert.equal((await app.request('POST', '/orders', { body })).body.error, 'coupon_used_up');
  });

  test('keeps the coupon use when the cancel is refused for time', async () => {
    const app = await start({ coupons: [tenOff({ maxUses: 1 })] });
    const body = { ...MUG, coupon: 'TEN' };
    await app.request('POST', '/orders', { body });
    app.clock.t = START + CANCEL_WINDOW_MS + 1;
    await app.request('POST', '/orders/1/cancel');
    app.clock.t = START + 1;
    assert.equal((await app.request('POST', '/orders', { body })).body.error, 'coupon_used_up');
  });
});

describe('the default clock', () => {
  test('without a now option, orders are stamped with the real time', async () => {
    const app = await start({ now: undefined }); // falls back to the app's own clock
    const before = Date.now();
    const res = await app.request('POST', '/orders', { body: MUG });
    assert.equal(res.status, 201);
    assert.ok(typeof res.body.createdAt === 'number');
    assert.ok(res.body.createdAt >= before && res.body.createdAt <= Date.now());
  });
});

describe('the cancel window', () => {
  // #region window
  // Literal minutes, not CANCEL_WINDOW_MS, so a wrong constant fails here.
  test('is 30 minutes long', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    await app.request('POST', '/orders', { body: MUG });
    app.clock.t = START + 30 * 60 * 1000;
    assert.equal((await app.request('POST', '/orders/1/cancel')).status, 200);
    app.clock.t += 1;
    const res = await app.request('POST', '/orders/2/cancel');
    assert.deepEqual(res, { status: 409, body: { error: 'cancel_window_closed' } });
  });
  // #endregion
});

describe('unexpected errors', () => {
  test('answer 500 with an internal error body', async () => {
    const app = await start({
      now: () => {
        throw new Error('clock failure');
      },
    });
    const res = await app.request('POST', '/orders', { body: MUG });
    assert.deepEqual(res, { status: 500, body: { error: 'internal' } });
  });
});

describe('routing', () => {
  test('finds orders with multi-digit ids', async () => {
    const app = await start();
    for (let i = 0; i < 10; i++) await app.request('POST', '/orders', { body: MUG });
    const res = await app.request('GET', '/orders/10');
    assert.equal(res.status, 200);
    assert.equal(res.body.id, '10');
    assert.equal((await app.request('POST', '/orders/10/cancel')).status, 200);
  });

  test('only matches /orders at the start of the path', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    for (const path of ['/api/orders/1', '/x/orders/1/cancel']) {
      const method = path.endsWith('cancel') ? 'POST' : 'GET';
      const res = await app.request(method, path);
      assert.deepEqual(res, { status: 404, body: { error: 'not_found' } }, path);
    }
    assert.equal((await app.request('GET', '/orders/1')).body.status, 'placed');
  });

  test('answers 404 for routes that do not exist', async () => {
    const app = await start();
    await app.request('POST', '/orders', { body: MUG });
    const cases: [string, string][] = [
      ['GET', '/'],
      ['GET', '/orders'],
      ['PUT', '/orders/1'],
      ['DELETE', '/orders/1'],
      ['POST', '/orders/1'],
      ['GET', '/orders/1/cancel'],
      ['POST', '/orders/1/cancel/extra'],
      ['GET', '/orders/1/other'],
    ];
    for (const [method, path] of cases) {
      const res = await app.request(method, path);
      assert.deepEqual(res, { status: 404, body: { error: 'not_found' } }, `${method} ${path}`);
    }
    assert.equal((await app.request('GET', '/orders/1')).body.status, 'placed');
  });
});
