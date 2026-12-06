/**
 * docs/sessions/cancellation.md: a handler that records its cancellation, a
 * view that cancels it (a Stop button), and a handler that decides itself how
 * a cancellation ends it.
 *
 *   node docs/cancellation.ts
 *   curl localhost:8080/shop/alice/checkout/send --json '20'    # Restate answers with the invocation's id
 *   curl localhost:8080/shop/alice/stop --json '"inv_…"'        # that id: the checkout ends cancelled
 */
import { setTimeout } from 'node:timers/promises';
import * as restate from '@restatedev/sessions';

const payments = restate.service({
  name: 'payments',
  handlers: {
    charge: async (ctx: restate.Context, amount: number) => {
      await ctx.sleep({ seconds: 30 });
      return `receipt for ${amount}`;
    },
  },
});

async function polish(word: string) {
  await setTimeout(1000);
  return word.trim();
}

// #region compensate
async function checkout(ctx: restate.SessionContext, amount: number) {
  // The checkout's row, under its invocation id: the Stop view cancels only a checkout it finds without a receipt.
  await ctx.db.execute('INSERT OR IGNORE INTO checkouts (id) VALUES (?)', [ctx.request.id]);
  try {
    const options = { idempotencyKey: `${ctx.request.id}:charge` };
    const receipt = await ctx.rpc(payments, options).charge(amount);
    await ctx.db.execute('UPDATE checkouts SET receipt = ? WHERE id = ?', [receipt, ctx.request.id]);
    return receipt;
  } catch (error) {
    if (!(error instanceof restate.CancelledError)) throw error;
    // The cancellation reached the handler once. The calls after it work.
    await ctx.db.execute('INSERT OR IGNORE INTO cancelled (id) VALUES (?)', [ctx.request.id]);
    throw error;
  }
}
// #endregion

// #region stop
async function stop(ctx: restate.ViewContext, invocationId: string) {
  // Only a checkout of this key that has no receipt yet: not any invocation id a caller names.
  const open = await ctx.db.get('SELECT 1 FROM checkouts WHERE id = ? AND receipt IS NULL', [invocationId]);
  if (open === undefined) throw new restate.TerminalError(`no checkout ${invocationId} without a receipt here`);
  // A view runs beside the handler of the same key, so it can cancel it.
  ctx.cancel(invocationId);
}
// #endregion

// #region explicit
const draft = {
  // A cancellation only aborts the stop signal: the handler decides how it ends.
  explicitCancellation: true,
  handler: async (ctx: restate.SessionContext, text: string) => {
    const words: string[] = [];
    await ctx.stoppable(async (signal) => {
      for (const word of text.split(' ')) {
        if (signal.aborted) break;
        words.push(await polish(word));
      }
    });
    const done = words.join(' ');
    await ctx.db.execute('INSERT OR IGNORE INTO drafts (id, text) VALUES (?, ?)', [ctx.request.id, done]);
    return done;
  },
};
// #endregion

const shop = restate.sessionObject({
  name: 'shop',
  schema: [
    'CREATE TABLE checkouts (id TEXT PRIMARY KEY, receipt TEXT)',
    'CREATE TABLE cancelled (id TEXT PRIMARY KEY)',
    'CREATE TABLE drafts (id TEXT PRIMARY KEY, text TEXT NOT NULL)',
  ],
  handlers: { checkout, draft },
  views: { stop },
});

await restate.serve(shop, payments);
