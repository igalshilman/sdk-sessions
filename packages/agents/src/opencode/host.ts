import { Config } from '@opencode/core/config';
import { Bus } from '@opencode/core/bus';
import { Database as OpenCodeDatabase } from '@opencode/core/database/database';
import { InstructionDiscovery } from '@opencode/core/instruction-discovery';
import { InstructionBuiltIns } from '@opencode/core/instructions/builtins';
import { fromPromise } from '@opencode/core/plugin/promise';
import { SdkPlugins } from '@opencode/core/plugin/sdk';
import { Session } from '@opencode/core/session';
import { SessionRestart } from '@opencode/core/session/execution/restart';
import type { Plugin } from '@opencode/plugin';
import { ServerFetch } from '@opencode/server/fetch';
import { createEmbeddedRoutes } from '@opencode/server/routes';
import { ServerWorkerd } from '@opencode/server/workerd';
import * as restate from '@restatedev/sessions';
import { Context, Effect, Exit, Layer, Logger, Option, References, Scope } from 'effect';
import { Reactivity } from 'effect/reactivity';
import { SqlClient, Statement } from 'effect/sql';
import type { Connection } from 'effect/sql/SqlConnection';
import { SqlError, UnknownError } from 'effect/sql/SqlError';

const ENVIRONMENT_INSTRUCTION = 'core/environment';
const DETAIL_LIMIT = 1000;
const ABORTED = 'aborted';

const InTransaction = Context.Service<SqlClient.TransactionConnection, SqlClient.TransactionConnection.Service>(
  '@restatedev/agents/OpenCodeTransaction',
);

const OpenCodeGlobal = Context.Service<
  Exclude<Layer.Services<typeof OpenCodeDatabase.layerFromClient>, SqlClient.SqlClient>,
  Record<'home' | 'data' | 'cache' | 'config' | 'state' | 'tmp' | 'bin' | 'log' | 'repos', string>
>('@opencode/Global');

function sqlError(operation: string, cause: unknown): SqlError {
  return new SqlError({
    reason: new UnknownError({
      cause,
      message: cause instanceof Error ? cause.message : String(cause),
      operation,
    }),
  });
}

function makeConnection(target: restate.DatabaseWriter): Connection {
  const run = (sql: string, params: readonly unknown[] = []) =>
    Effect.tryPromise({
      try: () => target.query(sql, params as restate.SqlValue[]),
      catch: (cause) => sqlError('execute', cause),
    });
  const runValues = (sql: string, params: readonly unknown[] = []) =>
    Effect.tryPromise({
      try: () => target.values(sql, params as restate.SqlValue[]),
      catch: (cause) => sqlError('execute', cause),
    });
  const execute: Connection['execute'] = (sql, params, transformRows) =>
    transformRows ? Effect.map(run(sql, params), transformRows) : run(sql, params);
  return {
    execute,
    executeRaw: run,
    executeValues: runValues,
    executeValuesUnprepared: runValues,
    executeUnprepared: execute,
    executeStream: () => {
      throw new Error('executeStream is not supported');
    },
  };
}

function runTransaction<A, E, R>(
  db: restate.Database,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | SqlError, R> {
  return Effect.withFiber<A, E | SqlError, R>((fiber) => {
    if (Option.isSome(Context.getOption(fiber.context, InTransaction))) {
      return Effect.fail(sqlError('transaction', new Error('nested transactions are not supported')));
    }
    return Effect.callback<A, E | SqlError, R>((resume) => {
      const rollback = new Error('rollback');
      let interrupted = false;
      let resumed = false;
      const ended: Promise<void> = db.transaction(
        (tx) =>
          new Promise<void>((resolve, reject) => {
            if (interrupted) return reject(rollback);
            const inner = Effect.provideContext(
              effect,
              Context.add(fiber.context, InTransaction, [makeConnection(tx), 0]),
            );
            resumed = true;
            resume(
              Effect.onExit(inner, (exit) => {
                if (Exit.isSuccess(exit)) {
                  resolve();
                  return Effect.void;
                }
                reject(rollback);
                return Effect.promise(() => settled);
              }).pipe(
                Effect.flatMap((value) =>
                  Effect.as(Effect.tryPromise({ try: () => ended, catch: (e) => sqlError('commit', e) }), value),
                ),
              ),
            );
          }),
      );
      const settled = ended.catch((cause: unknown) => {
        if (!resumed && cause !== rollback) resume(Effect.fail(sqlError('transaction', cause)));
      });
      return Effect.suspend(() => {
        interrupted = true;
        return Effect.promise(() => settled);
      });
    });
  });
}

function sqlClientLayer(db: restate.Database): Layer.Layer<SqlClient.SqlClient> {
  const make = Effect.gen(function* () {
    const client = yield* SqlClient.make({
      acquirer: Effect.succeed(makeConnection(db)),
      compiler: Statement.makeCompilerSqlite(),
      driver: 'sqlite-restate',
      spanAttributes: [['db.system.name', 'sqlite']],
      transactionService: InTransaction,
    });
    return Object.assign(client, {
      withTransaction: <A, E, R>(effect: Effect.Effect<A, E, R>) => runTransaction(db, effect),
      transactionStatements: false,
    });
  });
  return Layer.effect(SqlClient.SqlClient, make).pipe(Layer.provide(Reactivity.layer));
}

function openCodeDatabaseLayer(db: restate.Database) {
  // NUL paths ensure OpenCode's migration cannot import a local CLI auth.json.
  const nowhere = '\0';
  const dirs = Layer.succeed(
    OpenCodeGlobal,
    OpenCodeGlobal.of({
      home: nowhere,
      data: nowhere,
      cache: nowhere,
      config: nowhere,
      state: nowhere,
      tmp: nowhere,
      bin: nowhere,
      log: nowhere,
      repos: nowhere,
    }),
  );
  return OpenCodeDatabase.layerFromClient.pipe(Layer.provide(sqlClientLayer(db)), Layer.provide(dirs));
}

function sourceOf(replacement: ReturnType<typeof ServerWorkerd.replacements>[number]): unknown {
  const key = Object.getOwnPropertySymbols(replacement).find((s) => s.description === 'LayerNode.Replacement');
  return key && (replacement as unknown as Record<symbol, { source: unknown }>)[key]?.source;
}

function discoveryOff(config: Record<string, unknown>) {
  return [
    Config.node.replace(
      Config.configured({ project: false, global: false, system: false, content: JSON.stringify(config) }),
    ),
    InstructionDiscovery.node.replace(InstructionDiscovery.configured({ project: false, global: false })),
    InstructionBuiltIns.node.replace(
      InstructionBuiltIns.node.mapLayer((layer) =>
        Layer.effect(
          InstructionBuiltIns.Service,
          Effect.map(InstructionBuiltIns.Service, (inner: InstructionBuiltIns.Interface) =>
            InstructionBuiltIns.Service.of({
              load: (input) =>
                Effect.map(inner.load(input), (sources) => sources.filter((s) => s.key !== ENVIRONMENT_INSTRUCTION)),
            }),
          ),
        ).pipe(Layer.provide(layer)),
      ),
    ),
  ];
}

/** Walk Effect / SqlError wrappers so deterministic database `TerminalError`s keep their kind. */
export function unwrapTerminal(error: unknown): restate.TerminalError | undefined {
  const seen = new Set<unknown>();
  const queue: unknown[] = [error];
  while (queue.length > 0 && seen.size < 32) {
    const at = queue.shift();
    if (at === undefined || at === null || seen.has(at)) continue;
    seen.add(at);
    if (at instanceof restate.TerminalError) return at;
    if (typeof at !== 'object') continue;
    for (const sym of Object.getOwnPropertySymbols(at)) {
      queue.push((at as Record<symbol, unknown>)[sym]);
    }
    const obj = at as {
      cause?: unknown;
      reason?: unknown;
      error?: unknown;
      defect?: unknown;
      reasons?: unknown;
    };
    if (Array.isArray(obj.reasons)) queue.push(...obj.reasons);
    queue.push(obj.cause, obj.reason, obj.error, obj.defect);
  }
  return undefined;
}

export interface BootOptions {
  config?: Record<string, unknown>;
  plugins?: Plugin.Plugin[];
  fetch?: typeof globalThis.fetch;
}

export interface BootedHost {
  session: Session.Interface;
  bus: Bus.Interface;
  sweep: () => Promise<void>;
  run: <A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }) => Promise<A>;
  close: () => Promise<void>;
}

const silentLogger = Layer.merge(
  Logger.layer([], { mergeWithExisting: false }),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

function runEffect<A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }): Promise<A> {
  return Effect.runPromise(effect, options).catch((err: unknown) => {
    throw unwrapTerminal(err) ?? err;
  });
}

/** Boot OpenCode's workerd profile on `db` through `createEmbeddedRoutes` + `ServerFetch.build`. */
export async function bootOpenCode(
  db: restate.Database,
  { config = {}, plugins = [], fetch }: BootOptions = {},
): Promise<BootedHost> {
  const alarm = { setAlarm: async () => {}, deleteAlarm: async () => {} };
  const profile = { storage: alarm as never, models: { fetch: false } };
  const rest = ServerWorkerd.replacements(profile).filter(
    (r: Parameters<typeof sourceOf>[0]) => sourceOf(r) !== OpenCodeDatabase.node,
  );
  const requests = new AbortController();
  const baseFetch = fetch ?? ((input, init) => globalThis.fetch(input, init));
  const abortable: typeof globalThis.fetch = (input, init) =>
    baseFetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, requests.signal]) : requests.signal,
    });
  const routes = createEmbeddedRoutes(
    ServerWorkerd.serverOptions({ ...profile, config: { content: JSON.stringify(config) }, fetch: abortable }),
    [
      OpenCodeDatabase.node.replace(openCodeDatabaseLayer(db)),
      ...rest,
      SessionRestart.node.replace(
        SessionRestart.node.mapLayer(() => SessionRestart.layer({ maxAttempts: Infinity }) as never),
      ),
      ...discoveryOff(config),
    ],
  );
  const scope = Scope.makeUnsafe();
  const close = async () => {
    // Interrupt fibers before aborting HTTP requests so none treats the abort as a retryable error.
    try {
      await Effect.runPromise(Scope.close(scope, Exit.void));
    } finally {
      requests.abort(new Error('the OpenCode host closed'));
    }
  };
  try {
    type HostServices = Context.Context<SdkPlugins.Service | Session.Service | Bus.Service | SessionRestart.Service>;
    const services = await runEffect<HostServices, unknown>(
      ServerFetch.build(routes.pipe(Layer.provideMerge(silentLogger))).pipe(Scope.provide(scope)),
    );
    const sdkPlugins = Context.get(services, SdkPlugins.Service);
    for (const plugin of plugins) {
      await runEffect(sdkPlugins.register(fromPromise(plugin)));
    }
    const session = Context.get(services, Session.Service);
    const bus = Context.get(services, Bus.Service);
    const restart = Context.get(services, SessionRestart.Service);
    return {
      session,
      bus,
      sweep: () => runEffect(restart.resumeSuspendedSessions),
      run: runEffect,
      close,
    };
  } catch (err) {
    await close().catch(() => {});
    throw err;
  }
}

interface SpanEvent {
  readonly type: string;
  readonly data?: {
    readonly sessionID?: string;
    readonly assistantMessageID?: string;
    readonly model?: { readonly providerID?: string; readonly id?: string };
    readonly error?: { readonly message?: string };
  };
}

const SPAN_EVENT_TYPES = [
  'session.step.started',
  'session.step.ended',
  'session.step.failed',
  'session.retry.scheduled',
] as const;

function boundText(text: string): string {
  return text.length > DETAIL_LIMIT ? `${text.slice(0, DETAIL_LIMIT)}…` : text;
}

function modelSpanName(model: { readonly providerID?: string; readonly id?: string } | undefined): string {
  const { providerID = 'unknown', id } = model ?? {};
  return id === undefined ? `model ${providerID}` : `model ${providerID}/${id}`;
}

function isCancelled(signal: AbortSignal | undefined): boolean {
  return Boolean(signal?.aborted && signal.reason instanceof restate.CancelledError);
}

/** Observes OpenCode hooks and events to record `model <provider>/<id>` and `tool <name>` spans. */
export class SpanTracker {
  readonly #ctx: restate.SessionContext;
  readonly #signal: AbortSignal | undefined;
  readonly #open = new Map<string, (failure?: string) => void>();
  #closed = false;

  constructor(ctx: restate.SessionContext, signal?: AbortSignal) {
    this.#ctx = ctx;
    this.#signal = signal;
  }

  #start(key: string, name: string) {
    if (this.#closed || this.#open.has(key)) return;
    const settled = Promise.withResolvers<void>();
    this.#open.set(key, (failure) => (failure === undefined ? settled.resolve() : settled.reject(new Error(failure))));
    this.#ctx.span(name, () => settled.promise).catch(() => undefined);
  }

  #finish(key: string, failure?: string) {
    const settle = this.#open.get(key);
    if (settle === undefined) return;
    this.#open.delete(key);
    settle(failure === undefined ? undefined : boundText(failure));
  }

  #finishStep(sessionID: string | undefined, step: string, failure?: string) {
    if (this.#open.has(`step ${step}`)) this.#finish(`step ${step}`, failure);
    else if (sessionID !== undefined) this.#finish(`request ${sessionID}`, failure);
  }

  #tie(sessionID: string, step: string): boolean {
    const settle = this.#open.get(`request ${sessionID}`);
    if (settle === undefined) return false;
    this.#open.delete(`request ${sessionID}`);
    this.#finish(`step ${step}`, 'not ended');
    this.#open.set(`step ${step}`, settle);
    return true;
  }

  #onEvent(event: SpanEvent) {
    const { type, data } = event;
    const step = data?.assistantMessageID;
    if (step === undefined) return;
    if (type === 'session.step.started') {
      if (data?.sessionID === undefined || !this.#tie(data.sessionID, step)) {
        this.#start(`step ${step}`, modelSpanName(data?.model));
      }
      return;
    }
    if (type === 'session.step.ended') {
      this.#finishStep(data?.sessionID, step);
      return;
    }
    if (type === 'session.step.failed' || type === 'session.retry.scheduled') {
      const failure = isCancelled(this.#signal) ? ABORTED : (data?.error?.message ?? 'failed');
      this.#finishStep(data?.sessionID, step, failure);
    }
  }

  plugin(): Plugin.Plugin {
    return {
      id: 'restate.spans',
      setup: async (opencode) => {
        const hooks: { dispose: () => Promise<void> }[] = [];
        try {
          hooks.push(
            await opencode.session.hook('model.request', (made) => {
              if (made.kind === 'primary') this.#start(`request ${made.sessionID}`, modelSpanName(made.model));
            }),
          );
          hooks.push(
            await opencode.tool.hook('execute.before', (call) => this.#start(`call ${call.id}`, `tool ${call.tool}`)),
          );
          hooks.push(
            await opencode.tool.hook('execute.after', (call) => {
              const failure =
                call.status === 'error'
                  ? isCancelled(this.#signal)
                    ? ABORTED
                    : call.error.message || 'failed'
                  : undefined;
              this.#finish(`call ${call.id}`, failure);
            }),
          );
        } catch (err) {
          for (const h of hooks) await h.dispose().catch(() => {});
          throw err;
        }
        const stop = new AbortController();
        const stream = opencode.event.subscribe({ types: [...SPAN_EVENT_TYPES], signal: stop.signal });
        const events = stream[Symbol.asyncIterator]();
        const loop = (async () => {
          try {
            for (let next = await events.next(); !next.done; next = await events.next()) {
              this.#onEvent(next.value);
            }
          } catch {
            // Host closed or subscription aborted.
          }
        })();
        return async () => {
          stop.abort();
          await events.return?.()?.catch(() => {});
          await loop;
          for (const h of hooks) await h.dispose().catch(() => {});
        };
      },
    };
  }

  close() {
    this.#closed = true;
    if (isCancelled(this.#signal)) {
      for (const settle of this.#open.values()) settle(ABORTED);
      this.#open.clear();
      return;
    }
    if (this.#ctx.request.attemptCompletedSignal.aborted) {
      // Attempt ended: leave spans without an end in this attempt's record.
      this.#open.clear();
      return;
    }
    for (const settle of this.#open.values()) settle('not ended');
    this.#open.clear();
  }
}
