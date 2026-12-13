// Two bugs every suite in suites/ misses at 100% line coverage, and Stryker can't show:
// a plain object lookup also finds the names every object inherits (toString, constructor).
// These tests pass because the bugs are there. The fix is Object.hasOwn (see the README).
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { createApp } from '../src/app.ts';

async function post(token: string, items: unknown) {
  const app = createApp({ tokens: { 'tok-ana': 'ana' } });
  await new Promise<void>((resolve) => app.listen(0, resolve));
  const { port } = app.address() as AddressInfo;
  const res = await fetch(`http://127.0.0.1:${port}/orders`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}` },
    body: JSON.stringify({ items }),
  });
  const body = await res.json();
  app.close();
  return { status: res.status, body };
}

// #region bypass
test('BUG: "Bearer toString" is accepted as a signed-in user', async () => {
  const { status, body } = await post('toString', [{ sku: 'mug', qty: 1 }]);
  assert.equal(status, 201); // should be 401
  assert.equal(body.userId, undefined); // an order that belongs to nobody
});
// #endregion

test('BUG: the SKU "toString" passes validation and prices the order as null', async () => {
  const { status, body } = await post('tok-ana', [{ sku: 'toString', qty: 1 }]);
  assert.equal(status, 201); // should be 400 unknown_sku
  assert.equal(body.total, null);
});
