// `withPi`: pi on a session object, configured once at module scope, and
// handed to each invocation's closure as a fresh registry, `ask`, `messages`
// and pi's own Harness. The Harness is opened on first use, with the wiring
// pi/index.ts describes, and closed when the closure ends.
import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { Message, Models } from '@earendil-works/pi-ai';
// pi-ai's subpath, as pi-durable imports it: its root index loads every provider.
import { contentText } from '@earendil-works/pi-ai/utils/text';
import {
  type AgentChange,
  createRegistry,
  defineExtension,
  Harness,
  type HarnessOptions,
  type Registry,
  ROOT_CONVERSATION_ID,
  type ToolRegistration,
} from '@earendil-works/pi-durable';
import * as restate from '@restatedev/sessions';
import { keptModels } from './keepalive.ts';
import { abortLeft } from './left.ts';
import { openSqlKvStorage } from './storage.ts';
import { keptTools } from './tools.ts';

/** The name of the extension that holds the `tools` option's tools. */
const TOOLS = 'withPi.tools';

/** The longest provider's message a failed turn's span carries, in characters. */
const DETAIL = 1000;

/**
 * The `TerminalError` of a turn that settled `unanswered`: pi's reason only. pi's detail (the provider's message,
 * which can echo what the request carried) goes to the trace instead: a span `withPi.ask`, opened for nothing but
 * this, ends with an error that says the reason and the detail, bounded.
 */
async function unanswered(
  ctx: restate.SessionContext,
  reason: string,
  detail: unknown,
): Promise<restate.TerminalError> {
  const said = `unanswered: ${reason}`;
  const text = detail === undefined ? '' : typeof detail === 'string' ? detail : JSON.stringify(detail);
  const bounded = text.length > DETAIL ? `${text.slice(0, DETAIL)}…` : text;
  await ctx
    .span('withPi.ask', () => Promise.reject(new Error(bounded === '' ? said : `${said}: ${bounded}`)))
    .catch(() => undefined);
  return new restate.TerminalError(said);
}

/** `withPi`'s options: pi's `Harness.open` options but the registry, which each invocation gets fresh. */
export type PiOptions<Tool extends ToolRegistration = ToolRegistration> = Omit<
  HarnessOptions<Tool>,
  'registry' | 'readOnly'
> & {
  /**
   * The invocation's tools, given its `ctx`: called once per invocation, before the closure runs, and installed in
   * its `registry` as one extension named `withPi.tools`. The name is the same on every invocation, as pi needs for a
   * conversation that selects extensions by name (`agent.extensions`, `settings.extensions`): a selection that does
   * not name `withPi.tools` leaves these tools out. Tools installed in the
   * closure are added to them; an extension of that name installed there replaces them. `Tool` is not inferred from
   * these, so the closure's registry takes other tools too.
   */
  tools?: (ctx: restate.SessionContext) => NoInfer<Tool>[];
  /**
   * The agent the root conversation is created with, at the first `ask` on a key. pi keeps a conversation's agent:
   * on a key whose conversation exists this changes nothing; pi's `configure` on the root (through `harness()`)
   * changes it.
   */
  agent?: AgentChange;
  /** The chord context of pi's calls. Default `BACKGROUND_CONTEXT`. */
  context?: Context;
};

/** `ask`'s options. */
export type AskOptions = {
  /** The submission's id, given to pi as its `requestId` as it is. Default: the invocation id (`ctx.request.id`). */
  requestId?: string;
};

/** What an invocation's closure is handed. Everything in it is this invocation's, and ends with the closure. */
export type Pi<Tool extends ToolRegistration = ToolRegistration> = {
  /**
   * This invocation's tools, the `tools` option's already in it. Install more before the first `ask` or
   * `harness()`: from then on pi may run again a tool call a crash cut off (once its scheduler runs, at `ask`'s
   * submit), and a call whose tool it does not find then ends as interrupted ("may have partially run").
   */
  readonly registry: Registry<Tool>;
  /**
   * Asks `message` in the root conversation and returns the text of the submission's answer. The message is submitted
   * under `options.requestId`, by default the invocation id, so a retry finds its submission and waits for its run.
   * One id is one submission: an id the conversation already holds, in this attempt or from another invocation,
   * returns that submission's answer, without storing `message`. To ask again in one invocation, pass another
   * `requestId`. A run that does not end `done` is a `TerminalError` whose message is `unanswered: <pi's reason>`;
   * pi's detail (the provider's message), up to 1000 characters, is on a span `withPi.ask` of the invocation.
   */
  readonly ask: (message: string, options?: AskOptions) => Promise<string>;
  /**
   * The root conversation's messages, `[]` before its first turn. Read through a read-only Harness, which runs
   * nothing, unless this invocation has opened pi for writing already. Opening pi's storage commits its migrations on
   * a key never written, and the writer row (left.ts) after a closure of this attempt that opened pi for writing and
   * wrote nothing.
   */
  readonly messages: () => Promise<readonly Message[]>;
  /**
   * pi's Harness, opened for writing: model requests and tool calls kept alive and stopped by the stop signal, no
   * restart limit unless `settings` give one, and a run another invocation left aborted. `ask` uses the same one.
   */
  readonly harness: () => Promise<Harness>;
};

/** `options` with model requests and tool calls kept alive, and no restart limit unless the author gives one. */
function kept<Tool extends ToolRegistration>(
  ctx: restate.SessionContext,
  options: HarnessOptions<Tool>,
): HarnessOptions<Tool> {
  const { models, settings } = options;
  // pi reads a function's models at each use: wrap each `Models` once.
  const wrapped = new WeakMap<Models, Models>();
  const keep = (m: Models) => wrapped.get(m) ?? wrapped.set(m, keptModels(ctx, m)).get(m)!;
  return {
    ...options,
    models: typeof models === 'function' ? () => keep(models()) : keep(models),
    registry: keptTools(ctx, options.registry),
    settings:
      typeof settings === 'function'
        ? () => {
            const given = settings();
            return { ...given, restartLimit: given?.restartLimit ?? Infinity };
          }
        : { ...settings, restartLimit: settings?.restartLimit ?? Infinity },
  };
}

/** The root conversation's messages in `harness`, `[]` if it has none. */
async function rootMessages(harness: Harness, context: Context): Promise<readonly Message[]> {
  // Not `harness.root`, which would create the conversation: a read-only Harness refuses that.
  const root = await harness.conversation(ROOT_CONVERSATION_ID, context);
  return root ? (await root.context(context)).messages : [];
}

/**
 * pi on the key's database, for each invocation's closure:
 *
 *   const pi = withPi({ models, agent: { model }, tools: (ctx) => [transfer(ctx)] });
 *
 *   chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
 *   history: (ctx) => pi(ctx, ({ messages }) => messages()),
 *
 * The closure gets a fresh `registry`, `ask`, `messages` and `harness` (see `Pi`); a tool decided per call is
 * installed in its `registry`. Nothing is opened until one of them is used, and whatever was opened is closed when
 * the closure ends, however it ends.
 */
export function withPi<Tool extends ToolRegistration = ToolRegistration>(options: PiOptions<Tool>) {
  const { tools, agent, context = BACKGROUND_CONTEXT, ...open } = options;
  return async <T>(ctx: restate.SessionContext, work: (pi: Pi<Tool>) => T | Promise<T>): Promise<T> => {
    const registry = createRegistry<Tool>();
    if (tools !== undefined) registry.install(defineExtension({ name: TOOLS, tools: tools(ctx) }));
    let ended = false;
    let writer: Promise<Harness> | undefined;
    const live = () => {
      if (ended) throw new Error('withPi: this invocation has ended; use pi inside its closure');
    };
    const harness = async () => {
      live();
      writer ??= (async () => {
        const opened = await Harness.open(await openSqlKvStorage(ctx.db), kept(ctx, { ...open, registry }), context);
        try {
          await abortLeft(ctx, opened, context);
        } catch (error) {
          await opened.close(context);
          throw error;
        }
        return opened;
      })();
      return writer;
    };
    const pi: Pi<Tool> = {
      registry,
      harness,
      ask: async (message, given) => {
        live();
        const requestId = given?.requestId ?? ctx.request.id;
        const root = await (await harness()).root(context, { agent });
        const submission = await root.submit({ type: 'input', content: message, requestId }, context);
        const settled = await submission.wait(context);
        if (settled.type !== 'input' || settled.status !== 'done') {
          throw await unanswered(ctx, settled.reason ?? settled.status, settled.detail);
        }
        // The submission's answer: the reply that settled it, read back through pi's storage.
        const { items } = await root.entries(
          { minEntryId: settled.answer, maxEntryId: settled.answer },
          1,
          undefined,
          context,
        );
        const reply = items[0]?.model?.findLast((m) => m.role === 'assistant');
        if (reply === undefined) throw new Error(`withPi: pi stored no reply as the answer ${settled.answer}`);
        return contentText(reply.content, '');
      },
      messages: async () => {
        live();
        if (writer !== undefined) return rootMessages(await writer, context);
        const reader = await Harness.open(
          await openSqlKvStorage(ctx.db),
          { ...open, registry, readOnly: true },
          context,
        );
        try {
          return await rootMessages(reader, context);
        } finally {
          await reader.close(context);
        }
      },
    };
    const end = async () => {
      ended = true;
      const opened = await writer?.catch(() => undefined);
      await opened?.close(context);
    };
    let result: T;
    try {
      result = await work(pi);
    } catch (error) {
      // The closure's error is the invocation's: a close that fails too does not replace it.
      await end().catch(() => undefined);
      throw error;
    }
    await end();
    return result;
  };
}
