import { BaseCallbackHandler } from '@langchain/core/callbacks/base';
import * as restate from '@restatedev/sessions';

const DETAIL = 1000;
const ABORTED = 'aborted';

interface Serialized {
  id?: string[];
  name?: string;
}

interface Metadata {
  ls_provider?: unknown;
  ls_model_name?: unknown;
  langgraph_node?: unknown;
  langgraph_step?: unknown;
}

function bounded(error: unknown): string {
  const text = error instanceof Error ? error.message || error.name : String(error);
  return text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text;
}

function modelSpan(llm: Serialized | undefined, metadata: Metadata | undefined): string {
  const provider = typeof metadata?.ls_provider === 'string' ? metadata.ls_provider : (llm?.id?.at(-1) ?? 'unknown');
  const model = metadata?.ls_model_name;
  return typeof model === 'string' ? `model ${provider}/${model}` : `model ${provider}`;
}

export class SpanHandler extends BaseCallbackHandler {
  name = 'restate-spans';
  // Awaited so each span opens before its step runs and ends before the step returns.
  override awaitHandlers = true;
  readonly #ctx: restate.SessionContext;
  readonly #signal: AbortSignal | undefined;
  readonly #open = new Map<string, (failure?: string) => void>();

  constructor(ctx: restate.SessionContext, signal?: AbortSignal) {
    super();
    this.#ctx = ctx;
    this.#signal = signal;
  }

  #start(runId: string, name: string) {
    if (this.#open.has(runId)) return;
    const ended = Promise.withResolvers<void>();
    this.#open.set(runId, (failure) => (failure === undefined ? ended.resolve() : ended.reject(new Error(failure))));
    this.#ctx.span(name, () => ended.promise).catch(() => undefined);
  }

  #end(runId: string) {
    this.#open.get(runId)?.();
    this.#open.delete(runId);
  }

  #fail(runId: string, error: unknown) {
    const aborted = this.#signal?.aborted || error instanceof restate.CancelledError;
    this.#open.get(runId)?.(aborted ? ABORTED : bounded(error));
    this.#open.delete(runId);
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
    this.#start(runId, modelSpan(llm, metadata));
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
    this.#start(runId, modelSpan(llm, metadata));
  }

  override handleLLMEnd(_output: unknown, runId: string) {
    this.#end(runId);
  }

  override handleLLMError(error: unknown, runId: string) {
    this.#fail(runId, error);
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
    this.#start(runId, `tool ${runName ?? tool?.name ?? tool?.id?.at(-1) ?? 'unknown'}`);
  }

  override handleToolEnd(_output: unknown, runId: string) {
    this.#end(runId);
  }

  override handleToolError(error: unknown, runId: string) {
    this.#fail(runId, error);
  }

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
    const step = metadata?.langgraph_step;
    if (typeof node !== 'string' || runName !== node || typeof step !== 'number') return;
    if (!tags?.includes(`graph:step:${step}`) || tags.includes('langsmith:hidden')) return;
    this.#start(runId, `node ${node}`);
  }

  override handleChainEnd(_outputs: unknown, runId: string) {
    this.#end(runId);
  }

  override handleChainError(error: unknown, runId: string) {
    this.#fail(runId, error);
  }

  close() {
    const failure = this.#signal?.aborted ? ABORTED : 'not ended';
    for (const end of this.#open.values()) end(failure);
    this.#open.clear();
  }
}

/** Callback handler that records each model request, tool call and node of a run as a Restate span. */
export function spans(ctx: restate.SessionContext, signal?: AbortSignal): BaseCallbackHandler {
  return new SpanHandler(ctx, signal);
}
