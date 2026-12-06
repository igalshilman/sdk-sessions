// Errors of a LangGraph run that a retry would meet again, as terminal errors:
// LangGraph's own (the Python SDK's restate/agents/langgraph/_errors.py has the
// same three), and a model request the provider refused as it would refuse it
// again.
import * as restate from '@restatedev/sessions';
import { ContextOverflowError } from '@langchain/core/errors';
import { EmptyInputError, GraphRecursionError, InvalidUpdateError } from '@langchain/langgraph';

/** The longest error message a span carries, in characters (as pi's spans). */
const DETAIL = 1000;

/** The error's message, bounded. */
export function bounded(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text;
}

/** The client error statuses that say "try again later": timeout, conflict, too early, too many requests. */
const LATER = new Set([408, 409, 425, 429]);

/** How `KeepRunAlive` marks an error a model request failed with (a non-enumerable property, as LangChain's marks). */
const MODEL_REQUEST = Symbol.for('restate.agents.langgraph.modelRequestError');

/**
 * Mark `error` as the error a model request of the run failed with: `KeepRunAlive.handleLLMError` does, for each
 * chat model's or model's run that fails. Only an object can be marked.
 */
export function markModelRequestError(error: unknown): void {
  if (typeof error !== 'object' || error === null) return;
  try {
    Object.defineProperty(error, MODEL_REQUEST, { value: true, configurable: true });
  } catch {
    // A frozen error stays unmarked, and so retryable.
  }
}

const marked = (error: object) => Object.getOwnPropertyDescriptor(error, MODEL_REQUEST)?.value === true;

/** `error` and the errors of its `cause` chain, in order: at most eight, each once. */
function causes(error: unknown): object[] {
  const chain: object[] = [];
  for (let at = error; chain.length < 8 && typeof at === 'object' && at !== null && !chain.includes(at);) {
    chain.push(at);
    at = (at as { cause?: unknown }).cause;
  }
  return chain;
}

/**
 * The HTTP status an error carries: where LangChain's own retry reads it (`AsyncCaller`'s
 * `defaultFailedAttemptHandler`: `response.status`, else `status`, else `statusCode`), else where the AWS SDK v3
 * puts it (`$metadata.httpStatusCode` of a `ServiceException`), a number.
 */
function statusOf(error: object): number | undefined {
  const { response, status, statusCode, $metadata } = error as {
    response?: { status?: unknown };
    status?: unknown;
    statusCode?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  for (const found of [response?.status, status, statusCode, $metadata?.httpStatusCode]) {
    if (typeof found === 'number') return found;
  }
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
 * - The refusal of a model request: an error a model request of the run
 *   failed with (marked by `KeepRunAlive`, so only in a run with it in its
 *   callbacks), or one whose `cause` chain reaches such an error, that carries
 *   an HTTP status of 4xx but 408, 409, 425 and 429 (on it or along its
 *   causes: a bad request, a wrong key, a model that does not exist), or is
 *   LangChain's `ContextOverflowError`. The retry would make the same request.
 *   The four statuses left out say "try again later", as a 5xx does; an error
 *   without a status (a network error, a timeout) is retryable too. A node's
 *   or a tool's own error is not a model request's, whatever its status.
 *
 * The terminal error of a refusal says only that the model request was
 * refused, and with which status: the provider's message, which may echo what
 * the request carried, is where the model request's span ends. A
 * `TerminalError` is none of these: it passes through as it is.
 */
export function terminalOf(error: unknown): restate.TerminalError | undefined {
  if (error instanceof restate.TerminalError) return undefined;
  if (error instanceof GraphRecursionError) {
    return new restate.TerminalError(`the graph stopped at its recursion limit: ${error.message}`);
  }
  if (error instanceof InvalidUpdateError) {
    return new restate.TerminalError(`the graph made an invalid state update: ${error.message}`);
  }
  if (error instanceof EmptyInputError) return new restate.TerminalError(`the graph got no input: ${error.message}`);
  const request = causes(error).find(marked);
  if (request === undefined) return undefined;
  const chain = causes(request);
  if (chain.some((e) => ContextOverflowError.isInstance(e))) {
    return new restate.TerminalError("the model request does not fit the model's context window");
  }
  const status = chain.map(statusOf).find((found) => found !== undefined);
  return refused(status) ? new restate.TerminalError(`the model request was refused (${status})`) : undefined;
}
