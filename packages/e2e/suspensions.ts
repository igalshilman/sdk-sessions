// What Restate recorded of suspensions, for the suites against a Restate
// server. On the explicit recovery protocol an attempt names nothing it waits
// for: Restate suspends the invocation when a result of the attempt is
// outstanding (A-6), and records that as an attempt that ended `suspended`;
// the next attempt's start says what woke the invocation (`wake_up`, by a
// `result`, a `signal` or a `cancel`). Every suite ends by asking Restate
// whether it left an invocation suspended: one would wait for a result that
// nothing is left to send.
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

/** Fails if Restate at `admin` has an invocation suspended still; returns how many suspensions it recorded. */
export async function assertNoneLeftSuspended(admin: string): Promise<number> {
  const left = await rows<{ id: string; target: string }>(
    admin,
    `SELECT id, target FROM sys_invocation WHERE status = 'suspended'`,
  );
  assert.deepEqual(
    left.map((s) => `${s.target} ${s.id}`),
    [],
    'invocations left suspended: nothing is left to send what they wait for',
  );
  return (await suspensions(admin)).length;
}
