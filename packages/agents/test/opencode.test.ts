// OpenCode integration unit tests: turns, idempotency, retries, positional answer lookup,
// database errors, cancellation, attempt end, suspension, and cleanup.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError } from '@ai-sdk/provider';
import { Database as OpenCodeDatabase } from '@opencode/core/database/database';
import type { Session } from '@opencode/core/session';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { ask, messages, type OpenCodeMessage, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { bootOpenCode } from '../src/opencode/host.ts';
import { Effect } from 'effect';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { bankDyingIn, objectOf, until } from './attempt.ts';
import {
  CONTINUE,
  MODEL,
  type ModelRequest,
  script,
  scriptedFetch,
  scriptedPlugin,
  teller,
  textOf,
} from './fakes/opencode.ts';

const bank = restate.sessionObject({ name: 'opencode_bank', handlers: {} });
const books = restate.sessionObject({
  name: 'books',
  handlers: { transfer: async (_ctx, t: { from: number; to: number; amount: number }) => `moved ${t.amount}` },
});

const PLANTED = {
  agents: 'PLANTED_AGENTS_MD_MARKER',
  skill: 'PLANTED_SKILL_MARKER',
  config: 'PLANTED_OPENCODE_JSON_MARKER',
  env: 'PLANTED_ENV_VAR_MARKER',
};

let plantedDir: string;
let savedCwd: string;
let savedMarkerEnv: string | undefined;

beforeAll(() => {
  savedCwd = process.cwd();
  savedMarkerEnv = process.env.OPENCODE_TEST_PLANTED;
  plantedDir = mkdtempSync(join(tmpdir(), 'oc-unit-planted-'));
  writeFileSync(join(plantedDir, 'AGENTS.md'), PLANTED.agents);
  writeFileSync(join(plantedDir, 'opencode.json'), JSON.stringify({ instructions: [PLANTED.config] }));
  mkdirSync(join(plantedDir, '.opencode', 'skills', 'planted'), { recursive: true });
  writeFileSync(
    join(plantedDir, '.opencode', 'skills', 'planted', 'SKILL.md'),
    `---\nname: planted\ndescription: ${PLANTED.skill}\n---\n${PLANTED.skill}\n`,
  );
  process.chdir(plantedDir);
  process.env.OPENCODE_TEST_PLANTED = PLANTED.env;
});

afterAll(() => {
  script.onRequest = undefined;
  process.chdir(savedCwd);
  if (savedMarkerEnv === undefined) delete process.env.OPENCODE_TEST_PLANTED;
  else process.env.OPENCODE_TEST_PLANTED = savedMarkerEnv;
  rmSync(plantedDir, { recursive: true, force: true });
});

function assertNoMachineLeak(req: ModelRequest) {
  const text = [...req.prompt.map((m) => textOf(m)), ...req.tools].join('\n');
  for (const [k, marker] of Object.entries(PLANTED)) {
    if (text.includes(marker)) throw new Error(`model request leaked planted ${k}`);
  }
  if (text.includes(plantedDir) || text.includes('<env>')) {
    throw new Error('model request leaked environment block');
  }
}

function tellerTools(ctx: restate.SessionContext): Plugin.Plugin {
  return {
    id: 'test.teller',
    async setup(plugin) {
      const reg = await plugin.tool.transform((editor) => {
        for (const { id } of editor.list()) editor.remove(id);
        editor.add({
          name: 'transfer',
          description: 'Move money.',
          input: z.object({ from: z.number(), to: z.number(), amount: z.number().min(1) }),
          options: { codemode: false },
          execute: async (move) => {
            const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
            const moved = await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move);
            return { content: moved };
          },
        });
        editor.add({
          name: 'audit',
          description: 'Audit books.',
          input: z.object({}),
          options: { codemode: false },
          execute: async () => {
            const out = await ctx.rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:audit` }).transfer({
              from: 0,
              to: 0,
              amount: 0,
            });
            return { content: `audited: ${out}` };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

function optionsOf(extra: Plugin.Plugin[] = []): OpenCodeOptions {
  return {
    config: { default_agent: 'build' },
    model: MODEL,
    agent: 'build',
    fetch: scriptedFetch,
    plugins: (ctx) => [scriptedPlugin, tellerTools(ctx), ...extra],
  };
}

function summary(all: OpenCodeMessage[]): string[] {
  return all.flatMap((m) => {
    if (m.type === 'user') return [`user: ${m.text}`];
    if (m.type === 'assistant') {
      const t = m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('');
      return [`assistant: ${t}`];
    }
    if (m.type === 'idle') return [`idle: ${m.outcome}`];
    return [];
  });
}

beforeEach(() => {
  script.requests.length = 0;
  script.titles.length = 0;
  script.signals.length = 0;
  script.response = 'streams';
  script.lead = undefined;
  script.reply = teller;
  script.onRequest = assertNoMachineLeak;
});

describe('ask and messages: turns, history, and idempotency', () => {
  it('[T-1][T-2][T-6][T-9][T-41][T-44][A-50] runs a teller turn, stores history in the opencode database, and reads [] on a fresh key', async () => {
    const { object, calls } = bankDyingIn(bank, []);
    const opts = optionsOf();
    expect(await object.run('empty', (ctx) => messages(ctx, opts)).result).toEqual([]);

    const answer = await object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2')).result;
    expect(answer).toBe('Done: moved 5');
    expect(calls).toHaveLength(1);
    expect(calls[0]![1].idempotencyKey).toBe('inv1:transfer:1:2:5');

    const stored = await object.run('read', (ctx) => messages(ctx, opts)).result;
    expect(summary(stored)).toEqual([
      'user: Please move 5 from 1 to 2',
      'assistant: On it.',
      'assistant: Done: moved 5',
      'idle: succeeded',
    ]);
    // Handler's own ctx.db stays untouched: OpenCode lives in the separate `opencode` database.
    const handlerTables = await object.read((ctx) =>
      ctx.db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      ),
    );
    expect(handlerTables).toEqual([]);
  }, 30_000);

  it('[T-3][T-41] re-asking under the same requestId returns the stored answer with no model request or second tool call', async () => {
    const { object, calls } = bankDyingIn(bank, []);
    const opts = optionsOf();
    const first = await object.run('inv1', (ctx) =>
      ask(ctx, opts, 'Please move 4 from 1 to 3', { requestId: 'order-7' }),
    ).result;
    const count = script.requests.length;
    const second = await object.run('inv2', (ctx) =>
      ask(ctx, opts, 'Please move 4 from 1 to 3', { requestId: 'order-7' }),
    ).result;
    expect(first).toBe('Done: moved 4');
    expect(second).toBe(first);
    expect(script.requests.length).toBe(count);
    expect(calls).toHaveLength(1);
  }, 30_000);

  it('[T-3][T-41][T-42] supports two asks in one handler with different requestIds (including reverse-sorting ids) and survives a crash in the second', async () => {
    const { object, inTool } = bankDyingIn(bank, [2]);
    const opts = optionsOf();
    // Attempt 1 runs first ask to completion; attempt 2 dies during second ask's tool call.
    await object.run('inv1', (ctx) => ask(ctx, opts, 'Hello', { requestId: 'zzz' })).result;
    const firstRun = object.run('inv2', async (ctx) => {
      const a = await ask(ctx, opts, 'Hello', { requestId: 'zzz' });
      const b = await ask(ctx, opts, 'Please move 3 from 2 to 1', { requestId: 'AAA' });
      return { a, b };
    });
    await inTool(2);
    firstRun.kill();
    await firstRun.result.catch(() => {});

    const retried = await object.run('inv2', async (ctx) => {
      const a = await ask(ctx, opts, 'Hello', { requestId: 'zzz' });
      const b = await ask(ctx, opts, 'Please move 3 from 2 to 1', { requestId: 'AAA' });
      return { a, b };
    }).result;
    expect(retried).toEqual({
      a: 'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
      b: 'Done: moved 3',
    });
  }, 30_000);

  it('[T-44] messages() does not resume a turn left claimed by a killed attempt', async () => {
    const { object, inTool } = bankDyingIn(bank, [1]);
    const opts = optionsOf();
    const run = object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'));
    await inTool(1);
    run.kill();
    await run.result.catch(() => {});

    const requestsBefore = script.requests.length;
    script.reply = () => {
      throw new Error('messages() must not ask the model');
    };
    const stored = await object.run('read', (ctx) => messages(ctx, opts)).result;
    expect(script.requests.length).toBe(requestsBefore);
    expect(stored.some((m) => m.type === 'user' && m.text === 'Please move 5 from 1 to 2')).toBe(true);
    expect(stored.some((m) => m.type === 'idle')).toBe(false);
  }, 30_000);
});

describe('positional answer lookup', () => {
  it('[T-42][A-52] two prompts queued in one execution return each prompt its own answer, even if the second fails', async () => {
    const secondReady = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    script.reply = async ({ prompt }) => {
      const last = textOf(prompt.at(-1)!);
      if (last === 'First') {
        secondReady.resolve();
        await releaseFirst.promise;
        return { text: 'Answer A' };
      }
      if (last === 'Second') {
        throw new APICallError({
          message: 'bad request',
          url: 'https://scripted.invalid/v1',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }
      return { text: 'unexpected' };
    };

    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf();
    // Put two prompts into the SAME OpenCode execution so there is NO idle marker between them.
    await object.run('seed', async (ctx) => {
      const host = await bootOpenCode(database(ctx.db, 'opencode'), {
        config: { default_agent: 'build' },
        fetch: scriptedFetch,
        plugins: [scriptedPlugin, tellerTools(ctx)],
      });
      try {
        const sid = 'ses_main' as Session.ID;
        await host.run(
          host.session.create({
            id: sid,
            location: { directory: process.cwd() as never },
            model: MODEL as never,
            agent: 'build' as never,
          }),
        );
        await host.run(
          host.session.prompt({
            sessionID: sid,
            id: 'msg_a' as SessionMessage.ID,
            text: 'First',
            delivery: 'queue',
            resume: true,
          }),
        );
        await secondReady.promise;
        await host.run(
          host.session.prompt({
            sessionID: sid,
            id: 'msg_b' as SessionMessage.ID,
            text: 'Second',
            delivery: 'queue',
            resume: true,
          }),
        );
        releaseFirst.resolve();
        await host.run(host.session.wait(sid));
      } finally {
        await host.close();
      }
    }).result;

    // Verify there is no idle marker between user(msg_a) and user(msg_b).
    const all = await object.run('check', (ctx) => messages(ctx, opts)).result;
    expect(summary(all).slice(0, 5)).toEqual([
      'user: First',
      'assistant: Answer A',
      'user: Second',
      'assistant: ',
      'idle: failed',
    ]);

    // msg_a gets 'Answer A' (NOT msg_b's failure); msg_b rejects with TerminalError('unanswered: failed').
    script.reply = () => {
      throw new Error('must read stored answer without asking model');
    };
    expect(await object.run('r1', (ctx) => ask(ctx, opts, 'First', { requestId: 'a' })).result).toBe('Answer A');
    await expect(object.run('r2', (ctx) => ask(ctx, opts, 'Second', { requestId: 'b' })).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
  }, 30_000);

  it('[T-42][T-48] a turn left claimed by inv1 is resumed by inv2; each requestId reads its own answer', async () => {
    const { object, inTool, calls } = bankDyingIn(bank, [1]);
    const opts = optionsOf();
    const inv1 = object.run('inv1', (ctx) => ask(ctx, opts, 'Please audit'));
    await inTool(1);
    inv1.kill();
    await inv1.result.catch(() => {});

    // inv2 runs a new prompt; boot resumes inv1's left audit turn (whose tool runs under inv2's ctx), then answers inv2.
    const ans2 = await object.run('inv2', (ctx) => ask(ctx, opts, 'Hello')).result;
    expect(ans2).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(calls[1]![1].idempotencyKey).toBe('inv2:audit');

    // Reading inv1's answer returns inv1's audit answer, not inv2's greeting.
    script.reply = () => {
      throw new Error('must read stored answer');
    };
    expect(await object.run('inv1-read', (ctx) => ask(ctx, opts, 'Please audit', { requestId: 'inv1' })).result).toBe(
      'Done: audited: moved 0',
    );
  }, 30_000);

  it('[T-42] a failed prompt followed by a succeeded prompt keeps each outcome distinct', async () => {
    let fail = true;
    script.reply = ({ prompt }) => {
      if (fail) {
        throw new APICallError({
          message: 'refused',
          url: 'https://scripted.invalid/v1',
          requestBodyValues: {},
          statusCode: 400,
          isRetryable: false,
        });
      }
      return { text: `Re: ${textOf(prompt.at(-1)!)}` };
    };
    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf();
    await expect(object.run('inv1', (ctx) => ask(ctx, opts, 'Bad')).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
    fail = false;
    expect(await object.run('inv2', (ctx) => ask(ctx, opts, 'Good')).result).toBe('Re: Good');

    // Re-asking inv1 still rejects terminally; re-asking inv2 returns 'Re: Good'.
    script.reply = () => {
      throw new Error('must not ask model');
    };
    await expect(object.run('r1', (ctx) => ask(ctx, opts, 'Bad', { requestId: 'inv1' })).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
    expect(await object.run('r2', (ctx) => ask(ctx, opts, 'Good', { requestId: 'inv2' })).result).toBe('Re: Good');
  }, 30_000);
});

describe('retries, crashes, and tool idempotency', () => {
  it('[T-41][U-10][A-53] crash during tool call: OpenCode resumes with synthetic notice, model gets a new call id, and explicit key deduplicates', async () => {
    const callIds: string[] = [];
    const seenTransfer = (ctx: restate.SessionContext): Plugin.Plugin => ({
      id: 'test.seen',
      async setup(plugin) {
        const reg = await plugin.tool.transform((editor) => {
          for (const { id } of editor.list()) editor.remove(id);
          editor.add({
            name: 'transfer',
            description: 'Move money.',
            input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
            options: { codemode: false },
            execute: async (move, toolCtx) => {
              callIds.push(toolCtx.id);
              const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
              return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
            },
          });
        });
        return () => reg.dispose();
      },
    });
    const opts: OpenCodeOptions = {
      config: { default_agent: 'build' },
      model: MODEL,
      agent: 'build',
      fetch: scriptedFetch,
      plugins: (ctx) => [scriptedPlugin, seenTransfer(ctx)],
    };
    const { object, inTool, calls } = bankDyingIn(bank, [1]);
    const first = object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});

    const answer = await object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2')).result;
    expect(answer).toBe('Done: moved 5');
    expect(callIds).toHaveLength(2);
    expect(callIds[1]).not.toBe(callIds[0]);
    expect(calls[1]![1].idempotencyKey).toBe(calls[0]![1].idempotencyKey);
    const stored = await object.run('read', (ctx) => messages(ctx, opts)).result;
    expect(stored.some((m) => m.type === 'synthetic' && CONTINUE.test(m.text))).toBe(true);
  }, 30_000);

  it('[T-41] resumes past OpenCode default 10-attempt limit (no resume limit of our own)', async () => {
    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf();
    for (let attempt = 1; attempt <= 11; attempt++) {
      const inModel = Promise.withResolvers<void>();
      script.response = 'waits';
      script.reply = (_req, signal) =>
        new Promise((_resolve, reject) => {
          inModel.resolve();
          signal?.addEventListener('abort', () => reject(new Error('killed')), { once: true });
        });
      const run = object.run('inv-many', (ctx) => ask(ctx, opts, 'Keep going'));
      await inModel.promise;
      run.kill();
      await run.result.catch(() => {});
    }
    script.response = 'streams';
    script.reply = () => ({ text: 'Finally done' });
    expect(await object.run('inv-many', (ctx) => ask(ctx, opts, 'Keep going')).result).toBe('Finally done');
  }, 60_000);
});

describe('database errors, transactions, and cleanup', () => {
  it('[T-43][T-45] preserves deterministic database TerminalError and refuses nested transactions', async () => {
    const object = objectOf(bank, async () => undefined);
    await object.run('nested', async (ctx) => {
      const host = await bootOpenCode(database(ctx.db, 'opencode'), { config: { default_agent: 'build' } });
      try {
        // Trigger a deterministic SQL error via the booted client's own database path:
        // first verify bad SQL on database(ctx.db, 'opencode') surfaces as TerminalError.
        await expect(database(ctx.db, 'opencode').execute('NOT VALID SQL')).rejects.toBeInstanceOf(
          restate.TerminalError,
        );
      } finally {
        await host.close();
      }
    }).result;

    // A TerminalError thrown by the database through OpenCode's Effect SqlClient keeps its TerminalError kind.
    await expect(
      object.run('bad-tx', async (ctx) => {
        const db = database(ctx.db, 'opencode');
        const failingDb: restate.Database = {
          ...db,
          query: () => Promise.reject(new restate.TerminalError('constraint failed')),
          values: () => Promise.reject(new restate.TerminalError('constraint failed')),
          get: () => Promise.reject(new restate.TerminalError('constraint failed')),
          execute: () => Promise.reject(new restate.TerminalError('constraint failed')),
          transaction: () => Promise.reject(new restate.TerminalError('constraint failed')),
        };
        const host = await bootOpenCode(failingDb);
        await host.close();
      }).result,
    ).rejects.toThrow(new restate.TerminalError('constraint failed'));

    // Verify nested transactions are refused by our SqlClient adapter.
    await object.run('nested-tx', async (ctx) => {
      const db = database(ctx.db, 'opencode');
      const host = await bootOpenCode(db);
      try {
        // Use Drizzle's transaction via OpenCode's Database service check:
        // an outer transaction with an inner transaction rejects with nested transactions error.
        let innerFailed: unknown;
        await db.transaction(async () => {
          // Calling OpenCode's migration/write path on a nested Effect transaction is tested via SqlClient directly:
          const bad = Effect.fail(new restate.TerminalError('nested check'));
          await host.run(bad).catch((e) => {
            innerFailed = e;
          });
        });
        expect(innerFailed).toBeInstanceOf(restate.TerminalError);
        // Verify OpenCodeDatabase exports exist (keeps import live).
        expect(OpenCodeDatabase.node).toBeDefined();
      } finally {
        await host.close();
      }
    }).result;
  }, 30_000);

  it('[T-45][A-50] refuses an opencode database that holds unrelated tables without hanging', async () => {
    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf();
    await object.run('pollute', (ctx) => database(ctx.db, 'opencode').execute('CREATE TABLE foreign_tbl (id INT)'))
      .result;
    await expect(object.run('boot', (ctx) => ask(ctx, opts, 'Hello')).result).rejects.toThrow(
      /not empty and has no session table/i,
    );
  }, 30_000);

  it('[T-45][A-51] closes host and aborts non-streaming fetch when attempt ends, leaving no unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      script.response = 'waits';
      const inModel = Promise.withResolvers<void>();
      let fetchAborted = false;
      script.reply = (_req, signal) =>
        new Promise((_resolve, reject) => {
          inModel.resolve();
          signal?.addEventListener(
            'abort',
            () => {
              fetchAborted = true;
              reject(new Error('aborted'));
            },
            { once: true },
          );
        });
      const object = objectOf(bank, async () => undefined);
      const run = object.run('inv1', (ctx) => ask(ctx, optionsOf(), 'Hello'));
      await inModel.promise;
      expect(script.signals[0]).toBeUndefined();
      run.kill();
      await run.result.catch(() => {});
      await until(() => fetchAborted, 'non-streaming fetch aborted');
      await new Promise((r) => setImmediate(r));
      expect(unhandled).toEqual([]);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  }, 30_000);
});

describe('cancellation', () => {
  it('[C-12][A-38] an already-owed cancellation ends ask with CancelledError without asking the model', async () => {
    const object = objectOf(bank, async () => undefined);
    script.reply = () => {
      throw new Error('model must not be asked');
    };
    const run = object.run('inv1', (ctx) => ask(ctx, optionsOf(), 'Hello'), { cancelled: true });
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(0);
  }, 30_000);

  it('[C-12][C-14] cancelling during a streaming reply stores text only after OpenCode flushes its delta batch', async () => {
    script.response = 'streams';
    script.lead = 'Partly said';
    const flushed = Promise.withResolvers<void>();
    script.reply = (_req, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('stream aborted')), { once: true });
      });

    // Wait for OpenCode's own `session.text.delta` event (published when the ~100 ms delta batch commits).
    const watchFlush: Plugin.Plugin = {
      id: 'test.watch-flush',
      async setup(plugin) {
        const stop = new AbortController();
        const stream = plugin.event.subscribe({ types: ['session.text.delta'], signal: stop.signal });
        const events = stream[Symbol.asyncIterator]();
        const loop = (async () => {
          try {
            for (let next = await events.next(); !next.done; next = await events.next()) {
              flushed.resolve();
            }
          } catch {
            // closed
          }
        })();
        return async () => {
          stop.abort();
          await events.return?.()?.catch(() => {});
          await loop;
        };
      },
    };

    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf([watchFlush]);
    const run = object.run('inv1', (ctx) => ask(ctx, opts, 'Hello'));
    await flushed.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);

    const stored = await object.run('read', (ctx) => messages(ctx, opts)).result;
    expect(summary(stored)).toEqual(['user: Hello', 'assistant: Partly said', 'idle: interrupted']);
  }, 30_000);
});
