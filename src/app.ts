// The orders API: create an order, read your own, cancel it within 30 minutes.
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { type Coupon, OrderError, type Quote, quote, validateLines } from './pricing.ts';

export const CANCEL_WINDOW_MS = 30 * 60 * 1000;

export type Order = Quote & {
  id: string;
  userId: string;
  status: 'placed' | 'cancelled';
  createdAt: number;
  couponCode: string | null;
};

export type AppOptions = {
  tokens: Record<string, string>; // bearer token -> user id
  coupons?: Coupon[];
  now?: () => Date;
};

async function readJson(req: IncomingMessage): Promise<unknown> {
  let body = '';
  for await (const chunk of req) body += chunk;
  try {
    return JSON.parse(body);
  } catch {
    throw new OrderError(400, 'invalid_json');
  }
}

export function createApp(options: AppOptions): Server {
  const now = options.now ?? (() => new Date());
  const coupons = new Map((options.coupons ?? []).map((c) => [c.code, { ...c }]));
  const orders = new Map<string, Order>();
  let nextId = 1;

  // #region userFrom
  function userFrom(req: IncomingMessage): string {
    const header = req.headers.authorization ?? '';
    const userId = header.startsWith('Bearer ') ? options.tokens[header.slice(7)] : undefined;
    if (!userId) throw new OrderError(401, 'unauthorized');
    return userId;
  }
  // #endregion

  // #region ownOrder
  function ownOrder(id: string, userId: string): Order {
    const order = orders.get(id);
    // Someone else's order answers 404, like a missing one, so ids can't be probed.
    if (!order || order.userId !== userId) throw new OrderError(404, 'not_found');
    return order;
  }
  // #endregion

  async function createOrder(req: IncomingMessage, userId: string): Promise<Order> {
    const body = (await readJson(req)) as { items?: unknown; coupon?: string };
    const lines = validateLines(body?.items);
    const code = typeof body.coupon === 'string' ? body.coupon : null;
    const coupon = code ? coupons.get(code) : undefined;
    const priced = quote(lines, coupon, now(), code !== null);
    if (coupon) coupon.uses += 1;
    const order: Order = {
      id: String(nextId++),
      userId,
      status: 'placed',
      createdAt: now().getTime(),
      couponCode: code,
      ...priced,
    };
    orders.set(order.id, order);
    return order;
  }

  // #region cancelOrder
  function cancelOrder(order: Order): Order {
    if (order.status !== 'placed') throw new OrderError(409, 'not_cancellable');
    if (now().getTime() - order.createdAt > CANCEL_WINDOW_MS) {
      throw new OrderError(409, 'cancel_window_closed');
    }
    order.status = 'cancelled';
    const coupon = order.couponCode ? coupons.get(order.couponCode) : undefined;
    if (coupon) coupon.uses -= 1; // the use goes back to the coupon
    return order;
  }
  // #endregion

  return createServer(async (req, res) => {
    const send = (status: number, body: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    try {
      const userId = userFrom(req);
      const path = new URL(req.url ?? '/', 'http://x').pathname;
      const match = path.match(/^\/orders\/([^/]+)(\/cancel)?$/);
      if (req.method === 'POST' && path === '/orders') {
        return send(201, await createOrder(req, userId));
      }
      if (req.method === 'GET' && match && !match[2]) {
        return send(200, ownOrder(match[1], userId));
      }
      if (req.method === 'POST' && match?.[2]) {
        return send(200, cancelOrder(ownOrder(match[1], userId)));
      }
      send(404, { error: 'not_found' });
    } catch (err) {
      if (err instanceof OrderError) return send(err.status, { error: err.message });
      send(500, { error: 'internal' });
    }
  });
}
