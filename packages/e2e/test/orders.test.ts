// The README's orders example (packages/examples/basic/orders.ts), against a
// real Restate server: the file runs in a process of its own, as its top
// comment says, on a free port, and is registered. An order is placed and
// paid, with one call to stock and one to the courier, and its shipping is
// sent once; with FLAKY naming the key, the first attempt fails in the charge,
// the process is killed during the second one's, and the third attempt, in
// the process started again, finds the order recorded and the stock reserved,
// and returns.
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { attach, call, callees, outcomes, send, server, skip, until } from './restate.ts';

const EXAMPLES = fileURLToPath(new URL('../../examples/', import.meta.url));

/** A port no one listens on, now. */
async function freePort(): Promise<number> {
  const probe = createServer();
  await new Promise<void>((resolve) => probe.listen(0, resolve));
  const { port } = probe.address() as { port: number };
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

let port = 0;
let child: ChildProcess | undefined;
const output: string[] = [];

/**
 * Starts the example as a user does (`FLAKY=bob node basic/orders.ts`), on `port`. The server's inactivity timeout is
 * a few seconds, so the attempt's heartbeats come at a shorter interval than the default.
 */
function start() {
  child = spawn(process.execPath, ['basic/orders.ts'], {
    cwd: EXAMPLES,
    env: { ...process.env, PORT: String(port), FLAKY: 'bob', RESTATE_SESSIONS_HEARTBEAT: '500' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout!.on('data', (d) => output.push(String(d)));
  child.stderr!.on('data', (d) => output.push(String(d)));
}

async function stop() {
  const p = child;
  child = undefined;
  if (p === undefined || p.exitCode !== null) return;
  const exited = new Promise((resolve) => p.once('exit', resolve));
  p.kill('SIGKILL');
  await exited;
}

/** Registers the example's process, once it listens, as the container reaches this host. */
async function register() {
  if ('skip' in server) return;
  const { admin } = server;
  const failures: string[] = [];
  await until(
    "the example's registration",
    async () => {
      for (const host of ['host.containers.internal', 'host.docker.internal']) {
        const r = await fetch(`${admin}/deployments`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ uri: `http://${host}:${port}`, force: true }),
        }).catch((error: Error) => ({ ok: false, status: 0, text: async () => error.message }));
        if (r.ok) return true;
        failures.push(`${host}: ${r.status} ${await r.text()}`);
      }
      return false;
    },
    20_000,
  ).catch((error: Error) => {
    throw new Error(`${error.message}\n${failures.slice(-2).join('\n')}\n${output.join('')}`);
  });
}

/** How many payment requests the example's stand-in got for order `id`. */
const charges = (id: string) => {
  const file = join(tmpdir(), `charge-${id}`);
  return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
};

const ORDER = { sku: 'kettle', qty: 1 };
const placed: string[] = [];

describe.skipIf(skip)("the README's orders example, against a Restate server", () => {
  afterAll(async () => {
    await stop();
  });

  it('places and pays an order: one call to stock, one to the courier, and its shipping sent once', async () => {
    port = await freePort();
    start();
    await register();
    const id = await send('orders/alice/place', ORDER);
    placed.push(id);
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid' });
    expect(await call('orders/alice/list')).toMatchObject({
      status: 200,
      body: [{ sku: 'kettle', qty: 1, status: 'paid', charge: `ch_${id.slice(-6)}`, pickup: `pickup for ${id}` }],
    });
    const made = (await callees(id)).map((c) => c.target).toSorted();
    expect(made).toEqual(['courier/book', 'orders/alice/ship', 'stock/kettle/reserve']);
  });

  it('with FLAKY naming the key: a failed attempt and a killed one, then the third returns, the order recorded and reserved once', async () => {
    const id = await send('orders/bob/place', ORDER);
    placed.push(id);
    // The first request fails; the second hangs, and the process is killed during it.
    await until('the second payment request', () => charges(id) === 2);
    await stop();
    start();
    await register();
    expect(await attach(id)).toMatchObject({ status: 200, body: 'paid' });
    expect(charges(id)).toBeGreaterThanOrEqual(3);
    const ended = await outcomes(id);
    expect(ended.length).toBeGreaterThanOrEqual(3);
    expect(ended.at(-1)).toBe('returned');
    expect(await call('orders/bob/list')).toMatchObject({ status: 200, body: [{ sku: 'kettle', status: 'paid' }] });
    // Each attempt's keyed calls reached one invocation each; the shipping was sent by the commit, once.
    const made = (await callees(id)).map((c) => c.target).toSorted();
    expect(made).toEqual(['courier/book', 'orders/bob/ship', 'stock/kettle/reserve']);
  });

  it('ships each order once, 30 seconds after its payment', async () => {
    await until(
      'the orders shipped',
      async () => {
        const lists = [await call('orders/alice/list'), await call('orders/bob/list')];
        return lists.every((l) => (l.body as { status: string }[])[0]?.status === 'shipped');
      },
      50_000,
    );
    for (const id of placed) {
      const ship = (await callees(id)).filter((c) => c.target.endsWith('/ship'));
      expect(ship).toHaveLength(1);
      expect(ship[0]!.status).toBe('completed');
    }
  }, 60_000);
});
