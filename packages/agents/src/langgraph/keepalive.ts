// `KeepRunAlive`: LangChain callbacks that keep a `ctx.stoppable` scope open
// from a chat model's or a tool's start to its end or error, wherever the graph
// runs them: its nodes, a `ToolNode`, `createAgent`, or `tool.invoke(args)` in
// a node, which picks up the node's callbacks from LangChain's async context.
//
// LangChain runs callbacks in a separate async context, so a `ctx.suspendable`
// in a tool cannot find the tool's scope by async context: the scope is found
// by run id instead (`locateScopes`, below). A callback cannot give the request
// or the tool a signal either: LangChain passes them the `signal` of the run's
// config. So the handler has its own `signal` to put in that config.
//
// Each model request, each tool call and each node's run is also a span of the
// invocation (`ctx.span`): `model <provider>/<model name>`, `tool <name>` and
// `node <name>`, from the start callback to the end or error callback, failed
// with the error (bounded) if the step fails (whatever it rejects with), or
// with `aborted` if a cancellation stopped it: the stop signal had aborted by
// then, or the error is the `CancelledError` (at the attempt's end the record
// keeps no end). A model request's error is also marked for `terminalOf`
// (errors.ts). They only observe: the step runs
// as without them, and nothing runs inside a span, so what a tool or a node
// does (its calls, its commits) is beside its span, not under it.
import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import { AsyncLocalStorageProviderSingleton } from '@langchain/core/singletons';
import * as restate from '@restatedev/sessions';
import { locateScopes, openScope, type Scope } from '@restatedev/sessions/internal';
import { bounded, markModelRequestError } from './errors.ts';

interface RunCallbacks {
  getParentRunId?(): string | undefined;
  handlers?: unknown[];
}

/** What LangChain's callbacks are given of the model, the tool or the chain: its serialized form. */
interface Serialized {
  id?: string[];
  name?: string;
}

/** What LangChain's callbacks are given as a run's metadata, as far as the spans' names read it. */
interface Metadata {
  ls_provider?: unknown;
  ls_model_name?: unknown;
  langgraph_node?: unknown;
  langgraph_step?: unknown;
}

/** How a step the stop signal ended ends its span: the word pi's spans use (T-39). */
const ABORTED = 'aborted';

/** The class a serialized object names last (`['langchain', 'chat_models', 'openai', 'ChatOpenAI']`). */
const classOf = (serialized: Serialized | undefined) => serialized?.id?.at(-1);

/**
 * A model request's span: `model <provider>/<model name>`, from the metadata LangChain gives a chat model's run
 * (`ls_provider`, `ls_model_name`: `model openai/gpt-5`); `model <provider>` when the model gives no name, and the
 * model's class when it gives no provider.
 */
function modelSpan(llm: Serialized | undefined, metadata: Metadata | undefined): string {
  const given = metadata?.ls_provider;
  const provider = typeof given === 'string' ? given : (classOf(llm) ?? 'unknown');
  const name = metadata?.ls_model_name;
  return typeof name === 'string' ? `model ${provider}/${name}` : `model ${provider}`;
}

/**
 * A callback handler that keeps the attempt of `ctx` alive while a model
 * request of the run is open or a tool of the run runs, and shows each of them,
 * and each node's run, as a span. A tool function called directly, outside
 * LangChain's runnables, reports nothing and is neither kept alive nor shown.
 */
export class KeepRunAlive extends BaseCallbackHandler {
  name = 'restate-keep-run-alive';
  // LangChain awaits the start callback before it sends the request or runs the tool, so the scope is open by then.
  override awaitHandlers = true;
  readonly #ctx: restate.SessionContext;
  readonly #open = new Map<string, Scope>();
  /** The open spans, by run id: each ends when its function is given the step's end. */
  readonly #spans = new Map<string, (failure?: string) => void>();
  /** Set by `releaseAll`: from then on a run that goes on (a tool that ignores the signal) opens nothing. */
  #released = false;
  readonly #stop = new AbortController();

  constructor(ctx: restate.SessionContext) {
    super();
    this.#ctx = ctx;
  }

  /**
   * The run's stop signal, for `signal` in the run's config. It aborts on a
   * cancellation or at the attempt's end while a model request is open or a
   * tool runs (or when the next one starts). LangGraph then ends the step as
   * aborted. A tool made with LangChain's `tool` sees it in its config.
   */
  get signal(): AbortSignal {
    return this.#stop.signal;
  }

  #begin(runId: string) {
    if (this.#released || this.#open.has(runId)) return;
    const scope = openScope(this.#ctx);
    this.#open.set(runId, scope);
    const stop = () => this.#stop.abort(scope.signal.reason);
    if (scope.signal.aborted) stop();
    else scope.signal.addEventListener('abort', stop, { once: true });
  }

  #end(runId: string) {
    this.#open.get(runId)?.release();
    this.#open.delete(runId);
  }

  /**
   * Show the step of `runId` as a span `name`, until `#ended` is told its end. Not awaited. The span's function is
   * the promise its end settles, as it is, so the span ends one step after that: before the span the closure runs
   * in, when `releaseAll` ends it as the closure settles.
   */
  #show(runId: string, name: string) {
    if (this.#released || this.#spans.has(runId)) return;
    const ended = Promise.withResolvers<void>();
    this.#spans.set(runId, (failure) => (failure === undefined ? ended.resolve() : ended.reject(new Error(failure))));
    this.#ctx.span(name, () => ended.promise).catch(() => undefined);
  }

  /** A step's normal end. */
  #ended(runId: string) {
    this.#spans.get(runId)?.();
    this.#spans.delete(runId);
  }

  /**
   * A step's end with `error`, whatever it is (`undefined` too): failed with its message, bounded, or with `aborted`
   * (as pi's) when a cancellation stopped it: the run's stop signal has aborted, or the error is the
   * `CancelledError` (an owed cancellation a node's own call took).
   */
  #failed(runId: string, error: unknown) {
    const stopped = this.#stop.signal.aborted || error instanceof restate.CancelledError;
    this.#spans.get(runId)?.(stopped ? ABORTED : bounded(error));
    this.#spans.delete(runId);
  }

  override handleChatModelStart(
    llm: Serialized,
    _messages: unknown,
    runId: string,
    _parentRunId?: string,
    _extraParams?: unknown,
    _tags?: string[],
    metadata?: Metadata,
  ) {
    this.#begin(runId);
    this.#show(runId, modelSpan(llm, metadata));
  }

  override handleLLMStart(
    llm: Serialized,
    _prompts: unknown,
    runId: string,
    _parentRunId?: string,
    _extraParams?: unknown,
    _tags?: string[],
    metadata?: Metadata,
  ) {
    this.#begin(runId);
    this.#show(runId, modelSpan(llm, metadata));
  }

  override handleLLMEnd(_output: unknown, runId: string) {
    this.#end(runId);
    this.#ended(runId);
  }

  /** The error is marked as a model request's, for `terminalOf`. */
  override handleLLMError(error: unknown, runId: string) {
    markModelRequestError(error);
    this.#end(runId);
    this.#failed(runId, error);
  }

  override handleToolStart(
    tool: Serialized,
    _input: string,
    runId: string,
    _parentRunId?: string,
    _tags?: string[],
    _metadata?: unknown,
    runName?: string,
  ) {
    this.#begin(runId);
    this.#show(runId, `tool ${runName ?? tool?.name ?? classOf(tool) ?? 'unknown'}`);
  }

  override handleToolEnd(_output: unknown, runId: string) {
    this.#end(runId);
    this.#ended(runId);
  }

  override handleToolError(error: unknown, runId: string) {
    this.#end(runId);
    this.#failed(runId, error);
  }

  /** A node's run is the chain LangGraph runs for a task: named for its node, and tagged with its step. */
  override handleChainStart(
    _chain: Serialized,
    _inputs: unknown,
    runId: string,
    _parentRunId?: string,
    tags?: string[],
    metadata?: Metadata,
    _runType?: string,
    runName?: string,
  ) {
    const node = metadata?.langgraph_node;
    if (typeof node !== 'string' || runName !== node) return;
    const step = metadata?.langgraph_step;
    if (typeof step !== 'number' || !tags?.includes(`graph:step:${step}`) || tags.includes('langsmith:hidden')) return;
    this.#show(runId, `node ${node}`);
  }

  override handleChainEnd(_outputs: unknown, runId: string) {
    this.#ended(runId);
  }

  override handleChainError(error: unknown, runId: string) {
    this.#failed(runId, error);
  }

  /**
   * Call once the run has ended: a run cut off by a stop, or an abandoned stream, reports no end. Its scopes are
   * released, and its spans end, failed with `aborted` once the stop signal has aborted, else with "not ended" (once
   * the attempt has ended, the record is left as it is). From then on the handler opens no scope and no span: a run
   * that goes on (a tool that ignores the signal) is neither kept alive nor shown.
   */
  releaseAll() {
    this.#released = true;
    for (const scope of this.#open.values()) scope.release();
    this.#open.clear();
    const failure = this.#stop.signal.aborted ? ABORTED : 'not ended';
    for (const end of this.#spans.values()) end(failure);
    this.#spans.clear();
  }

  static {
    // A tool made with LangChain's `tool` runs its function with the tool run's callbacks, whose parent run id is
    // the run the start callback got. A function run another way (a subclass's own `_call`), or a `suspendable`
    // inside a run the tool starts, finds no scope: nothing is paused, and the tool stays alive throughout.
    locateScopes(() => {
      const callbacks = AsyncLocalStorageProviderSingleton.getRunnableConfig()?.callbacks as RunCallbacks | undefined;
      const runId = callbacks?.getParentRunId?.();
      if (runId === undefined) return undefined;
      for (const handler of callbacks?.handlers ?? []) {
        if (handler instanceof KeepRunAlive) {
          const scope = handler.#open.get(runId);
          if (scope !== undefined) return scope;
        }
      }
      return undefined;
    });
  }
}
