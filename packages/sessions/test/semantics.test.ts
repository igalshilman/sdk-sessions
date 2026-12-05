// Rules of `docs/semantics.md` (section 2) decided by what this package
// declares or works out on its own, without the wire: the manifest a session
// object is discovered by, the heartbeat interval, when a database opens, and
// the SDK seams. What needs the wire is in packages/e2e/test/semantics.test.ts.
// A title names the rule it asserts as `[S-n]`; an assumption `[A-n]` marks a
// test of this repository's side of it.
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import * as restate from '@restatedev/sessions';
import { database, HEAD_KEY, manifestV6 } from '@restatedev/sessions/internal';
import * as sdk from '@restatedev/restate-sdk';
import { heartbeatMs } from '../src/driver.ts';
import { handlerEntry } from '../src/object.ts';
import { sqlAttempt } from './support.ts';

const rules = restate.sessionObject({
  name: 'Rules',
  schema: ['CREATE TABLE t (v TEXT)'],
  handlers: { add: async () => 'ok', timed: { handler: async () => 'ok', inactivityTimeout: { seconds: 9 } } },
  views: { read: async () => 'ok' },
});
const journaled = restate.object({ name: 'Journaled', handlers: { run: async () => 'ok' } });

/** The manifest an endpoint with `services` is discovered by. */
const manifestOf = (...services: object[]) => {
  let endpoint = sdk.endpoint();
  for (const s of services) endpoint = endpoint.bind(s as never);
  return manifestV6(endpoint as never, 'BIDI_STREAM') as {
    services: {
      name: string;
      ty: string;
      enableLazyState?: boolean;
      eagerStateKeysWhitelist?: string[];
      handlers: { name: string; ty: string; protocolFamily?: string }[];
    }[];
    explicitRecoveryProtocol?: unknown;
    minProtocolVersion?: number;
  };
};

describe('what a session object declares', () => {
  it('[S-4][A-1] a handler is registered as an exclusive handler of a virtual object, a view as a shared one, both on the explicit recovery protocol', () => {
    const manifest = manifestOf(rules, journaled);
    const service = manifest.services.find((s) => s.name === 'Rules')!;
    expect(service.ty).toBe('VIRTUAL_OBJECT');
    const kinds = Object.fromEntries(service.handlers.map((h) => [h.name, [h.ty, h.protocolFamily]]));
    expect(kinds).toEqual({
      add: ['EXCLUSIVE', 'EXPLICIT_RECOVERY'],
      timed: ['EXCLUSIVE', 'EXPLICIT_RECOVERY'],
      read: ['SHARED', 'EXPLICIT_RECOVERY'],
    });
    // The SDK's own objects stay on its protocol, whose range the manifest keeps.
    const other = manifest.services.find((s) => s.name === 'Journaled')!;
    expect(other.handlers.map((h) => h.protocolFamily)).toEqual([undefined]);
    expect(manifest.minProtocolVersion).toBeDefined();
  });

  it('[S-38] the manifest names the explicit recovery protocol’s range, and request/response is refused', () => {
    expect(manifestOf(rules).explicitRecoveryProtocol).toBeDefined();
    expect(() => manifestV6(sdk.endpoint().bind(rules) as never, 'REQUEST_RESPONSE')).toThrow(/bidirectional/);
  });

  it('[S-6][A-12] the object preloads the database head alone, and reads every other key lazily', () => {
    const service = manifestOf(rules).services[0]!;
    expect(service.enableLazyState).toBe(true);
    expect(service.eagerStateKeysWhitelist).toEqual([HEAD_KEY]);
  });
});

describe('the heartbeat interval', () => {
  const saved = process.env.RESTATE_SESSIONS_HEARTBEAT;
  afterEach(() => {
    if (saved === undefined) delete process.env.RESTATE_SESSIONS_HEARTBEAT;
    else process.env.RESTATE_SESSIONS_HEARTBEAT = saved;
  });

  it('[S-9][A-4] is a third of the handler’s inactivity timeout, else its object’s, else of a minute', () => {
    delete process.env.RESTATE_SESSIONS_HEARTBEAT;
    const timedObject = restate.sessionObject({
      name: 'TimedObject',
      handlers: { inherits: async () => 'ok', own: { handler: async () => 'ok', inactivityTimeout: { seconds: 9 } } },
      options: { inactivityTimeout: { seconds: 30 } },
    });
    expect(heartbeatMs(handlerEntry(rules, 'timed')?.inactivityTimeoutMs)).toBe(3_000);
    expect(heartbeatMs(handlerEntry(timedObject, 'own')?.inactivityTimeoutMs)).toBe(3_000);
    expect(heartbeatMs(handlerEntry(timedObject, 'inherits')?.inactivityTimeoutMs)).toBe(10_000);
    expect(heartbeatMs(handlerEntry(rules, 'add')?.inactivityTimeoutMs)).toBe(20_000);
  });

  it('[S-9] RESTATE_SESSIONS_HEARTBEAT overrides it when it is a positive number, and only then', () => {
    process.env.RESTATE_SESSIONS_HEARTBEAT = '750';
    expect(heartbeatMs(30_000)).toBe(750);
    for (const ignored of ['0', '-5', 'soon', '']) {
      process.env.RESTATE_SESSIONS_HEARTBEAT = ignored;
      expect(heartbeatMs(30_000)).toBe(10_000);
    }
  });
});

describe('when a database opens', () => {
  it('[S-7] an exclusive attempt opens its database as it starts; a view, and a database from database(), only on their first call', async () => {
    let reads = 0;
    const exclusive = sqlAttempt({ map: new Map(), onRequest: () => void reads++ });
    exclusive.openNow();
    await exclusive.end(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(reads).toBeGreaterThan(0);
    });

    reads = 0;
    const view = sqlAttempt({ map: new Map(), shared: true, onRequest: () => void reads++ });
    view.openNow();
    await view.end(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(reads).toBe(0);
    });

    reads = 0;
    const beside = sqlAttempt({ map: new Map(), onRequest: () => void reads++ });
    await beside.end(async () => {
      database(beside.db, 'unused');
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(reads).toBe(0);
    });
  });
});

describe('how a cancelled handler ends', () => {
  it('[S-22] once a cancellation was delivered, a handler that fails ends with a CancelledError, whatever it threw; one that returns answers', async () => {
    const failing = sqlAttempt({ map: new Map() });
    const failed = await failing
      .end(() =>
        failing.ctx.stoppable(async () => {
          failing.cancel(); // delivered to the open stoppable scope
          throw new restate.TerminalError('its own', { errorCode: 418 });
        }),
      )
      .catch((error: unknown) => error);
    expect(failed).toBeInstanceOf(restate.CancelledError);

    const returning = sqlAttempt({ map: new Map() });
    expect(await returning.end(() => returning.ctx.stoppable(async () => (returning.cancel(), 'answered')))).toBe(
      'answered',
    );

    // Owed, not delivered: the handler's own error stands.
    const owed = sqlAttempt({ map: new Map() });
    const own = await owed
      .end(async () => {
        owed.cancel();
        throw new restate.TerminalError('its own', { errorCode: 418 });
      })
      .catch((error: unknown) => error);
    expect(own).not.toBeInstanceOf(restate.CancelledError);
    expect((own as restate.TerminalError).code).toBe(418);
  });
});

describe('the SDK this package patches', () => {
  it('[A-36] @restatedev/restate-sdk is pinned and installed at 1.18.2, with the seams endpoint.ts patches and reads', () => {
    const own = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(own.dependencies['@restatedev/restate-sdk']).toBe('1.18.2');
    const require = createRequire(import.meta.url);
    const installed = JSON.parse(readFileSync(require.resolve('@restatedev/restate-sdk/package.json'), 'utf8')) as {
      version: string;
    };
    expect(installed.version).toBe('1.18.2');
    // `NodeEndpoint.prototype`, whose methods endpoint.ts wraps.
    const endpoint = sdk.endpoint() as unknown as { builder: Record<string, unknown> };
    const prototype = Object.getPrototypeOf(endpoint) as Record<string, unknown>;
    const methods = ['handler', 'http2Handler', 'http1Handler', 'listen'];
    expect(Object.fromEntries(methods.map((m) => [m, typeof prototype[m]]))).toEqual(
      Object.fromEntries(methods.map((m) => [m, 'function'])),
    );
    // `builder`'s fields, which endpoint.ts reads.
    expect(endpoint.builder.serviceDefinitions).toBeInstanceOf(Map);
    expect(Array.isArray(endpoint.builder.keySet)).toBe(true);
    expect('journalValueCodecProvider' in endpoint.builder).toBe(true);
    const bound = sdk
      .endpoint()
      .bind(rules)
      .withIdentityV1('publickeyv1_w7YHemBctH5Ck2nQRQ47iBBqhNHy4FV7t2Usbye2A6f') as never as {
      builder: { serviceDefinitions: Map<string, object>; keySet: string[]; build(): unknown };
    };
    expect(bound.builder.serviceDefinitions.get('Rules')).toBe(rules);
    expect(bound.builder.keySet).toHaveLength(1);
    expect(typeof bound.builder.build).toBe('function');
  });
});
