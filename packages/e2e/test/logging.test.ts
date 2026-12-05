// What `@restatedev/sessions` logs of an attempt against a real Restate
// server, through the endpoint's logger: a handler's retryable failure, with
// the invocation it belongs to, and never the input.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { call, invocationOf, serve, skip } from './restate.ts';

/** The package's lines: level, invocation id and message. */
const lines: { level: string; invocationId?: string; message: string }[] = [];
const logger: restate.LoggerTransport = (meta, message) => {
  const text = String(message);
  if (text.startsWith('@restatedev/sessions:')) {
    lines.push({ level: meta.level, invocationId: meta.context?.invocationId, message: text });
  }
};

const logged = restate.sessionObject({
  name: 'Logged',
  handlers: {
    /** Fails its first attempt, then answers. */
    flaky: async (ctx: restate.SessionContext, _secret: string) => {
      if (ctx.request.attempt === 1) throw new Error('boom');
      return ctx.request.attempt;
    },
  },
});

describe.skipIf(skip)('what the package logs of an attempt, against a Restate server', () => {
  let close: () => Promise<void>;
  beforeAll(async () => {
    ({ close } = await serve([logged], { logger }));
  });
  afterAll(async () => {
    await close?.();
  });

  it('an attempt that fails and is retried: one warning with its invocation and the error, without the input', async () => {
    expect((await call('Logged/a/flaky', 'input-sentinel')).body).toBe(2);
    const id = await invocationOf('Logged', 'a', 'flaky');
    expect(lines.filter((l) => l.invocationId === id)).toEqual([
      {
        level: 'warn',
        invocationId: id,
        message: '@restatedev/sessions: the handler failed, and Restate retries it: Error: boom',
      },
    ]);
    expect(JSON.stringify(lines)).not.toContain('input-sentinel');
  });
});
