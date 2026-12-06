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
// failed with the response's error (bounded) if it ends in one, or with the
// throw of a method that throws as it is called. It only observes: the
// request is made as without it, and nothing runs inside the span, so what pi
// does around the request is not nested under it. The caller gets the
// response's outcome one step after the span learns it (see `observed`).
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

/** The longest error a request's span carries, in characters (as `withPi.ask`'s). */
const DETAIL = 1000;

/** The span of a request: `model <provider>/<model id>`, from the model every `Models` method takes first. */
function spanName(args: unknown[]): string {
  const model = args[0] as { provider?: unknown; id?: unknown } | undefined;
  return `model ${String(model?.provider)}/${String(model?.id)}`;
}

/** `text`, cut to `DETAIL` characters. */
const bounded = (text: string) => (text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text);

/** The error a response ended in (`stopReason` `error` or `aborted`), bounded; none for any other value. */
function failureOf(response: unknown): string | undefined {
  const { stopReason, errorMessage } = (response ?? {}) as { stopReason?: unknown; errorMessage?: unknown };
  if (stopReason !== 'error' && stopReason !== 'aborted') return undefined;
  return bounded(typeof errorMessage === 'string' && errorMessage !== '' ? errorMessage : stopReason);
}

/** A rejection's error as a span shows it: its message, bounded. */
const shownError = (error: unknown) => new Error(bounded(error instanceof Error ? error.message : String(error)));

/**
 * Shows the request that settles with `response` as a span `name`: it ends when `response` settles, failed with the
 * error the response ended in or the rejection's message (bounded); or when `end` is called before `response` has
 * settled, failed with its text. Not awaited: the request goes on as without it.
 *
 * `response()` makes what the caller gets: a promise that settles as `response` does, one step after the span's
 * function has settled. The driver ends a span one step after its function settles (`AttemptDriver.inSpan` awaits it
 * once), so a span of the caller that awaits this promise ends after this one; and a rejection the caller leaves
 * unhandled is reported as it would be without the span (the span's own handlers are on `response`, not on this one).
 */
function observed<T>(
  ctx: restate.SessionContext,
  name: string,
  response: Promise<T>,
): { response: () => Promise<T>; end: (text: string) => void } {
  const settled = Promise.withResolvers<void>();
  response.then(
    (value) => {
      const failure = failureOf(value);
      return failure === undefined ? settled.resolve() : settled.reject(new Error(failure));
    },
    (error: unknown) => settled.reject(shownError(error)),
  );
  ctx.span(name, () => settled.promise).catch(() => undefined);
  return {
    // Its reaction on `response` comes after the span's, so it settles after `settled` does.
    response: () => response.then((value) => value),
    // A microtask later: a response already settled when `end` is called has its reaction queued first, and wins.
    end: (text) => queueMicrotask(() => settled.reject(new Error(text))),
  };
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
 * Keeps `stream` alive until `result` (its `result()`) settles (pi-ai ends an
 * aborted stream with an error event), the consumer stops iterating, or
 * `signal` aborts; `abandoned` is told which of the last two ended it first.
 */
function keptStream(
  alive: { release(): void },
  stream: AssistantMessageEventStream,
  result: Promise<unknown>,
  signal: AbortSignal,
  abandoned: (text: string) => void,
): AssistantMessageEventStream {
  const release = () => alive.release();
  const stop = (text: string) => {
    abandoned(text);
    release();
  };
  result.then(release, release);
  signal.addEventListener('abort', () => stop('aborted'), { once: true });
  if (signal.aborted) stop('aborted');
  const iterate = stream[Symbol.asyncIterator].bind(stream);
  // A consumer that stops iterating (a `break`, a throw) abandons the stream.
  stream[Symbol.asyncIterator] = () => {
    const iterator = iterate();
    return {
      next: (...args) => iterator.next(...args),
      return: (value) => {
        stop('abandoned');
        return iterator.return?.(value) ?? Promise.resolve({ done: true as const, value });
      },
      throw: async (error) => {
        stop('abandoned');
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
            // A span that ends with the throw, as a request method's does (its throw rejects `ctx.stoppable`); its
            // function throws at once, so the driver ends it before the throw reaches the caller.
            ctx
              .span(spanName(args), () => {
                throw shownError(error);
              })
              .catch(() => undefined);
            throw error;
          }
          const result = stream.result();
          const shown = observed(ctx, spanName(args), result);
          // The caller's promise is made when it first asks: one nobody asks for is not left unhandled.
          let asked: Promise<unknown> | undefined;
          stream.result = () => (asked ??= shown.response()) as ReturnType<AssistantMessageEventStream['result']>;
          return keptStream(alive, stream, result, signal, shown.end);
        };
      }
      if (REQUESTS.has(property)) {
        const request = STOPPING.has(property)
          ? (args: unknown[]) => ctx.working(() => method(...args) as Promise<unknown>)
          : (args: unknown[]) => ctx.stoppable((signal) => method(...withSignal(args, signal)) as Promise<unknown>);
        return (...args: unknown[]) => observed(ctx, spanName(args), request(args)).response();
      }
      return method;
    },
  });
}
