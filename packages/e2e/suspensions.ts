// What Restate recorded of suspensions, for the suites against a Restate
// server. On the explicit recovery protocol an attempt names nothing it waits
// for: Restate suspends the invocation when a result of the attempt is
// outstanding (A-6), and records that as an attempt that ended `suspended`;
// the next attempt's start says what woke the invocation (`wake_up`, by a
// `result`, a `signal` or a `cancel`). So there is no suspension on the cancel
// signal alone to look for. What each suite asks at its end instead is whether
// an invocation of one of its session objects is left suspended, which would
// wait for a result nothing is left to send, or left otherwise unfinished
// (`sessionObjectsLeft`). Journaled services are not asked: their sleeps and
// calls are journaled, and some outlive a suite on purpose.
import assert from 'node:assert/strict';

/** A suspension: an attempt of invocation `id` that ended suspended, and what woke the invocation after it, if anything has. */
export interface Suspension {
  id: string;
  target: string;
  attempt: number;
  wokenBy: string | undefined;
}

async function rows<T>(admin: string, query: string): Promise<T[]> {
  const r = await fetch(`${admin}/query`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query }),
  });
  if (!r.ok) throw new Error(`query: ${r.status} ${await r.text()}`);
  return ((await r.json()) as { rows: T[] }).rows;
}

/** The suspensions Restate at `admin` recorded, in order per invocation. */
export async function suspensions(admin: string): Promise<Suspension[]> {
  const events = await rows<{ id: string; target: string; event_json: string }>(
    admin,
    `SELECT e.id, i.target, e.event_json FROM sys_journal_events e JOIN sys_invocation i ON i.id = e.id WHERE e.event_type IN ('AttemptEnded', 'AttemptStarted') ORDER BY e.id, e.lsn`,
  );
  const found: Suspension[] = [];
  const open = new Map<string, Suspension>();
  for (const { id, target, event_json } of events) {
    const event = JSON.parse(event_json) as {
      ty: string;
      attempt: number;
      outcome?: { kind: string };
      cause?: { kind: string; woken_by?: { kind: string } };
    };
    if (event.ty === 'AttemptEnded' && event.outcome?.kind === 'suspended') {
      const suspension: Suspension = { id, target, attempt: event.attempt, wokenBy: undefined };
      found.push(suspension);
      open.set(id, suspension);
    } else if (event.ty === 'AttemptStarted' && open.has(id)) {
      open.get(id)!.wokenBy = event.cause?.woken_by?.kind ?? event.cause?.kind;
      open.delete(id);
    }
  }
  return found;
}

/** An invocation that has not completed: its id, `Service/key/handler` and status. */
export interface Left {
  id: string;
  target: string;
  status: string;
}

/**
 * Fails if Restate at `admin` holds an invocation of one of the session objects `services` that has not completed
 * (`suspended`, `running`, `backing-off`, `ready`, …), but those `expected` keeps out, which a suite leaves on
 * purpose. Each is given until `ms` to complete, as a call that outlives the turn it served does, or a suspended
 * invocation whose result is on its way.
 * Only named columns are read: `SELECT *` fails on a suspended session object's row.
 */
export async function assertSessionObjectsDone(
  admin: string,
  services: string[],
  { ms = 30_000, expected = () => false }: { ms?: number; expected?: (left: Left) => boolean } = {},
): Promise<void> {
  const names = services.map((s) => `'${s.replaceAll("'", "''")}'`).join(', ');
  const query = `SELECT id, target, status FROM sys_invocation WHERE target_service_name IN (${names}) AND status <> 'completed' ORDER BY created_at`;
  const deadline = Date.now() + ms;
  let left: Left[];
  for (;;) {
    left = (await rows<Left>(admin, query)).filter((l) => !expected(l));
    if (left.length === 0 || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  assert.deepEqual(
    left.map((l) => `${l.target} ${l.id} ${l.status}`),
    [],
    `invocations of ${services.join(', ')} left unfinished`,
  );
}
