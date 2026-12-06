// What this package logs, through the SDK endpoint's logger (`setLogger`,
// by default the console at `RESTATE_LOGGING`'s level): one line for each
// thing an operator would otherwise not see (see endpoint.ts and handler.ts
// for the lines). The package adds no payload, header, key or SQL parameters
// to a line; an error's message is logged as it is.
import type * as restate from '@restatedev/restate-sdk';

/** The invocation a line is about. */
export interface Invocation {
  id: string;
  service: string;
  handler: string;
}

/** A line at `level`, about `invocation` if there is one. */
export type Log = (level: 'info' | 'warn' | 'error', message: string, invocation?: Invocation) => void;

/** Lines through `transport`, as the SDK's own system lines go, with the invocation as the SDK names one. */
export function logOf(transport: restate.LoggerTransport): Log {
  return (level, message, invocation) =>
    transport(
      {
        source: 'SYSTEM' as restate.LogSource,
        level: level as restate.RestateLogLevel,
        replaying: false,
        ...(invocation === undefined
          ? {}
          : {
              context: {
                invocationId: invocation.id,
                serviceName: invocation.service,
                handlerName: invocation.handler,
                invocationTarget: `${invocation.service}/${invocation.handler}`,
              },
            }),
      },
      `@restatedev/sessions: ${message}`,
    );
}

/** Logs nothing: for a caller that gives no logger (a test's). */
export const silent: Log = () => {};
