import { ContextOverflowError } from '@langchain/core/errors';
import { type AIMessage, type BaseMessage, HumanMessage, ToolMessage } from '@langchain/core/messages';
import type { RunnableConfig } from '@langchain/core/runnables';
import { EmptyInputError, GraphRecursionError, InvalidUpdateError, type StateSnapshot } from '@langchain/langgraph';
import * as restate from '@restatedev/sessions';
import { SqlCheckpointSaver } from './checkpointer.ts';
import { SpanHandler } from './spans.ts';

const CUT_OFF = 'This tool call was cancelled before it finished.';
const RETRYABLE_4XX = new Set([408, 409, 425, 429]);

export interface AskOptions {
  /** Message id (`HumanMessage.id`). Default: `ctx.request.id`. */
  requestId?: string;
  /** Thread id. Default: `'main'`. */
  thread?: string;
}

export interface MessagesApp {
  getState(config: RunnableConfig): Promise<StateSnapshot>;
  invoke(input: { messages: BaseMessage[] } | null, config: RunnableConfig): Promise<{ messages: BaseMessage[] }>;
}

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

/** Errors a retry would meet again, mapped to a `TerminalError` without provider text. */
function terminalOf(error: unknown): restate.TerminalError | undefined {
  if (error instanceof restate.TerminalError) return undefined;
  if (error instanceof GraphRecursionError || error instanceof InvalidUpdateError || error instanceof EmptyInputError) {
    return new restate.TerminalError(error.name);
  }
  const seen: object[] = [];
  for (let at = error; seen.length < 8 && typeof at === 'object' && at !== null && !seen.includes(at);) {
    seen.push(at);
    if (ContextOverflowError.isInstance(at)) return new restate.TerminalError('ContextOverflowError');
    const status = statusOf(at);
    if (status !== undefined && status >= 400 && status < 500 && !RETRYABLE_4XX.has(status)) {
      return new restate.TerminalError(`request refused (${status})`);
    }
    at = (at as { cause?: unknown }).cause;
  }
  return undefined;
}

function answersToOpenCalls(said: BaseMessage[]): ToolMessage[] {
  const answered = new Set(said.flatMap((m) => (ToolMessage.isInstance(m) ? [m.tool_call_id] : [])));
  return said
    .flatMap((m) => (m.getType() === 'ai' ? ((m as AIMessage).tool_calls ?? []) : []))
    .filter((call) => call.id !== undefined && !answered.has(call.id))
    .map((call) => new ToolMessage({ tool_call_id: call.id!, status: 'error', content: CUT_OFF }));
}

function answerAt(said: BaseMessage[], at: number): string {
  const next = said.findIndex((m, i) => i > at && m.getType() === 'human');
  if (next < 0) return said.at(-1)!.text;
  let end = next;
  const ids = new Set(
    said
      .slice(at + 1, end)
      .flatMap((m) => (m.getType() === 'ai' ? ((m as AIMessage).tool_calls ?? []) : []))
      .map((call) => call.id),
  );
  while (end - 1 > at) {
    const prev = said[end - 1];
    if (
      !ToolMessage.isInstance(prev) ||
      prev.status !== 'error' ||
      prev.content !== CUT_OFF ||
      ids.has(prev.tool_call_id)
    ) {
      break;
    }
    end--;
  }
  return said[end - 1]!.text;
}

/** Run one retry-safe turn on `app` and return the text of the run's last message. */
export async function ask(
  ctx: restate.SessionContext,
  app: MessagesApp,
  message: string,
  options?: AskOptions,
): Promise<string> {
  const requestId = options?.requestId ?? ctx.request.id;
  const thread = options?.thread ?? 'main';
  return ctx.stoppable(async (signal) => {
    if (signal.aborted) throw signal.reason;
    const handler = new SpanHandler(ctx, signal);
    const config = { configurable: { thread_id: thread }, durability: 'sync' as const, signal, callbacks: [handler] };
    try {
      const state = await app.getState(config);
      if (signal.aborted) throw signal.reason;
      const said = (state.values.messages ?? []) as BaseMessage[];
      const at = said.findIndex((m) => m.getType() === 'human' && m.id === requestId);
      const last = said.findLastIndex((m) => m.getType() === 'human');
      if (at >= 0 && at === last && state.tasks.length > 0) {
        return (await app.invoke(null, config)).messages.at(-1)!.text;
      }
      if (at >= 0) return answerAt(said, at);
      const input = {
        messages: [...answersToOpenCalls(said), new HumanMessage({ id: requestId, content: message })],
      };
      return (await app.invoke(input, config)).messages.at(-1)!.text;
    } catch (error) {
      throw terminalOf(error) ?? error;
    } finally {
      handler.close();
    }
  });
}

/** Read a thread's stored messages in a handler or a view; returns `[]` for a thread never written. */
export async function messages(db: restate.Database | restate.DatabaseReader, thread = 'main'): Promise<BaseMessage[]> {
  const tuple = await new SqlCheckpointSaver(db).getTuple({ configurable: { thread_id: thread } });
  return (tuple?.checkpoint.channel_values.messages as BaseMessage[] | undefined) ?? [];
}
