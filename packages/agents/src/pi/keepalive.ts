// Wraps pi's model registry (`Harness.open({ models })`) so that each request
// runs in a `ctx.stoppable` scope and gets the stop signal beside pi's own.
// pi-durable makes every model request through this registry (`streamSimple`,
// `fetchDeferred`, `completeSimple`), so the wrapper covers all of them without
// patching pi-durable. A request the signal aborts ends as aborted. pi-durable
// retries only a response that ended in an error, and commits an aborted one
// as the run's failure.
//
// Each request is also a span of the invocation (`ctx.span`), named
// `model <provider>/<model id>`, from the request until its response ends,
// failed with the response's error (bounded) if it ends in one. It only
// observes: the request is made as without it, and nothing runs inside the
// span, so what pi does around the request is not nested under it.
import type { Models } from '@earendil-works/pi-ai';
import type { AssistantMessageEventStream } from '@earendil-works/pi-ai';
import type * as restate from '@restatedev/sessions';
import { openScope } from '@restatedev/sessions/internal';

/** Every `Models` method takes its options third. */
const OPTIONS = 2;

function withSignal(args: unknown[], signal: AbortSignal): unknown[] {
  const options = args[OPTIONS] as { signal?: AbortSignal } | undefined;
  const given = options?.signal;
  const copy = [...args];
  copy[OPTIONS] = { ...options, signal: given ? AbortSignal.any([given, signal]) : signal };
  return copy;
}

/** The longest provider's error a failed request's span carries, in characters (as `withPi.ask`'s). */
const DETAIL = 1000;

/** The span of a request: `model <provider>/<model id>`, from the model every `Models` method takes first. */
function spanName(args: unknown[]): string {
  const model = args[0] as { provider?: unknown; id?: unknown } | undefined;
  return `model ${String(model?.provider)}/${String(model?.id)}`;
}

/** The error a response ended in (`stopReason` `error` or `aborted`), bounded; none for any other value. */
function failureOf(response: unknown): string | undefined {
  const { stopReason, errorMessage } = (response ?? {}) as { stopReason?: unknown; errorMessage?: unknown };
  if (stopReason !== 'error' && stopReason !== 'aborted') return undefined;
  const text = typeof errorMessage === 'string' && errorMessage !== '' ? errorMessage : stopReason;
  return text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text;
}

/**
 * Show the request that settles with `response` as a span `name`, ended when it settles: failed with its error if it
 * rejects or its response ended in one. Not awaited: the request goes on as without it.
 */
function observed(ctx: restate.SessionContext, name: string, response: Promise<unknown>): void {
  ctx
    .span(name, async () => {
      const failure = failureOf(await response);
      if (failure !== undefined) throw new Error(failure);
    })
    .catch(() => undefined);
}

/** The request is open from the call until the stream ends. */
const STREAMS = new Set<PropertyKey>(['stream', 'streamSimple', 'streamDeferred']);

/** The request is open until the promise settles. */
const REQUESTS = new Set<PropertyKey>([
  'complete',
  'completeSimple',
  'fetchDeferred',
  'cancelDeferred',
  'generateImages',
  'classify',
]);

/**
 * Requests pi-durable makes while it stops a run: `cancelDeferred` cancels the
 * provider's job after a cancellation. The stop signal has already aborted by
 * then, so these run in `ctx.working`, without it, with the caller's options.
 */
const STOPPING = new Set<PropertyKey>(['cancelDeferred']);

/**
 * Keeps `stream` alive until `result()` settles (pi-ai ends an aborted stream
 * with an error event), the consumer stops iterating, or `signal` aborts.
 */
function keptStream(
  alive: { release(): void },
  stream: AssistantMessageEventStream,
  signal: AbortSignal,
): AssistantMessageEventStream {
  const release = () => alive.release();
  stream.result().then(release, release);
  signal.addEventListener('abort', release, { once: true });
  if (signal.aborted) release();
  const iterate = stream[Symbol.asyncIterator].bind(stream);
  // A consumer that stops iterating (a `break`, a throw) abandons the stream.
  stream[Symbol.asyncIterator] = () => {
    const iterator = iterate();
    return {
      next: (...args) => iterator.next(...args),
      return: (value) => {
        release();
        return iterator.return?.(value) ?? Promise.resolve({ done: true as const, value });
      },
      throw: async (error) => {
        release();
        if (iterator.throw) return iterator.throw(error);
        throw error;
      },
    };
  };
  return stream;
}

/**
 * Wraps `models` so that each request keeps the attempt of `ctx` alive while
 * it is open and is aborted by the stop signal (except `STOPPING`).
 */
export function keptModels<M extends Models>(ctx: restate.SessionContext, models: M): M {
  return new Proxy(models, {
    get(target, property) {
      const member: unknown = Reflect.get(target, property, target);
      if (typeof member !== 'function') return member;
      const method = member.bind(target) as (...args: unknown[]) => unknown;
      if (STREAMS.has(property)) {
        return (...args: unknown[]) => {
          const alive = openScope(ctx);
          const kept = withSignal(args, alive.signal);
          const signal = (kept[OPTIONS] as { signal: AbortSignal }).signal;
          let stream: AssistantMessageEventStream;
          try {
            stream = method(...kept) as AssistantMessageEventStream;
          } catch (error) {
            alive.release();
            throw error;
          }
          observed(ctx, spanName(args), stream.result());
          return keptStream(alive, stream, signal);
        };
      }
      if (REQUESTS.has(property)) {
        const request = STOPPING.has(property)
          ? (args: unknown[]) => ctx.working(() => method(...args) as Promise<unknown>)
          : (args: unknown[]) => ctx.stoppable((signal) => method(...withSignal(args, signal)) as Promise<unknown>);
        return (...args: unknown[]) => {
          const response = request(args);
          observed(ctx, spanName(args), response);
          return response;
        };
      }
      return method;
    },
  });
}
