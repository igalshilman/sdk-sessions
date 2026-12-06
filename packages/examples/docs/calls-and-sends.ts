/**
 * docs/sessions/calls-and-sends.md: an order per key that reserves stock
 * (a call), schedules its own expiry with its commit (`tx.send`), and, when it
 * expires, releases the stock (`ctx.send`) and is removed.
 *
 *   node docs/calls-and-sends.ts
 *   curl localhost:8080/orders/o1/place --json '{"sku": "pen", "qty": 3}'
 */
import * as restate from '@restatedev/sessions';

/** How many of each sku there are to reserve. */
const CAPACITY = 100;

const stock = restate.sessionObject({
  name: 'stock',
  schema: ['CREATE TABLE reserved (order_id TEXT PRIMARY KEY, qty INTEGER NOT NULL)'],
  handlers: {
    /** Whether `qty` more fit: an order reserved already is found again, as a retried call finds it. */
    reserve: async (ctx, { order, qty }: { order: string; qty: number }) =>
      ctx.db.transaction(async (tx) => {
        if (await tx.get('SELECT 1 FROM reserved WHERE order_id = ?', [order])) return true;
        const held = await tx.get<{ n: number }>('SELECT coalesce(sum(qty), 0) AS n FROM reserved');
        if ((held?.n ?? 0) + qty > CAPACITY) return false;
        await tx.execute('INSERT INTO reserved (order_id, qty) VALUES (?, ?)', [order, qty]);
        return true;
      }),
    release: async (ctx, order: string) => {
      await ctx.db.execute('DELETE FROM reserved WHERE order_id = ?', [order]);
    },
  },
});

const audit = restate.service({
  name: 'audit',
  handlers: {
    record: async (_ctx: restate.Context, line: string) => {
      console.log(line);
    },
  },
});

interface Order {
  sku: string;
  qty: number;
}

// #region place
async function place(ctx: restate.SessionContext, { sku, qty }: Order) {
  // A typed client. An object takes its key; the options apply to every call the client makes.
  const options = { idempotencyKey: `${ctx.request.id}:reserve` };
  const reserved = await ctx.rpc(stock, sku, options).reserve({ order: ctx.key, qty });
  if (!reserved) throw new restate.TerminalError(`no ${sku} left`);
  await ctx.db.transaction(async (tx) => {
    // A retry finds the order committed, with its send: it sends nothing more.
    if (await tx.get('SELECT 1 FROM orders WHERE id = ?', [ctx.request.id])) return;
    await tx.execute('INSERT INTO orders (id, sku, qty) VALUES (?, ?, ?)', [ctx.request.id, sku, qty]);
    // Made once this transaction commits, and never if it rolls back.
    tx.send(orders, ctx.key, { delay: { minutes: 30 } }).expire();
  });
  return 'placed';
}
// #endregion

// #region expire
async function expire(ctx: restate.SessionContext) {
  const order = await ctx.db.get<{ sku: string }>('SELECT sku FROM orders');
  if (order === undefined) return;
  // A one-way message, made at once. With its key, Restate drops the repeat a retry makes.
  ctx.send(stock, order.sku, { idempotencyKey: `${ctx.request.id}:release` }).release(ctx.key);
  // A target known only at run time: untyped, and JSON unless you pass serdes. Keyed too, for the same reason.
  ctx.send({
    service: 'audit',
    handler: 'record',
    input: `expired ${ctx.key}`,
    idempotencyKey: `${ctx.request.id}:audit`,
  });
  // Last: a retry after this finds no order and sends nothing; one before it sends again, under the same keys.
  await ctx.db.execute('DELETE FROM orders');
}
// #endregion

const orders = restate.sessionObject({
  name: 'orders',
  schema: ['CREATE TABLE orders (id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL)'],
  handlers: { place, expire },
});

await restate.serve(orders, stock, audit);
