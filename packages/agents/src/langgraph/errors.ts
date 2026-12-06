// Errors of a LangGraph run that a retry would meet again, as terminal errors:
// LangGraph's own (the Python SDK's restate/agents/langgraph/_errors.py has the
// same three), and a request a provider refused as it would refuse it again.
import * as restate from '@restatedev/sessions';
import { ContextOverflowError } from '@langchain/core/errors';
import { EmptyInputError, GraphRecursionError, InvalidUpdateError } from '@langchain/langgraph';

/** The longest error message a span or a terminal error carries, in characters (as pi's spans). */
const DETAIL = 1000;

/** The error's message, bounded. */
export function bounded(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text;
}

/** The client error statuses that say "try again later": timeout, conflict, too early, too many requests. */
const LATER = new Set([408, 409, 425, 429]);

/**
 * The HTTP status an error carries, read where LangChain's own retry reads it (`AsyncCaller`'s
 * `defaultFailedAttemptHandler`): `response.status`, else `status`, else `statusCode`, a number.
 */
function statusOf(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined;
  const { response, status, statusCode } = error as {
    response?: { status?: unknown };
    status?: unknown;
    statusCode?: unknown;
  };
  for (const found of [response?.status, status, statusCode]) if (typeof found === 'number') return found;
  return undefined;
}

/** Whether `status` refuses the request itself: a 4xx, but those that say "try again later". */
const refused = (status: number | undefined) =>
  status !== undefined && status >= 400 && status < 500 && !LATER.has(status);

/**
 * The terminal error for a graph run that failed with `error`, if a retry
 * cannot help:
 *
 * - `GraphRecursionError`: the run exceeded its `recursionLimit` (a model that
 *   keeps calling tools, say). Each retry would run on with a fresh limit and
 *   call the model again.
 * - `InvalidUpdateError`: a step's update does not fit the state (two nodes
 *   writing a single-value field in one step, say). A retry makes the same
 *   update.
 * - `EmptyInputError`: the run had no input.
 * - An error with an HTTP status of 4xx but 408, 409, 425 and 429: the
 *   request itself was refused (a bad request, a wrong key, a model that does
 *   not exist), and the retry would make it again. Provider SDKs put the
 *   status on their errors (`status`), and LangChain's model classes pass them
 *   on. The four statuses left out say "try again later", as a 5xx does; an
 *   error without a status (a network error, a timeout) is retryable too.
 * - LangChain's `ContextOverflowError`: the request does not fit the model's
 *   context window, and the thread only grows. (`ChatOpenAI` throws it for
 *   such a 400, the status on its `cause`.)
 *
 * The terminal error's message carries the error's, bounded to 1000
 * characters for the last two.
 */
export function terminalOf(error: unknown): restate.TerminalError | undefined {
  let why: string;
  if (error instanceof GraphRecursionError) why = `the graph stopped at its recursion limit: ${error.message}`;
  else if (error instanceof InvalidUpdateError) why = `the graph made an invalid state update: ${error.message}`;
  else if (error instanceof EmptyInputError) why = `the graph got no input: ${error.message}`;
  else if (ContextOverflowError.isInstance(error))
    why = `the request does not fit the model's context window: ${bounded(error)}`;
  else if (refused(statusOf(error))) why = `the request was refused (${statusOf(error)}): ${bounded(error)}`;
  else return undefined;
  return new restate.TerminalError(why);
}
