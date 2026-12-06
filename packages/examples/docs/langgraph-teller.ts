/**
 * LangGraph on a session object: a tool-calling graph whose `transfer` tool
 * moves money through `books`. docs/agents/langgraph.md.
 *
 *   OPENAI_API_KEY=… node docs/langgraph-teller.ts   # LangChain's OpenAI model reads its key from this process's environment
 *   # Restate, in another terminal, from its image: docs/getting-started.md, "Run it"
 *   npx @restatedev/restate -y deployments register http://host.docker.internal:9080
 *   curl localhost:8080/langgraph_teller/alice/chat --json '"Please move 5 from account 1 to account 2"'
 *   curl localhost:8080/langgraph_teller/alice/confirm --json '"Please move 3 from account 2 to account 1"'
 *   curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'
 *   curl localhost:8080/langgraph_teller/alice/chatWithId --json '{"id": "order-7", "message": "Please move 4 from account 1 to account 3"}'   # the same answer, no second turn
 *   curl localhost:8080/langgraph_teller/alice/history
 *   curl localhost:8080/books/main/moves                      # each transfer, recorded once
 */
import * as restate from '@restatedev/sessions';
import { AIMessage, type BaseMessage, HumanMessage } from '@langchain/core/messages';
import { tool } from '@langchain/core/tools';
import { MessagesAnnotation, StateGraph } from '@langchain/langgraph';
import { ToolNode, toolsCondition } from '@langchain/langgraph/prebuilt';
import { ChatOpenAI } from '@langchain/openai';
import { z } from 'zod';
import { withLangGraph } from '@restatedev/agents/langgraph';
import { books } from './tools-books.ts';

const model = new ChatOpenAI({ model: 'gpt-6-sol', useResponsesApi: true });

// #region tool
const transfer = (ctx: restate.SessionContext) =>
  tool(
    async (move, { toolCall }) => {
      if (!toolCall?.id) throw new Error('a tool call without an id');
      // The session's key and the call id: the same in every invocation that runs or resumes this call.
      const idempotencyKey = `${ctx.key}:${toolCall.id}`;
      return ctx.suspendable(() => ctx.rpc(books, 'main', { idempotencyKey }).transfer(move));
    },
    {
      name: 'transfer',
      description: 'Move an amount of money from one account to another.',
      schema: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
    },
  );
// #endregion

// #region factory
const langgraph = withLangGraph({
  app: (ctx, checkpointer) => {
    const tools = [transfer(ctx)];
    return new StateGraph(MessagesAnnotation)
      .addNode('model', async ({ messages }) => ({ messages: [await model.bindTools(tools).invoke(messages)] }))
      .addNode('tools', new ToolNode(tools))
      .addEdge('__start__', 'model')
      .addConditionalEdges('model', toolsCondition)
      .addEdge('tools', 'model')
      .compile({ checkpointer });
  },
});
// #endregion

const teller = restate.sessionObject({
  name: 'langgraph_teller',
  handlers: {
    // #region chat
    chat: (ctx, message: string) => langgraph(ctx, ({ ask }) => ask(message)),
    // #endregion
    // #region confirm
    // Two turns in one invocation: the second `ask` has an id of its own, the same on every attempt.
    confirm: (ctx, message: string) =>
      langgraph(ctx, async ({ ask }) => {
        const answer = await ask(message);
        const check = await ask('In one line: which accounts and amounts did you just move?', {
          requestId: `${ctx.request.id}:check`,
        });
        return { answer, check };
      }),
    // #endregion
    // #region request-id
    // The caller's own id (an order number): asked again under it, by a retry or by another invocation, the message
    // gets the answer of its first run, and makes no second turn.
    chatWithId: (ctx, { id, message }: { id: string; message: string }) =>
      langgraph(ctx, ({ ask }) => ask(message, { requestId: id })),
    // #endregion
    // #region invoke
    chatInSixSteps: (ctx, message: string) =>
      langgraph(ctx, async ({ app, config }) => {
        const state = await app.getState(config);
        const said: BaseMessage[] = state.values.messages ?? [];
        const found = said.some((m) => m.id === ctx.request.id);
        // A retry of a run that finished: its answer.
        if (found && state.tasks.length === 0) return said.at(-1)!.text;
        // A retry of a run cut off resumes it (null); a new message has the request id as its id.
        const input = found ? null : { messages: [new HumanMessage({ id: ctx.request.id, content: message })] };
        const result = await app.invoke(input, { ...config, recursionLimit: 6 });
        return result.messages.at(-1)!.text;
      }),
    // #endregion
  },
  views: {
    // #region history
    history: (ctx) =>
      langgraph(ctx, async ({ messages }) =>
        (await messages()).flatMap((m) => {
          if (HumanMessage.isInstance(m)) return [{ role: 'user', text: m.text }];
          // The tools' results are left out.
          if (!AIMessage.isInstance(m)) return [];
          const rows = (m.tool_calls ?? []).map((call) => ({ role: 'tool call', text: call.name }));
          // One that only calls tools often has no text: its calls are its rows.
          if (m.text !== '') rows.unshift({ role: 'assistant', text: m.text });
          return rows;
        }),
      ),
    // #endregion
  },
});

await restate.serve(teller, books);
