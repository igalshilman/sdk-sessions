// The driver of an attempt (`src/driver.ts`) over a VM of the test's: which
// waits a cancellation rejects or refuses, the heartbeat interval as the
// attempt starts, what a timer can hold, and when an attempt Restate shut down
// counts as one nothing kept alive. The VM here makes handles and
// hands back the notifications the test queues; everything on the wire is in
// packages/e2e/test.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CancelledError } from '@restatedev/restate-sdk';
import { AttemptDriver, heartbeatMs, MAX_TIMER_MS } from '../src/driver.ts';
import type { Vm, VmNotification } from '../src/vm.ts';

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
  signalRead = (name: string) => this.#make(`signal ${name}`);
  flush = () => this.#make('flush');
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
  it('[S-18][S-20] a cancellation rejects a signal read that waits, and leaves an invocation-state read, a key listing and a flush waiting', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    const signal = outcome(driver.signalRead('go', 0));
    const read = outcome(driver.stateGet('invocation', 'k'));
    const keys = outcome(driver.stateKeys('invocation'));
    const flushed = outcome(driver.flushActions());
    vm.cancel();
    await tick(driver);
    expect(await signal).toEqual({ error: 'CancelledError' });
    // The rejected signal read was the delivery.
    expect(driver.stop.cancelled).toBe(true);
    vm.answer('get k', { kind: 'success', bytes: Buffer.from('v') });
    vm.answer('keys', { kind: 'stateKeys', keys: ['k'] });
    vm.answer('flush', { kind: 'void' });
    await tick(driver);
    expect(await read).toEqual({ value: Buffer.from('v') });
    expect(await keys).toEqual({ value: ['k'] });
    expect(await flushed).toEqual({ value: undefined });
  });

  it('[S-19][S-20] an owed cancellation refuses a signal read before it is made, and not an invocation-state read or a flush, which leave it owed', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    vm.cancel();
    await tick(driver);
    // Nothing waited, and no stoppable scope is open: owed.
    expect(driver.stop.cancelled).toBe(false);
    const read = outcome(driver.stateGet('invocation', 'k'));
    const flushed = outcome(driver.flushActions());
    expect(vm.made).toEqual(['get k', 'flush']);
    expect(driver.stop.cancelled).toBe(false);
    vm.answer('get k', { kind: 'success', bytes: Buffer.from('v') });
    vm.answer('flush', { kind: 'void' });
    await tick(driver);
    expect(await read).toEqual({ value: Buffer.from('v') });
    expect(await flushed).toEqual({ value: undefined });
    await expect(driver.signalRead('go', 0)).rejects.toBeInstanceOf(CancelledError);
    expect(vm.made).toEqual(['get k', 'flush']);
    expect(driver.stop.cancelled).toBe(true);
  });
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

describe('an attempt Restate shut down with nothing keeping it alive', () => {
  /** Restate closes the request body, and the driver ticks. */
  const shutDown = async (vm: TestVm, driver: AttemptDriver) => {
    driver.notifyInputClosed();
    await tick(driver);
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(vm.closed).toBe(true);
  };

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

  it('[S-40] does not count when the process ends the attempt (goAway)', async () => {
    const vm = new TestVm();
    const driver = attemptOn(vm);
    driver.goAway();
    expect(driver.over?.name).toBe('AttemptShutDown');
    expect(driver.endedUnkept).toBe(false);
  });

  it("[S-40] does not count after the attempt's end was written: a value, or a retryable failure", async () => {
    for (const end of ['value', 'failure'] as const) {
      const vm = new TestVm();
      const driver = attemptOn(vm);
      if (end === 'value') driver.endSuccess(new Uint8Array());
      else driver.fail('boom');
      await tick(driver);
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
