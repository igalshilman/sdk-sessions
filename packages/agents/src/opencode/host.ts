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
import type * as restate from '@restatedev/sessions';
import { Context, Effect, Exit, Layer, Logger, References, Scope } from 'effect';
import type { SqlClient } from 'effect/sql';
import { sqlClientLayer, unwrapTerminal } from './sql.ts';

const ENVIRONMENT_INSTRUCTION = 'core/environment';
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

const OpenCodeGlobal = Context.Service<
  Exclude<Layer.Services<typeof OpenCodeDatabase.layerFromClient>, SqlClient.SqlClient>,
  typeof NOWHERE
>('@opencode/Global');

const SILENT_LOGGER = Layer.merge(
  Logger.layer([], { mergeWithExisting: false }),
  Layer.succeed(References.MinimumLogLevel, 'Info'),
);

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
