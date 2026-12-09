import { setTimeout as sleep } from 'node:timers/promises';
import * as restate from '@restatedev/sessions';

const stock = restate.sessionObject({
  name: 'stock',
  schema: ['CREATE TABLE reserved (order_id TEXT PRIMARY KEY, qty INTEGER NOT NULL)'],
  handlers: {
    reserve: async (ctx, { order, qty }: { order: string; qty: number }) => {
      await ctx.db.execute('INSERT OR IGNORE INTO reserved (order_id, qty) VALUES (?, ?)', [order, qty]);
      return true;
    },
  },
});

const courier = restate.service({
  name: 'courier',
  handlers: {
    book: async (ctx: restate.Context, order: string) => {
      await ctx.sleep({ seconds: 2 });
      return `pickup for ${order}`;
    },
  },
});

async function chargeCard(orderId: string): Promise<string> {
  await sleep(1000);
  return `ch_${orderId.slice(-6)}`;
}

interface Order {
  sku: string;
  qty: number;
}

const orders = restate.sessionObject({
  name: 'orders',
  schema: [
    'CREATE TABLE orders (id TEXT PRIMARY KEY, sku TEXT NOT NULL, qty INTEGER NOT NULL, status TEXT NOT NULL, charge TEXT, pickup TEXT)',
  ],
  handlers: {
    place: async (ctx, { sku, qty }: Order) => {
      const id = ctx.request.id;
      await ctx.span('record', () =>
        ctx.db.execute("INSERT OR IGNORE INTO orders (id, sku, qty, status) VALUES (?, ?, ?, 'placed')", [
          id,
          sku,
          qty,
        ]),
      );
      const reserved = await ctx.span('reserve', () =>
        ctx.rpc(stock, sku, { idempotencyKey: `${id}:reserve` }).reserve({ order: id, qty }),
      );
      if (!reserved) throw new restate.TerminalError(`no ${sku} left`);

      const charge = await ctx.span('charge', () => ctx.working(() => chargeCard(id)));
      const pickup = await ctx.span('courier', () => ctx.rpc(courier, { idempotencyKey: `${id}:courier` }).book(id));

      await ctx.span('confirm', () =>
        ctx.db.transaction(async (tx) => {
          const order = await tx.get<{ status: string }>('SELECT status FROM orders WHERE id = ?', [id]);
          if (order?.status !== 'placed') return;
          await tx.execute("UPDATE orders SET status = 'paid', charge = ?, pickup = ? WHERE id = ?", [
            charge,
            pickup,
            id,
          ]);
          tx.send(orders, ctx.key, { delay: { seconds: 30 } }).ship(id);
        }),
      );
      return 'paid';
    },
    ship: async (ctx, id: string) => {
      await ctx.db.execute("UPDATE orders SET status = 'shipped' WHERE id = ?", [id]);
    },
  },
  views: {
    list: (ctx) => ctx.db.query('SELECT sku, qty, status, charge, pickup FROM orders ORDER BY rowid'),
  },
});

await restate.serve(orders, stock, courier);
