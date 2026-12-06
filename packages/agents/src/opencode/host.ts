import { Bus } from '@opencode/core/bus';
import { Config } from '@opencode/core/config';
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
// NUL paths ensure OpenCode's migration cannot import a local CLI auth.json.
const NOWHERE = {
  home: '\0',
  data: '\0',
  cache: '\0',
  config: '\0',
  state: '\0',
  tmp: '\0',
  bin: '\0',
  log: '\0',
  repos: '\0',
};
const SPAN_EVENTS = [
  'session.step.started',
  'session.step.ended',
  'session.step.failed',
  'session.retry.scheduled',
] as const;

const InTransaction = Context.Service<SqlClient.TransactionConnection, SqlClient.TransactionConnection.Service>(
  '@restatedev/agents/OpenCodeTransaction',
);

const OpenCodeGlobal = Context.Service<
  Exclude<Layer.Services<typeof OpenCodeDatabase.layerFromClient>, SqlClient.SqlClient>,
  typeof NOWHERE
>('@opencode/Global');

const SILENT_LOGGER = Layer.merge(
  Logger.layer([], { mergeWithExisting: false }),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

function sqlError(operation: string, cause: unknown): SqlError {
  return new SqlError({
    reason: new UnknownError({ cause, message: cause instanceof Error ? cause.message : String(cause), operation }),
  });
}

const runSql = <A>(fn: () => Promise<A>) => Effect.tryPromise({ try: fn, catch: (e) => sqlError('execute', e) });

function makeConnection(target: restate.DatabaseWriter): Connection {
  const query = (sql: string, params: readonly unknown[] = []) =>
    runSql(() => target.query(sql, params as restate.SqlValue[]));
  const values = (sql: string, params: readonly unknown[] = []) =>
    runSql(() => target.values(sql, params as restate.SqlValue[]));
  const execute: Connection['execute'] = (sql, params, transform) =>
    transform ? Effect.map(query(sql, params), transform) : query(sql, params);
  return {
    execute,
    executeRaw: query,
    executeValues: values,
    executeValuesUnprepared: values,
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

export function sqlClientLayer(db: restate.Database): Layer.Layer<SqlClient.SqlClient> {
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
  return OpenCodeDatabase.layerFromClient.pipe(
    Layer.provide(sqlClientLayer(db)),
    Layer.provide(Layer.succeed(OpenCodeGlobal, OpenCodeGlobal.of(NOWHERE))),
  );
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
    for (const sym of Object.getOwnPropertySymbols(at)) queue.push((at as Record<symbol, unknown>)[sym]);
    const rec = at as Record<string, unknown>;
    if (Array.isArray(rec.reasons)) queue.push(...rec.reasons);
    queue.push(rec.cause, rec.reason, rec.error, rec.defect);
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

function runEffect<A, E>(effect: Effect.Effect<A, E>, options?: { signal?: AbortSignal }): Promise<A> {
  return Effect.runPromise(effect, options).catch((err: unknown) => {
    throw unwrapTerminal(err) ?? err;
  });
}

function isDatabaseReplacement(replacement: object): boolean {
  const key = Object.getOwnPropertySymbols(replacement).find((s) => s.description === 'LayerNode.Replacement');
  return Boolean(key && (replacement as Record<symbol, { source: unknown }>)[key]?.source === OpenCodeDatabase.node);
}

/** Boot OpenCode's workerd profile on `db` through `createEmbeddedRoutes` + `ServerFetch.build`. */
export async function bootOpenCode(
  db: restate.Database,
  { config = {}, plugins = [], fetch }: BootOptions = {},
): Promise<BootedHost> {
  const alarm = { setAlarm: async () => {}, deleteAlarm: async () => {} };
  const profile = { storage: alarm as never, models: { fetch: false } };
  const requests = new AbortController();
  const baseFetch = fetch ?? globalThis.fetch;
  const abortable: typeof globalThis.fetch = (input, init) =>
    baseFetch(input, {
      ...init,
      signal: init?.signal ? AbortSignal.any([init.signal, requests.signal]) : requests.signal,
    });
  const routes = createEmbeddedRoutes(
    ServerWorkerd.serverOptions({ ...profile, config: { content: JSON.stringify(config) }, fetch: abortable }),
    [
      OpenCodeDatabase.node.replace(openCodeDatabaseLayer(db)),
      ...ServerWorkerd.replacements(profile).filter((r: object) => !isDatabaseReplacement(r)),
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
      ServerFetch.build(routes.pipe(Layer.provideMerge(SILENT_LOGGER))).pipe(Scope.provide(scope)),
    );
    const sdkPlugins = Context.get(services, SdkPlugins.Service);
    for (const plugin of plugins) await runEffect(sdkPlugins.register(fromPromise(plugin)));
    const restart = Context.get(services, SessionRestart.Service);
    return {
      session: Context.get(services, Session.Service),
      bus: Context.get(services, Bus.Service),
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

const modelSpanName = (model?: { readonly providerID?: string; readonly id?: string }) =>
  model?.id === undefined
    ? `model ${model?.providerID ?? 'unknown'}`
    : `model ${model.providerID ?? 'unknown'}/${model.id}`;

const isCancelled = (signal?: AbortSignal) =>
  Boolean(signal?.aborted && signal.reason instanceof restate.CancelledError);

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
    settle(failure !== undefined && failure.length > DETAIL_LIMIT ? `${failure.slice(0, DETAIL_LIMIT)}…` : failure);
  }

  #onEvent({ type, data }: SpanEvent) {
    const step = data?.assistantMessageID;
    if (step === undefined) return;
    if (type === 'session.step.started') {
      const reqKey = data?.sessionID !== undefined ? `request ${data.sessionID}` : undefined;
      const settle = reqKey !== undefined ? this.#open.get(reqKey) : undefined;
      if (reqKey !== undefined && settle !== undefined) {
        this.#open.delete(reqKey);
        this.#finish(`step ${step}`, 'not ended');
        this.#open.set(`step ${step}`, settle);
      } else {
        this.#start(`step ${step}`, modelSpanName(data?.model));
      }
      return;
    }
    const key = this.#open.has(`step ${step}`)
      ? `step ${step}`
      : data?.sessionID
        ? `request ${data.sessionID}`
        : undefined;
    if (key === undefined) return;
    if (type === 'session.step.ended') this.#finish(key);
    else if (type === 'session.step.failed' || type === 'session.retry.scheduled') {
      this.#finish(key, isCancelled(this.#signal) ? ABORTED : (data?.error?.message ?? 'failed'));
    }
  }

  async #setup(opencode: Parameters<Plugin.Plugin['setup']>[0]) {
    const hooks: { dispose: () => Promise<void> }[] = [];
    const register = [
      () =>
        opencode.session.hook('model.request', (made) => {
          if (made.kind === 'primary') this.#start(`request ${made.sessionID}`, modelSpanName(made.model));
        }),
      () => opencode.tool.hook('execute.before', (call) => this.#start(`call ${call.id}`, `tool ${call.tool}`)),
      () =>
        opencode.tool.hook('execute.after', (call) =>
          this.#finish(
            `call ${call.id}`,
            call.status === 'error'
              ? isCancelled(this.#signal)
                ? ABORTED
                : call.error.message || 'failed'
              : undefined,
          ),
        ),
    ];
    try {
      for (const reg of register) hooks.push(await reg());
    } catch (err) {
      for (const h of hooks) await h.dispose().catch(() => {});
      throw err;
    }
    const stop = new AbortController();
    const stream = opencode.event.subscribe({ types: [...SPAN_EVENTS], signal: stop.signal });
    const events = stream[Symbol.asyncIterator]();
    const loop = this.#drain(events);
    return async () => {
      stop.abort();
      await events.return?.()?.catch(() => {});
      await loop;
      for (const h of hooks) await h.dispose().catch(() => {});
    };
  }

  async #drain(events: AsyncIterator<SpanEvent>) {
    try {
      for (let next = await events.next(); !next.done; next = await events.next()) this.#onEvent(next.value);
    } catch {
      // Host closed or subscription aborted.
    }
  }

  plugin(): Plugin.Plugin {
    return { id: 'restate.spans', setup: (opencode) => this.#setup(opencode) };
  }

  close() {
    this.#closed = true;
    const reason = isCancelled(this.#signal)
      ? ABORTED
      : this.#ctx.request.attemptCompletedSignal.aborted
        ? undefined
        : 'not ended';
    if (reason !== undefined) for (const settle of this.#open.values()) settle(reason);
    this.#open.clear();
  }
}
