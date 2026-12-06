// Test only: scripted AI SDK model for OpenCode tests (no API key).
import { randomUUID } from 'node:crypto';
import type {
  LanguageModelV3,
  LanguageModelV3CallOptions,
  LanguageModelV3Message,
  LanguageModelV3StreamPart,
} from '@ai-sdk/provider';
import { Model, Provider, type Plugin } from '@opencode/plugin';

export interface Reply {
  text?: string;
  call?: { id: string; name: string; input: Record<string, unknown> };
}

export interface ModelRequest {
  prompt: LanguageModelV3Message[];
  tools: string[];
}

export function textOf(message: LanguageModelV3Message): string {
  if (typeof message.content === 'string') return message.content;
  return message.content
    .map((part) => {
      if (part.type === 'text') return part.text;
      if (part.type !== 'tool-result') return '';
      const { output } = part;
      if (output.type === 'text' || output.type === 'error-text') return output.value;
      return 'value' in output ? JSON.stringify(output.value) : output.type;
    })
    .join('');
}

const none = undefined;

function toStreamParts({ text, call }: Reply): LanguageModelV3StreamPart[] {
  const parts: LanguageModelV3StreamPart[] = [{ type: 'stream-start', warnings: [] }];
  if (text !== undefined) {
    parts.push(
      { type: 'text-start', id: 'text' },
      { type: 'text-delta', id: 'text', delta: text },
      { type: 'text-end', id: 'text' },
    );
  }
  if (call) {
    parts.push({ type: 'tool-call', toolCallId: call.id, toolName: call.name, input: JSON.stringify(call.input) });
  }
  const reason = call ? 'tool-calls' : 'stop';
  parts.push({
    type: 'finish',
    finishReason: { unified: reason, raw: reason },
    usage: {
      inputTokens: { total: 0, noCache: none, cacheRead: none, cacheWrite: none },
      outputTokens: { total: 0, text: none, reasoning: none },
    },
  });
  return parts;
}

export const script = {
  reply: (_request: ModelRequest, _signal?: AbortSignal): Reply | Promise<Reply> => {
    throw new Error('the model was asked, and no test expected it');
  },
  requests: [] as ModelRequest[],
  titles: [] as ModelRequest[],
  response: 'streams' as 'streams' | 'waits',
  signals: [] as (AbortSignal | undefined)[],
  lead: undefined as string | undefined,
  onRequest: undefined as ((request: ModelRequest) => void) | undefined,
};

const outstanding = new Map<string, ModelRequest>();
let requestIds = 0;
const ENDPOINT = 'https://scripted.invalid/v1/requests/';

export const scriptedFetch = async (
  input: globalThis.Request | string | URL,
  init?: RequestInit,
): Promise<Response> => {
  const url = String(input instanceof globalThis.Request ? input.url : input);
  const request = url.startsWith(ENDPOINT) ? outstanding.get(url.slice(ENDPOINT.length)) : undefined;
  if (request === undefined) throw new Error(`no request of the scripted model: ${url}`);
  const signal = init?.signal ?? undefined;
  signal?.throwIfAborted();
  return new Response(JSON.stringify(toStreamParts(await script.reply(request, signal))));
};

async function waiting(
  request: ModelRequest,
  options: LanguageModelV3CallOptions,
  fetch: typeof globalThis.fetch | undefined,
): Promise<{ stream: ReadableStream<LanguageModelV3StreamPart> }> {
  if (fetch === undefined) throw new Error('OpenCode gave the model no fetch');
  const id = String(requestIds++);
  outstanding.set(id, request);
  try {
    const response = await fetch(`${ENDPOINT}${id}`, {
      method: 'POST',
      body: JSON.stringify({ prompt: options.prompt }),
      headers: { 'content-type': 'application/json' },
      signal: options.abortSignal,
    });
    const parts = (await response.json()) as LanguageModelV3StreamPart[];
    return {
      stream: new ReadableStream({
        start(controller) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    };
  } finally {
    outstanding.delete(id);
  }
}

function streaming(
  request: ModelRequest,
  options: LanguageModelV3CallOptions,
  title: boolean,
): { stream: ReadableStream<LanguageModelV3StreamPart> } {
  const cancelled = new AbortController();
  const signal = options.abortSignal ? AbortSignal.any([options.abortSignal, cancelled.signal]) : cancelled.signal;
  return {
    stream: new ReadableStream<LanguageModelV3StreamPart>({
      start(controller) {
        const lead = title ? undefined : script.lead;
        if (lead !== undefined) {
          controller.enqueue({ type: 'stream-start', warnings: [] });
          controller.enqueue({ type: 'text-start', id: 'lead' });
          controller.enqueue({ type: 'text-delta', id: 'lead', delta: lead });
        }
        void (async () => {
          try {
            const parts = toStreamParts(title ? { text: 'Title' } : await script.reply(request, signal));
            if (lead !== undefined) parts.splice(0, 1, { type: 'text-end', id: 'lead' });
            for (const part of parts) controller.enqueue(part);
            controller.close();
          } catch (error) {
            if (!cancelled.signal.aborted) controller.error(error);
          }
        })();
      },
      cancel(reason) {
        cancelled.abort(reason);
      },
    }),
  };
}

function modelWith(fetch: typeof globalThis.fetch | undefined): LanguageModelV3 {
  return {
    specificationVersion: 'v3',
    provider: 'scripted',
    modelId: 'scripted',
    supportedUrls: {},
    doGenerate: () => Promise.reject(new Error('the scripted model only streams')),
    doStream: async (options: LanguageModelV3CallOptions) => {
      const request = { prompt: options.prompt, tools: (options.tools ?? []).map((tool) => tool.name) };
      script.onRequest?.(request);
      const title = request.tools.length === 0;
      if (!title) {
        script.requests.push(request);
        script.signals.push(options.abortSignal);
      } else {
        script.titles.push(request);
      }
      if (!title && script.response === 'waits') return waiting(request, options, fetch);
      return streaming(request, options, title);
    },
  };
}

const providerID = Provider.ID.make('scripted');
const CARRIER = `aisdk:${new URL('./opencode-carrier.js', import.meta.url).href}`;

export const MODEL = { providerID: 'scripted', id: 'scripted' };

export const scriptedPlugin: Plugin.Plugin = {
  id: 'test.scripted',
  async setup(ctx) {
    const provider = await ctx.provider.transform((editor) => {
      editor.add({
        info: {
          id: providerID,
          name: 'Scripted',
          activation: 'enabled',
          package: CARRIER,
          settings: { baseURL: 'https://scripted.invalid/v1', apiKey: 'scripted' },
        },
        models: [
          {
            ...Model.Info.default(providerID, Model.ID.make('scripted')),
            package: CARRIER,
            limit: { context: 128_000, output: 8_192 },
          },
        ],
      });
    });
    const hook = await ctx.aisdk.hook(
      'language',
      (event) => {
        event.language = modelWith((event.options as { fetch?: typeof globalThis.fetch }).fetch);
      },
      { providerID },
    );
    return async () => {
      await hook.dispose();
      await provider.dispose();
    };
  },
};

export const CONTINUE = /^The server restarted while you were working/;
const INTERRUPTED = /Tool execution interrupted/;

export function teller({ prompt }: ModelRequest): Reply {
  const last = prompt.at(-1)!;
  if (last.role === 'tool') return { text: `Done: ${textOf(last)}` };
  if (textOf(last).endsWith('Who are you?')) {
    return { text: prompt.flatMap((m) => (m.role === 'system' ? [m.content] : [])).join('\n') };
  }
  const id = `call_${randomUUID()}`;
  let text = textOf(last);
  if (CONTINUE.test(text)) {
    const at = prompt.findLastIndex((m) => m.role === 'user' && !CONTINUE.test(textOf(m)));
    const result = prompt.slice(at).findLast((m) => m.role === 'tool');
    const part = result?.role === 'tool' ? result.content.findLast((c) => c.type === 'tool-result') : undefined;
    if (result && part && INTERRUPTED.test(textOf(result))) {
      const call = prompt
        .flatMap((m) => (m.role === 'assistant' ? m.content : []))
        .findLast((c) => c.type === 'tool-call' && c.toolCallId === part.toolCallId);
      if (call?.type !== 'tool-call') throw new Error(`no tool call ${part.toolCallId}`);
      const input = { ...(call.input as Record<string, unknown>) };
      if (call.toolName !== 'transfer' || 'amount' in input) {
        return { call: { id, name: call.toolName, input } };
      }
    } else if (result) {
      return { text: `Done: ${textOf(result)}` };
    }
    text = textOf(prompt[at]!);
  }
  const move = /move (\d+) from (\d+) to (\d+)/i.exec(text);
  if (move) {
    const [amount, from, to] = move.slice(1).map(Number);
    return { text: 'On it.', call: { id, name: 'transfer', input: { from, to, amount } } };
  }
  if (/audit/i.test(text)) return { call: { id, name: 'audit', input: {} } };
  return { text: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.' };
}
