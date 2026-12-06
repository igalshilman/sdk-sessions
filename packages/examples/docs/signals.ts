/**
 * docs/sessions/signals.md: a handler that counts the votes sent to its
 * invocation as signals, each once, its position in the invocation's storage.
 * It is exported and not served, so that a test can import it
 * (packages/e2e/test/invocation.test.ts).
 *
 *   curl localhost:8080/poll/lunch/collect/send --json '3'      # its invocation id: inv_…
 *   curl localhost:9070/invocations/inv_…/signals/vote --json '"pizza"'
 *   curl localhost:8080/restate/invocation/inv_…/attach
 */
import * as restate from '@restatedev/sessions';

// #region collect
async function collect(ctx: restate.SessionContext, voters: number) {
  const votes = ctx.invocation.signal<string>('vote');
  // The index of the first vote not counted yet, as an earlier attempt left it.
  for (let i = (await ctx.invocation.storage.get<number>('position')) ?? 0; i < voters; i++) {
    const vote = await votes.readAt(i);
    // Keyed by the vote's index: an attempt that counts it again inserts nothing.
    await ctx.db.execute('INSERT OR IGNORE INTO votes (invocation, idx, choice) VALUES (?, ?, ?)', [
      ctx.request.id,
      i,
      vote,
    ]);
    ctx.invocation.storage.set('position', i + 1);
  }
  return ctx.db.query<{ choice: string; votes: number }>(
    'SELECT choice, count(*) AS votes FROM votes WHERE invocation = ? GROUP BY choice ORDER BY choice',
    [ctx.request.id],
  );
}
// #endregion

// #region object
export const poll = restate.sessionObject({
  name: 'poll',
  schema: ['CREATE TABLE votes (invocation TEXT, idx INTEGER, choice TEXT NOT NULL, PRIMARY KEY (invocation, idx))'],
  handlers: { collect },
});
// #endregion
