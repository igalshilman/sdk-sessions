// The driver of an attempt (`src/driver.ts`) over a VM of the test's: which
// waits a cancellation rejects or refuses, the heartbeat interval as the
// attempt starts, what a timer can hold, when an attempt Restate shut down
// counts as one nothing kept alive, and a handler's `ctx.invocation` over it.
// The VM here makes handles and hands back the notifications the test queues;
// everything on the wire is in packages/e2e/test.
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as restate from '@restatedev/sessions';
import { contextOf, type AttemptHost } from '@restatedev/sessions/internal';
import { AttemptDriver, heartbeatMs, MAX_TIMER_MS } from '../src/driver.ts';
import { Vm, type VmNotification } from '../src/vm.ts';
import { memoryDatabase } from './support.ts';

/** A VM that records the actions made, numbers their handles, and returns the notifications queued. */
class TestVm {
  readonly made: string[] = [];
  readonly handles = new Map<string, number>();
  readonly queued: VmNotification[] = [];
  beats = 0;
  #next = 2; // 1 is the cancel signal's handle

  #make(what: string): number {
    this.made.push(what);
    const handle = this.#next++;
    this.handles.set(what, handle);
    return handle;
  }

  /** Restate closed the input, the process shut the attempt down, or its end was written. */
  closed = false;

  cancelHandle = () => 1;
  takeOutput = () => Buffer.alloc(0);
  shouldCloseOutput = () => false;
  takeAborted = (): number[] => [];
  takeNotification = () => this.queued.shift() ?? null;
  isCancelled = () => false;
  state = () => (this.closed ? 'closed' : 'running');
  notifyInputClosed = () => void (this.closed = true);
  shutdown = () => void (this.closed = true);
  endSuccess = () => void (this.closed = true);
  notifyError = () => void (this.closed = true);
  endStateWaits = () => {};
  clearScheduler = () => {};
  heartbeat = () => void this.beats++;
  getState = (_scope: string, key: string) => this.#make(`get ${key}`);
  getStateKeys = () => this.#make('keys');
  clearState = (_scope: string, key: string) => void this.made.push(`clear ${key}`);
  setState = (_scope: string, key: string, bytes: Uint8Array) =>
    void this.made.push(`set ${key} ${Buffer.from(bytes).toString()}`);
  signalRead = (name: string, index: number) => this.#make(`signal ${name}#${index}`);
  signalSend = (
    id: string,
    name: string,
    bytes: Uint8Array | null,
    failure: { code: number; message: string } | null,
  ) =>
    this.#make(
      `send ${id} ${name} ${failure === null ? Buffer.from(bytes!).toString() : `${failure.code} ${failure.message}`}`,
    );
  call = (target: { handler: string }) => ({
    invocationId: this.#make(`id ${target.handler}`),
    result: this.#make(`call ${target.handler}`),
  });

  /** Restate cancels the invocation: the cancel signal's notification. */
  cancel(): void {
    this.queued.push({ handle: 1, kind: 'void' });
  }

  /** The result of the action `what` made. */
  answer(what: string, notification: Record<string, unknown> & { kind: VmNotification['kind'] }): void {
    this.queued.push({ ...notification, handle: this.handles.get(what)! } as VmNotification);
  }
}

const attemptOn = (vm: TestVm, inactivityTimeoutMs?: number) =>
  new AttemptDriver(vm as unknown as Vm, () => {}, { service: 'S', handler: 'h', inactivityTimeoutMs });

/** Let the driver tick: it takes the notifications queued. */
const tick = async (driver: AttemptDriver) => {
  driver.scheduleTick();
  await new Promise((resolve) => setImmediate(resolve));
};

const outcome = (promise: Promise<unknown>) =>
  promise.then(
    (value) => ({ value }),
    (error: unknown) => ({ error: (error as Error).name }),
  );

describe('which waits a cancellation takes', () => {
  it('[S-18][S-20] a cancellation rejects a signal read that waits, and leaves an invocation-state read, a key listing and a signal send waiting', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    const signal = outcome(driver.signalRead('go', 0));
    const read = outcome(driver.stateGet('k'));
    const keys = outcome(driver.stateKeys());
    const sent = outcome(driver.signalSend('inv_1', 'go', Buffer.from('1')));
    vm.cancel();
    await tick(driver);
    expect(await signal).toEqual({ error: 'CancelledError' });
    // The rejected signal read was the delivery.
    expect(driver.stop.cancelled).toBe(true);
    vm.answer('get k', { kind: 'success', bytes: Buffer.from('v') });
    vm.answer('keys', { kind: 'stateKeys', keys: ['k'] });
    vm.answer('send inv_1 go 1', { kind: 'void' });
    await tick(driver);
    expect(await read).toEqual({ value: Buffer.from('v') });
    expect(await keys).toEqual({ value: ['k'] });
    expect(await sent).toEqual({ value: undefined });
  });

  it('[S-19][S-20] an owed cancellation refuses a signal read before it is made, and not an invocation-state read or a signal send, which leave it owed', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    vm.cancel();
    await tick(driver);
    // Nothing waited, and no stoppable scope is open: owed.
    expect(driver.stop.cancelled).toBe(false);
    const read = outcome(driver.stateGet('k'));
    const sent = outcome(driver.signalSend('inv_1', 'go', Buffer.from('1')));
    expect(vm.made).toEqual(['get k', 'send inv_1 go 1']);
    expect(driver.stop.cancelled).toBe(false);
    vm.answer('get k', { kind: 'success', bytes: Buffer.from('v') });
    vm.answer('send inv_1 go 1', { kind: 'void' });
    await tick(driver);
    expect(await read).toEqual({ value: Buffer.from('v') });
    expect(await sent).toEqual({ value: undefined });
    await expect(driver.signalRead('go', 0)).rejects.toBeInstanceOf(restate.CancelledError);
    expect(vm.made).toEqual(['get k', 'send inv_1 go 1']);
    expect(driver.stop.cancelled).toBe(true);
  });
});

const unused = () => {
  throw new Error('not in this test');
};

it("[S-41][S-42][S-43] a handler's ctx.invocation over the driver: storage and signals in JSON whatever the handler's serde, a key never set read as null, a signal read anew at every call, one with nothing as undefined, a failure as its TerminalError; a send resolves once applied, a string rejection a TerminalError of code 500", async () => {
  const vm = new TestVm();
  const driver = attemptOn(vm);
  const request = {} as restate.SessionRequest;
  const host: AttemptHost = {
    key: 'k',
    request,
    stop: driver.stop,
    driver,
    call: unused,
    send: unused,
    cancel: unused,
  };
  // A handler whose serde is not JSON.
  const { invocation } = contextOf(host, memoryDatabase(), { serde: restate.serde.binary });
  const { storage } = invocation;
  storage.set('next', 3);
  storage.set('order', { sku: 'a', qty: 2 });
  storage.clear('old');
  const [next, order, none] = [storage.get<number>('next'), storage.get('order'), storage.get('none')];
  const keys = storage.keys();
  const approvals = invocation.signal<string>('approval');
  const [first, empty, failed] = [0, 1, 2].map((i) => approvals.readAt(i));
  const target = invocation('inv_1').signal('approval');
  const sends = [
    target.resolve({ ok: true }),
    target.reject('no'),
    target.reject(new restate.TerminalError('denied', { errorCode: 403 })),
  ];
  vm.answer('get next', { kind: 'success', bytes: Buffer.from('3') });
  vm.answer('get order', { kind: 'success', bytes: Buffer.from('{"sku":"a","qty":2}') });
  vm.answer('get none', { kind: 'void' });
  vm.answer('keys', { kind: 'stateKeys', keys: ['next', 'order'] });
  vm.answer('signal approval#0', { kind: 'success', bytes: Buffer.from('"yes"') });
  vm.answer('signal approval#1', { kind: 'void' });
  vm.answer('signal approval#2', { kind: 'failure', failure: { code: 403, message: 'no', metadata: [] } });
  for (const sent of ['{"ok":true}', '500 no', '403 denied'])
    vm.answer(`send inv_1 approval ${sent}`, { kind: 'void' });
  await tick(driver);
  expect(await Promise.all(sends)).toEqual([undefined, undefined, undefined]);
  expect(await next).toBe(3);
  expect(await order).toEqual({ sku: 'a', qty: 2 });
  expect(await none).toBeNull();
  expect(await keys).toEqual(['next', 'order']);
  expect(await first).toBe('yes');
  expect(await empty).toBeUndefined();
  await expect(failed).rejects.toMatchObject({ name: 'TerminalError', code: 403, message: 'no' });
  // The receiver keeps nothing: the same index again is a read of its own.
  void approvals.readAt(0);
  expect(vm.made).toEqual([
    'set next 3',
    'set order {"sku":"a","qty":2}',
    'clear old',
    'get next',
    'get order',
    'get none',
    'keys',
    'signal approval#0',
    'signal approval#1',
    'signal approval#2',
    'send inv_1 approval {"ok":true}',
    'send inv_1 approval 500 no',
    'send inv_1 approval 403 denied',
    'signal approval#0',
  ]);
});

describe('the heartbeat interval', () => {
  const saved = process.env.RESTATE_SESSIONS_HEARTBEAT;
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    if (saved === undefined) delete process.env.RESTATE_SESSIONS_HEARTBEAT;
    else process.env.RESTATE_SESSIONS_HEARTBEAT = saved;
  });

  it('[S-9] is worked out once, when the attempt starts', async () => {
    vi.useFakeTimers();
    process.env.RESTATE_SESSIONS_HEARTBEAT = '1000';
    const vm = new TestVm();
    const driver = attemptOn(vm);
    process.env.RESTATE_SESSIONS_HEARTBEAT = '50';
    const scope = driver.stop.open();
    await vi.advanceTimersByTimeAsync(999);
    expect(vm.beats).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(vm.beats).toBe(1);
    scope.release();
  });

  it('[S-9] is never longer than a timer holds, whatever the inactivity timeout or RESTATE_SESSIONS_HEARTBEAT', () => {
    delete process.env.RESTATE_SESSIONS_HEARTBEAT;
    expect(heartbeatMs(100 * 24 * 3600 * 1000)).toBe(MAX_TIMER_MS);
    process.env.RESTATE_SESSIONS_HEARTBEAT = String(2 ** 40);
    expect(heartbeatMs(30_000)).toBe(MAX_TIMER_MS);
    // The timer an attempt arms with such an interval holds it.
    delete process.env.RESTATE_SESSIONS_HEARTBEAT;
    const armed: number[] = [];
    const real = globalThis.setTimeout;
    vi.spyOn(globalThis, 'setTimeout').mockImplementation((fn, ms) => {
      armed.push(ms ?? 0);
      return real(fn, ms);
    });
    const driver = attemptOn(new TestVm(), 100 * 24 * 3600 * 1000);
    const scope = driver.stop.open();
    scope.release();
    expect(armed.length).toBeGreaterThan(0);
    expect(Math.max(...armed)).toBeLessThanOrEqual(MAX_TIMER_MS);
  });
});

/** Restate closes the request body, and the driver ticks. */
const shutDown = async (vm: TestVm, driver: AttemptDriver) => {
  driver.notifyInputClosed();
  await tick(driver);
  expect(driver.over?.name).toBe('AttemptShutDown');
  expect(vm.closed).toBe(true);
};

describe('an attempt Restate shut down with nothing keeping it alive', () => {
  it('[S-40] counts when no scope is open, no database call waits, and no result is outstanding; a call already answered is not', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    const answered = driver.call({ service: 'S', handler: 'quick', input: new Uint8Array() });
    vm.answer('id quick', { kind: 'invocationId', id: 'inv_1' });
    vm.answer('call quick', { kind: 'success', bytes: Buffer.from('"ok"') });
    await tick(driver);
    await answered.result;
    // A scope that closed before the shutdown counts no more.
    await driver.stop.working(async () => {});
    await shutDown(vm, driver);
    expect(driver.endedUnkept).toBe(true);
  });

  it('[S-40] does not count with a call outstanding, awaited or not: Restate suspends the invocation on it', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    void driver.call({ service: 'S', handler: 'slow', input: new Uint8Array() }).result.catch(() => {});
    await shutDown(vm, driver);
    expect(driver.endedUnkept).toBe(false);
  });

  it('[S-40] does not count with a signal read outstanding', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    void driver.signalRead('go', 0).catch(() => {});
    await shutDown(vm, driver);
    expect(driver.endedUnkept).toBe(false);
  });

  it('[S-40] does not count while a scope counts, or a database call waits (the keep-alive)', async () => {
    for (const keep of ['scope', 'database'] as const) {
      const vm = new TestVm();
      const driver = attemptOn(vm);
      const held = Promise.withResolvers<void>();
      const kept =
        keep === 'scope' ? driver.stop.working(() => held.promise) : driver.stop.keepAlive(() => held.promise);
      await shutDown(vm, driver);
      expect(driver.endedUnkept).toBe(false);
      held.resolve();
      await kept;
    }
  });

  it('[S-40] does not count when the process ends the attempt (goAway), even with the body closed in the same turn', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    // The close is delivered, and the end runs in goAway's own tick, before the close's.
    driver.notifyInputClosed();
    driver.goAway();
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(driver.endedUnkept).toBe(false);
  });

  it('[S-40] does not count when the VM failed the attempt as the body closed', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    vm.takeNotification = () => {
      throw new Error('protocol violation');
    };
    driver.notifyInputClosed();
    await tick(driver);
    expect(driver.over?.name).toBe('AttemptFailed');
    expect(driver.endedUnkept).toBe(false);
  });

  it('[S-40] does not count when the VM closed without Restate closing the body', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    vm.closed = true;
    await tick(driver);
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(driver.endedUnkept).toBe(false);
  });

  it("[S-40] does not count after the attempt's end was written: a value, or a retryable failure", async () => {
    for (const end of ['value', 'failure'] as const) {
      const vm = new TestVm();
      const driver = attemptOn(vm);
      if (end === 'value') driver.endSuccess(new Uint8Array());
      else driver.fail('boom');
      // Restate closes the body before the tick that ends the attempt runs.
      driver.notifyInputClosed();
      await tick(driver);
      expect(driver.over).toBeDefined();
      expect(driver.endedUnkept).toBe(false);
    }
  });

  it('[S-40] does not count once the attempt knew of a cancellation', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    vm.cancel();
    await tick(driver);
    await shutDown(vm, driver);
    expect(driver.endedUnkept).toBe(false);
  });
});

// The same on shared-core's VM, fed the protocol's bytes as Restate sends them.

/** `n` as a protobuf varint. */
const varint = (n: number): number[] => {
  const out: number[] = [];
  for (; n > 0x7f; n >>>= 7) out.push((n & 0x7f) | 0x80);
  out.push(n);
  return out;
};
const bytesField = (no: number, value: Uint8Array | number[]) => [
  ...varint((no << 3) | 2),
  ...varint(value.length),
  ...value,
];
const uintField = (no: number, value: number) => [...varint(no << 3), ...varint(value)];

/** A message of the explicit recovery protocol: its 8-byte header (type, flags, length), then its body. */
function frame(type: number, body: number[]): Uint8Array {
  const out = Buffer.alloc(8 + body.length);
  out.writeUInt16BE(type, 0);
  out.writeUInt32BE(body.length, 4);
  out.set(body, 8);
  return out;
}

const utf8 = (text: string) => [...Buffer.from(text)];
/** StartMessage (0x0000): an invocation's first attempt, on key `k`, with the input `{}`. */
const START = frame(0x0000, [
  ...bytesField(
    1,
    Array.from({ length: 16 }, (_, i) => i + 1),
  ),
  ...bytesField(2, utf8('inv_1aZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ')),
  ...bytesField(3, utf8('k')),
  ...bytesField(5, bytesField(1, utf8('{}'))),
  ...uintField(16, 1),
  ...uintField(17, 1),
]);
/** SignalNotificationMessage (0x8001) of the built-in signal CANCEL (1). */
const CANCEL = frame(0x8001, uintField(2, 1));

/** A driver over a new VM of shared-core's, with the invocation started. */
async function startedOnSharedCore(): Promise<AttemptDriver> {
  const vm = new Vm([{ key: 'content-type', value: 'application/vnd.restate.invocation.explicitrecovery.v1' }]);
  const driver = new AttemptDriver(vm, () => {}, { service: 'S', handler: 'h' });
  vm.setScheduler(() => driver.scheduleTick());
  driver.notifyInput(START);
  await tick(driver);
  expect(driver.isReadyToExecute()).toBe(true);
  return driver;
}

describe("an attempt Restate shut down with nothing keeping it alive, on shared-core's VM", () => {
  it('[S-40] counts when Restate closes the body with nothing outstanding', async () => {
    const driver = await startedOnSharedCore();
    driver.notifyInputClosed();
    await tick(driver);
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(driver.endedUnkept).toBe(true);
  });

  it('[S-40] does not count when the cancel signal was taken before the body closed', async () => {
    const driver = await startedOnSharedCore();
    driver.notifyInput(CANCEL);
    await tick(driver);
    driver.notifyInputClosed();
    await tick(driver);
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(driver.endedUnkept).toBe(false);
  });

  it('[S-40] does not count when the cancel signal arrived and the body closed before a tick took it', async () => {
    const driver = await startedOnSharedCore();
    driver.notifyInput(CANCEL);
    driver.notifyInputClosed();
    await tick(driver);
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(driver.endedUnkept).toBe(false);
  });
});
