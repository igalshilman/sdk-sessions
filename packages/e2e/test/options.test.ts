// A session object's SDK options at work against a real Restate server,
// set on the object or as the endpoint's default service options rather than
// on each handler: `serde`, `asTerminalError`, `explicitCancellation` and
// `hooks` (`packages/sessions/test/options.test.ts` compares their
// resolution with the SDK's).
import { setTimeout as sleep } from 'node:timers/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { goAway } from '@restatedev/sessions/internal';
import {
  admin,
  attach,
  gate,
  held,
  isWaiting,
  open,
  resolveAwakeable,
  send,
  serve,
  server,
  skip,
  until,
} from './restate.ts';

/** An error the object's `asTerminalError` maps to a TerminalError of code 422. */
class Mapped extends Error {}

/** What the object's hook saw, in order: `before <id>`, `after <id>`, or `failed <id>: <error>`. */
const hooked: string[] = [];
const hook: restate.HooksProvider = ({ request }) => ({
  interceptor: {
    handler: async (next) => {
      hooked.push(`before ${request.id}`);
      try {
        await next();
        hooked.push(`after ${request.id}`);
      } catch (error) {
        hooked.push(`failed ${request.id}: ${(error as Error).message}`);
        throw error;
      }
    },
  },
});

/** Keys whose handler reached the point where the test acts. */
const ready = new Set<string>();
/** Keys whose stop signal aborted. */
const stopped = new Set<string>();

const optioned = restate.sessionObject({
  name: 'Optioned',
  options: {
    serde: restate.serde.binary,
    asTerminalError: (error: unknown) =>
      error instanceof Mapped ? new restate.TerminalError('mapped', { errorCode: 422 }) : undefined,
    explicitCancellation: true,
    hooks: [hook],
  },
  handlers: {
    /** Its input as it came, and the bytes back. */
    echo: async (_ctx: restate.SessionContext, bytes: Uint8Array) => bytes.toReversed(),
    /** Throws what the object's `asTerminalError` maps, on every attempt. Its input is JSON, as `send` sends it. */
    fails: {
      input: restate.serde.json,
      handler: async (ctx: restate.SessionContext) => {
        ready.add(`fails ${ctx.request.attempt}`);
        throw new Mapped('raw');
      },
    },
    /** Waits outside Restate on a gate the test holds, then answers. */
    waits: {
      input: restate.serde.json,
      handler: async (ctx: restate.SessionContext) => {
        await gate(`waits/${ctx.key}`);
        return Uint8Array.of(ctx.request.attempt);
      },
    },
    /** A call held through a cancellation, then its answer. */
    held: {
      input: restate.serde.json,
      handler: async (ctx: restate.SessionContext) => {
        const pending = ctx.rpc<string>({ service: 'OptionedSlow', key: ctx.key, handler: 'wait', input: null });
        await ctx.stoppable(async (signal) => {
          ready.add(ctx.key);
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
          stopped.add(ctx.key);
        });
        return new TextEncoder().encode(await pending);
      },
    },
  },
});

/** Its `serde` from the endpoint's default service options alone. */
const defaulted = restate.sessionObject({
  name: 'Defaulted',
  handlers: { echo: async (_ctx: restate.SessionContext, bytes: Uint8Array) => bytes.toReversed() },
});

const optionedSlow = restate.object({
  name: 'OptionedSlow',
  handlers: {
    wait: async (ctx: restate.ObjectContext) => {
      const { id, promise } = ctx.awakeable<string>();
      held.set(`OptionedSlow/${ctx.key}`, id);
      return promise;
    },
  },
});

/** A call through the ingress with `bytes` as its body, and the bytes of its answer. */
async function callBytes(path: string, bytes: Uint8Array): Promise<{ status: number; bytes: number[] }> {
  if ('skip' in server) throw new Error(server.skip);
  const r = await fetch(`${server.ingress}/${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/octet-stream' },
    body: bytes,
  });
  return { status: r.status, bytes: [...new Uint8Array(await r.arrayBuffer())] };
}

/** What invocation `id` ended with, or `undefined` if it has not ended within `ms`. */
async function attachWithin(id: string, ms: number) {
  return Promise.race([attach(id), sleep(ms).then(() => undefined)]);
}

describe.skipIf(skip)("a session object's options, against a Restate server", () => {
  const closing: (() => Promise<void>)[] = [];
  beforeAll(async () => {
    closing.push((await serve([optioned, optionedSlow])).close);
    closing.push((await serve([defaulted], { defaults: { serde: restate.serde.binary } })).close);
  });
  afterAll(async () => {
    for (const close of closing) await close();
  });

  it("[S-4] the object's serde decodes the input and encodes the output, as discovery declares", async () => {
    expect(await callBytes('Optioned/a/echo', Uint8Array.of(1, 2, 3))).toEqual({ status: 200, bytes: [3, 2, 1] });
  });

  it("[S-4] the endpoint's default serde does, for an object that sets none", async () => {
    expect(await callBytes('Defaulted/a/echo', Uint8Array.of(4, 5))).toEqual({ status: 200, bytes: [5, 4] });
  });

  it("[S-33] the object's asTerminalError ends the invocation with the TerminalError it maps to, on the first attempt", async () => {
    const id = await send('Optioned/b/fails');
    const ended = await attachWithin(id, 10_000);
    expect(ended).toMatchObject({ status: 422 });
    expect(ended?.text).toContain('mapped');
    expect([...ready].filter((r) => r.startsWith('fails'))).toEqual(['fails 1']);
  });

  it("[S-17] with the object's explicitCancellation a call held through a cancellation answers the handler", async () => {
    const id = await send('Optioned/c/held');
    await until('the held call and the stoppable scope', () => held.has('OptionedSlow/c') && ready.has('c'));
    await admin(id, 'cancel');
    await until('the stop signal', () => stopped.has('c'));
    await resolveAwakeable(held.get('OptionedSlow/c')!, 'answered');
    const ended = await attachWithin(id, 10_000);
    expect(ended?.status).toBe(200);
  });

  it("[S-4] the object's hooks wrap each attempt: the handler interceptor runs around the function", async () => {
    hooked.length = 0;
    expect((await callBytes('Optioned/d/echo', Uint8Array.of(9))).status).toBe(200);
    expect(hooked).toHaveLength(2);
    expect(hooked[0]).toMatch(/^before inv_/);
    expect(hooked[1]).toBe(hooked[0]!.replace('before', 'after'));
  });

  it("[S-4] a hook's handler interceptor and its next() reject with what ended the attempt, while the function runs on", async () => {
    hooked.length = 0;
    const id = await send('Optioned/e/waits');
    await until('the function waiting on its gate', () => isWaiting('waits/e'));
    // What a SIGTERM does: the attempt ends with a shutdown, and its function has not returned.
    expect(goAway()).toBe(1);
    await until('the hook', () => hooked.some((line) => line.startsWith('failed')));
    expect(hooked[0]).toBe(`before ${id}`);
    const failures = hooked.filter((line) => line.startsWith('failed'));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(new RegExp(`^failed ${id}: Restate shut the attempt down`));
    open('waits/e');
    expect((await attach(id)).status).toBe(200);
  });
});
