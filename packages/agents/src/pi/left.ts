// Aborts runs that another invocation left in pi's storage, before this
// invocation's own work. A run is left when its invocation was cancelled while
// no work held the stop signal (the attempt had ended, or it was between
// requests), or crashed while stopping. Restate considers that turn over, but
// `Harness.open` would dispatch its tasks again and ask the model for a message
// whose invocation ended. `Conversation.abort()` commits abort marks before its
// scheduler dispatches, so the run's tasks run their abort handlers, not their
// progress, and its inputs settle unanswered. The run of an earlier attempt of this invocation is kept:
// the retry resumes it.
//
// Which runs are this invocation's own is not in the request ids, which the
// caller chooses. Restate runs one handler per key at a time, so every other
// invocation that wrote pi on the key has ended. Once this check is done, pi's
// next writing commit records this invocation as the writer (storage.ts), and
// every run live from then on is its own. So a later attempt that finds itself
// recorded keeps every live run, and has nothing to record; one that finds
// another invocation, or none, aborts them: none of them is its own, as it has
// not written since its check.
import type { Harness } from '@earendil-works/pi-durable';
import type * as restate from '@restatedev/sessions';
import { lastWriter, recordWriter } from './storage.ts';

/** The chord context the Harness takes. */
type Context = Parameters<Harness['inspect']>[0];

/**
 * Aborts the runs of conversations that hold a live input with a request id,
 * unless this invocation is the one that last wrote pi's storage after this
 * check; otherwise records it as the writer of pi's next writing commit. Call it
 * before this invocation's work (a prompt, a compaction, a wait). An input
 * without a request id is not a prompt, and pi's internal writes are not runs:
 * both are left alone. `db` is the database pi's storage was opened on
 * (`openSqlKvStorage(db)`), by default `ctx.db`.
 */
export async function abortLeft(
  ctx: restate.SessionContext,
  harness: Harness,
  context: Context,
  db: restate.Database = ctx.db,
): Promise<void> {
  if ((await lastWriter(db)) === ctx.request.id) return;
  const { submissions } = await harness.inspect(context);
  const live = new Set(
    submissions.flatMap((s) => (s.type === 'input' && s.requestId !== undefined ? [s.conversationId] : [])),
  );
  const conversations = await Promise.all([...live].map((id) => harness.conversation(id, context)));
  // `abort()` resumes pi's scheduler, which dispatches in a later microtask, and queues its marks' commit before it
  // yields. So every abort is called before any is awaited: the scheduler's first dispatch comes after all the marks,
  // where one conversation's abort awaited alone would let it run another's tasks.
  await Promise.all(conversations.flatMap((conversation) => (conversation ? [conversation.abort(context)] : [])));
  recordWriter(db, ctx.request.id);
}
