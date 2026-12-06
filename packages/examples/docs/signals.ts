/**
 * docs/sessions/signals.md: a handler that counts the votes sent to its
 * invocation as signals, one per voter, its position in the invocation's
 * storage; and voters, who send their vote to that invocation. Both are
 * exported and not served, so that a test can import them
 * (packages/e2e/test/invocation.test.ts).
 *
 *   curl localhost:8080/poll/lunch/collect/send --json '3'      # its invocation id: inv_…
 *   curl localhost:8080/voter/alice/cast --json '{"invocationId": "inv_…", "choice": "pizza"}'
 *   curl localhost:8080/restate/invocation/inv_…/attach
 */
import * as restate from '@restatedev/sessions';

interface Vote {
  voter: string;
  choice: string;
}

// #region collect
async function collect(ctx: restate.SessionContext, voters: number) {
  const votes = ctx.invocation.signal<Vote>('vote');
  // The index of the first vote not read yet, as an earlier attempt left it.
  let position = (await ctx.invocation.storage.get<number>('position')) ?? 0;
  for (;;) {
    const tally = await ctx.db.query<{ choice: string; votes: number }>(
      'SELECT choice, count(*) AS votes FROM votes WHERE invocation = ? GROUP BY choice ORDER BY choice',
      [ctx.request.id],
    );
    if (tally.reduce((counted, row) => counted + row.votes, 0) === voters) return tally;
    const { voter, choice } = await votes.readAt(position);
    // One vote per voter: a vote sent again, or read again by a later attempt, inserts nothing.
    await ctx.db.execute('INSERT OR IGNORE INTO votes (invocation, voter, choice) VALUES (?, ?, ?)', [
      ctx.request.id,
      voter,
      choice,
    ]);
    ctx.invocation.storage.set('position', ++position);
  }
}
// #endregion

// #region cast
async function cast(ctx: restate.SessionContext, { invocationId, choice }: { invocationId: string; choice: string }) {
  // Resolves once Restate applied the send. A retry sends it again, which collect counts once.
  await ctx.invocation(invocationId).signal<Vote>('vote').resolve({ voter: ctx.key, choice });
}
// #endregion

// #region object
export const poll = restate.sessionObject({
  name: 'poll',
  schema: ['CREATE TABLE votes (invocation TEXT, voter TEXT, choice TEXT NOT NULL, PRIMARY KEY (invocation, voter))'],
  handlers: { collect },
});

export const voter = restate.sessionObject({ name: 'voter', handlers: { cast } });
// #endregion
