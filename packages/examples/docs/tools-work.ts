/**
 * A tool that works itself, with nothing to write: `read_page` fetches a web
 * page of the hosts it allows, in pi, stopped by the signal pi hands it.
 * docs/agents/tools.md.
 *
 *   OPENAI_API_KEY=… node docs/tools-work.ts
 */
import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { openaiProvider } from '@earendil-works/pi-ai/providers/openai';
import { defineTool } from '@earendil-works/pi-durable';
import { obj, str } from '@earendil-works/pi-schema';
import { withPi } from '@restatedev/agents/pi';

const LIMIT = 10_000;
// #region pi
// The model picks the URL: the tool fetches only from the hosts it names.
const HOSTS = new Set(['docs.restate.dev', 'en.wikipedia.org']);

const piReadPage = defineTool({
  name: 'read_page',
  description: 'Read a web page.',
  parameters: obj({ url: str() }),
  replay: 'safe',
  execute: async ({ url }, _api, context) => {
    const target = URL.parse(url);
    if (target?.protocol !== 'https:' || !HOSTS.has(target.hostname)) {
      return { isError: true, output: [{ type: 'text', text: `Only https pages of ${[...HOSTS].join(', ')}.` }] };
    }
    const page = await fetch(target, { signal: context.abortSignal, redirect: 'error' });
    return { output: [{ type: 'text', text: (await page.text()).slice(0, LIMIT) }] };
  },
});
// #endregion

const models = createModels();
models.setProvider(openaiProvider());
const pi = withPi({
  models,
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: () => [piReadPage],
});

const piReader = restate.sessionObject({
  name: 'pi_reader',
  handlers: { chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)) },
});
await restate.serve(piReader);
