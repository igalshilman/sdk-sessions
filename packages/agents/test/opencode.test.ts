// OpenCode integration unit tests: turns, idempotency, retries, positional answer lookup,
// database errors, cancellation, attempt end, suspension, and cleanup.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APICallError } from '@ai-sdk/provider';
import type { Session } from '@opencode/core/session';
import type { SessionMessage } from '@opencode/core/session/message';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { ask, messages, type OpenCodeMessage, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { bootOpenCode } from '../src/opencode/host.ts';
import { sqlClientLayer, unwrapTerminal } from '../src/opencode/sql.ts';
import { Cause, Effect, Exit, Fiber } from 'effect';
import { SqlClient } from 'effect/sql';
import { SqlError } from 'effect/sql/SqlError';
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
  if (text.includes(plantedDir) || text.includes('<env>')) throw new Error('model request leaked environment block');
}

function apiError(statusCode: number, message: string, isRetryable = false) {
  return new APICallError({
    message,
    url: 'https://scripted.invalid/v1',
    requestBodyValues: {},
    statusCode,
    isRetryable,
  });
}

function tellerTools(ctx: restate.SessionContext, onCallId?: (id: string) => void): Plugin.Plugin {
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
          execute: async (move, toolCtx) => {
            onCallId?.(toolCtx.id);
            const idempotencyKey = `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`;
            return { content: await ctx.rpc(books, 'main', { idempotencyKey }).transfer(move) };
          },
        });
        editor.add({
          name: 'audit',
          description: 'Audit books.',
          input: z.object({}),
          options: { codemode: false },
          execute: async () => {
            const out = await ctx
              .rpc(books, 'main', { idempotencyKey: `${ctx.request.id}:audit` })
              .transfer({ from: 0, to: 0, amount: 0 });
            return { content: `audited: ${out}` };
          },
        });
      });
      return () => reg.dispose();
    },
  };
}

function optionsOf(extra: Plugin.Plugin[] = [], onCallId?: (id: string) => void): OpenCodeOptions {
  return {
    config: { default_agent: 'build' },
    model: MODEL,
    agent: 'build',
    fetch: scriptedFetch,
    plugins: (ctx) => [scriptedPlugin, tellerTools(ctx, onCallId), ...extra],
  };
}

function summary(all: OpenCodeMessage[]): string[] {
  return all.flatMap((m) => {
    if (m.type === 'user') return [`user: ${m.text}`];
    if (m.type === 'assistant') {
      return [`assistant: ${m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])).join('')}`];
    }
    return m.type === 'idle' ? [`idle: ${m.outcome}`] : [];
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
  it('[T-2][T-6][T-9][T-41][T-44][A-53] runs a teller turn, stores history in the opencode database, and reads [] on a fresh key', async () => {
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
    await object.run('inv1', (ctx) => ask(ctx, opts, 'Hello', { requestId: 'zzz' })).result;
    const twoAsks = async (ctx: restate.SessionContext) => ({
      a: await ask(ctx, opts, 'Hello', { requestId: 'zzz' }),
      b: await ask(ctx, opts, 'Please move 3 from 2 to 1', { requestId: 'AAA' }),
    });
    const firstRun = object.run('inv2', twoAsks);
    await inTool(2);
    firstRun.kill();
    await firstRun.result.catch(() => {});

    expect(await object.run('inv2', twoAsks).result).toEqual({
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
  it('[T-42][A-55] two prompts queued in one execution return each prompt its own answer, even if the second fails', async () => {
    const secondReady = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();
    script.reply = async ({ prompt }) => {
      const last = textOf(prompt.at(-1)!);
      if (last === 'First') {
        secondReady.resolve();
        await releaseFirst.promise;
        return { text: 'Answer A' };
      }
      if (last === 'Second') throw apiError(400, 'bad request');
      return { text: 'unexpected' };
    };

    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf();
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
            location: { directory: '/' as never },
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

    const all = await object.run('check', (ctx) => messages(ctx, opts)).result;
    expect(summary(all).slice(0, 5)).toEqual([
      'user: First',
      'assistant: Answer A',
      'user: Second',
      'assistant: ',
      'idle: failed',
    ]);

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

    expect(await object.run('inv2', (ctx) => ask(ctx, opts, 'Hello')).result).toBe(
      'Ask me to "move 5 from 1 to 2", or to "audit" the books.',
    );
    expect(calls[1]![1].idempotencyKey).toBe('inv2:audit');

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
      if (fail) throw apiError(400, 'refused');
      return { text: `Re: ${textOf(prompt.at(-1)!)}` };
    };
    const object = objectOf(bank, async () => undefined);
    const opts = optionsOf();
    await expect(object.run('inv1', (ctx) => ask(ctx, opts, 'Bad')).result).rejects.toThrow(
      new restate.TerminalError('unanswered: failed'),
    );
    fail = false;
    expect(await object.run('inv2', (ctx) => ask(ctx, opts, 'Good')).result).toBe('Re: Good');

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
  it('[T-41][U-10][A-56] crash during tool call: OpenCode resumes with synthetic notice, model gets a new call id, and explicit key deduplicates', async () => {
    const callIds: string[] = [];
    const opts = optionsOf([], (id) => callIds.push(id));
    const { object, inTool, calls } = bankDyingIn(bank, [1]);
    const first = object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});

    expect(await object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2')).result).toBe('Done: moved 5');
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

const failTerminal = () => Promise.reject(new restate.TerminalError('constraint failed'));
const failureOf = <A, E>(exit: Exit.Exit<A, E>) => (Exit.isFailure(exit) ? Cause.squash(exit.cause) : undefined);

describe('database errors, transactions, and cleanup', () => {
  it('[T-43][T-45] preserves deterministic database TerminalError and refuses nested transactions', async () => {
    const object = objectOf(bank, async () => undefined);
    await expect(
      object.run('bad-tx', async (ctx) => {
        const failingDb: restate.Database = {
          ...database(ctx.db, 'opencode'),
          query: failTerminal,
          values: failTerminal,
          get: failTerminal,
          execute: failTerminal,
          transaction: failTerminal,
        };
        const host = await bootOpenCode(failingDb);
        await host.close();
      }).result,
    ).rejects.toThrow(new restate.TerminalError('constraint failed'));

    await object.run('nested-tx', async (ctx) => {
      const db = database(ctx.db, 'opencode');
      await db.execute('CREATE TABLE tx_test (v TEXT NOT NULL)');
      const runSql = <A, E>(eff: Effect.Effect<A, E, SqlClient.SqlClient>) =>
        Effect.runPromiseExit(eff.pipe(Effect.provide(sqlClientLayer(db))));

      // 1. Commit: writes persist.
      const committed = await runSql(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(sql.unsafe("INSERT INTO tx_test (v) VALUES ('ok')").pipe(Effect.as('done'))),
        ),
      );
      expect(Exit.isSuccess(committed) && committed.value).toBe('done');
      expect(await db.query('SELECT v FROM tx_test')).toEqual([{ v: 'ok' }]);

      // 2. Rollback on failure: writes are rolled back and the effect's own failure comes out unchanged.
      const failed = await runSql(
        Effect.flatMap(SqlClient.SqlClient, (sql) =>
          sql.withTransaction(
            sql.unsafe("INSERT INTO tx_test (v) VALUES ('rolled-back')").pipe(Effect.andThen(Effect.fail('boom'))),
          ),
        ),
      );
      expect(failureOf(failed)).toBe('boom');
      expect(await db.query('SELECT v FROM tx_test')).toEqual([{ v: 'ok' }]);

      // 3. Rollback on interruption: fiber interruption rolls the transaction back before completing.
      const entered = Promise.withResolvers<void>();
      const interrupted = await runSql(
        Effect.gen(function* () {
          const sql = yield* SqlClient.SqlClient;
          const fiber = yield* sql
            .withTransaction(
              sql.unsafe("INSERT INTO tx_test (v) VALUES ('interrupted')").pipe(
                Effect.tap(() => Effect.sync(() => entered.resolve())),
                Effect.andThen(Effect.never),
              ),
            )
            .pipe(Effect.forkChild);
          yield* Effect.promise(() => entered.promise);
          yield* Fiber.interrupt(fiber);
        }),
      );
      expect(Exit.isSuccess(interrupted)).toBe(true);
      expect(await db.query('SELECT v FROM tx_test')).toEqual([{ v: 'ok' }]);

      // 4. Nested transactions are refused as a SqlError.
      const nestedErr = failureOf(
        await runSql(
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(sql.withTransaction(Effect.void))),
        ),
      );
      expect(nestedErr).toBeInstanceOf(SqlError);
      expect(String(nestedErr)).toMatch(/nested transactions are not supported/);

      // 5. Commit failure surfaces as a SqlError (and preserves TerminalError via unwrapTerminal).
      const commitFailDb: restate.Database = {
        ...db,
        transaction: (body) =>
          db.transaction(async (tx) => {
            await body(tx);
            throw new restate.TerminalError('commit rejected');
          }),
      };
      const commitErr = failureOf(
        await Effect.runPromiseExit(
          Effect.flatMap(SqlClient.SqlClient, (sql) => sql.withTransaction(Effect.succeed('body-ok'))).pipe(
            Effect.provide(sqlClientLayer(commitFailDb)),
          ),
        ),
      );
      expect(commitErr).toBeInstanceOf(SqlError);
      expect(unwrapTerminal(commitErr)).toEqual(new restate.TerminalError('commit rejected'));
    }).result;
  }, 30_000);

  it('[T-45][A-53] refuses an opencode database that holds unrelated tables without hanging', async () => {
    const object = objectOf(bank, async () => undefined);
    await object.run('pollute', (ctx) => database(ctx.db, 'opencode').execute('CREATE TABLE foreign_tbl (id INT)'))
      .result;
    await expect(object.run('boot', (ctx) => ask(ctx, optionsOf(), 'Hello')).result).rejects.toThrow(
      /not empty and has no session table/i,
    );
  }, 30_000);

  it('[T-45][A-54] closes host and aborts non-streaming fetch when attempt ends, leaving no unhandled rejection', async () => {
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
  it('[C-12] an already-owed cancellation ends ask with CancelledError without asking the model', async () => {
    const object = objectOf(bank, async () => undefined);
    script.reply = () => {
      throw new Error('model must not be asked');
    };
    const run = object.run('inv1', (ctx) => ask(ctx, optionsOf(), 'Hello'), { cancelled: true });
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(0);
  }, 30_000);

  it('[C-7][C-12][A-54] an attempt that starts cancelled ends the claimed turn as interrupted without a model request so the next message does not resume it', async () => {
    const callIds: string[] = [];
    const opts = optionsOf([], (id) => callIds.push(id));
    const { object, inTool, calls } = bankDyingIn(bank, [1]);

    // Attempt 1 of inv1 enters transfer (callee key inv1:transfer:1:2:5) and dies before returning.
    const first = object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});
    expect(calls).toHaveLength(1);
    expect(calls[0]![1].idempotencyKey).toBe('inv1:transfer:1:2:5');

    // Attempt 2 starts cancelled (suspended or between attempts): ends the claimed turn as interrupted without asking the model.
    const requestsBeforeCancel = script.requests.length;
    await expect(
      object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'), { cancelled: true }).result,
    ).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests.length).toBe(requestsBeforeCancel);

    // Next invocation inv2's message is answered alone: the cancelled turn is not resumed, its tool is not run again, callee reached once.
    const ans2 = await object.run('inv2', (ctx) => ask(ctx, opts, 'Hello')).result;
    expect(ans2).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(script.requests.length).toBe(requestsBeforeCancel + 1);
    expect(callIds).toHaveLength(1);
    expect(calls).toHaveLength(1);

    // History shows the cancelled turn ended as interrupted (with its cut-off tool call marked error) before inv2.
    const stored = await object.run('read', (ctx) => messages(ctx, optionsOf())).result;
    const inv1Idx = stored.findIndex((m) => m.id === 'msg_inv1');
    const inv2Idx = stored.findIndex((m) => m.id === 'msg_inv2');
    expect(inv1Idx).toBeGreaterThanOrEqual(0);
    expect(inv2Idx).toBeGreaterThan(inv1Idx);
    const inv1Slice = stored.slice(inv1Idx + 1, inv2Idx);
    expect(inv1Slice.some((m) => m.type === 'idle' && m.outcome === 'interrupted')).toBe(true);
    const cutTool = inv1Slice.flatMap((m) => (m.type === 'assistant' ? m.content : [])).find((p) => p.type === 'tool');
    expect(cutTool?.type === 'tool' && cutTool.state.status).toBe('error');

    // Re-asking under the cancelled turn's requestId rejects terminally as unanswered: interrupted.
    await expect(
      object.run('again', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2', { requestId: 'inv1' })).result,
    ).rejects.toMatchObject({ message: 'unanswered: interrupted' });
  }, 30_000);

  it('[T-48][U-10][A-56] a turn left by an invocation killed and never retried is resumed by the next invocation under its new call id and invocation id', async () => {
    const callIds: string[] = [];
    const opts = optionsOf([], (id) => callIds.push(id));
    const { object, inTool, calls } = bankDyingIn(bank, [1]);

    // Invocation inv1 enters transfer and is killed (never retried, never cancelled).
    const first = object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'));
    await inTool(1);
    first.kill();
    await first.result.catch(() => {});
    expect(calls).toHaveLength(1);
    expect(calls[0]![1].idempotencyKey).toBe('inv1:transfer:1:2:5');

    // Next invocation inv2 boots OpenCode: SessionRestart resumes inv1's left turn, re-running transfer under a
    // new call id AND inv2's ctx.request.id.
    const ans2 = await object.run('inv2', (ctx) => ask(ctx, opts, 'Hello')).result;
    expect(ans2).toBe('Ask me to "move 5 from 1 to 2", or to "audit" the books.');
    expect(callIds).toHaveLength(2);
    expect(callIds[1]).not.toBe(callIds[0]);
    expect(calls).toHaveLength(2);
    expect(calls[1]![1].idempotencyKey).toBe('inv2:transfer:1:2:5');

    // inv1's resumed turn finished in history before inv2's message was answered.
    script.reply = () => {
      throw new Error('must read stored answer');
    };
    expect(
      await object.run('read', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2', { requestId: 'inv1' })).result,
    ).toBe('Done: moved 5');
  }, 30_000);

  it('[C-12][C-14] cancelling during a streaming reply stores text only after OpenCode flushes its delta batch', async () => {
    script.response = 'streams';
    script.lead = 'Partly said';
    const flushed = Promise.withResolvers<void>();
    script.reply = (_req, signal) =>
      new Promise((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new Error('stream aborted')), { once: true });
      });

    const watchFlush: Plugin.Plugin = {
      id: 'test.watch-flush',
      async setup(plugin) {
        const stop = new AbortController();
        const stream = plugin.event.subscribe({ types: ['session.text.delta'], signal: stop.signal });
        const loop = (async () => {
          try {
            for await (const _ of stream) flushed.resolve();
          } catch {
            // Aborted on teardown.
          }
        })();
        return async () => {
          stop.abort();
          await loop;
        };
      },
    };

    const object = objectOf(bank, async () => undefined);
    const run = object.run('inv1', (ctx) => ask(ctx, optionsOf([watchFlush]), 'Tell me a story'));
    await flushed.promise;
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);

    const stored = await object.run('read', (ctx) => messages(ctx, optionsOf())).result;
    const text = stored.flatMap((m) =>
      m.type === 'assistant' ? m.content.flatMap((c) => (c.type === 'text' ? [c.text] : [])) : [],
    );
    expect(text.join('')).toContain('Partly said');
  }, 30_000);

  it('[C-12][C-13] window 1: cancel after execute.before, before tool.execute issues its call: ends promptly cancelled without calling callee or asking model again', async () => {
    const rpcCalls: string[] = [];
    const inBefore = Promise.withResolvers<void>();
    const releaseBefore = Promise.withResolvers<void>();
    const hookPlugin: Plugin.Plugin = {
      id: 'test.cancel-before-tool',
      async setup(plugin) {
        const reg = await plugin.tool.hook('execute.before', async () => {
          inBefore.resolve();
          await releaseBefore.promise;
        });
        return () => reg.dispose();
      },
    };
    const toolPlugin = (ctx: restate.SessionContext): Plugin.Plugin => ({
      id: 'test.slow-call-tool',
      async setup(plugin) {
        const reg = await plugin.tool.transform((editor) => {
          for (const { id } of editor.list()) editor.remove(id);
          editor.add({
            name: 'transfer',
            description: 'Move money',
            input: z.object({ from: z.number(), to: z.number(), amount: z.number() }),
            options: { codemode: false },
            execute: async (move, toolCtx) => {
              // Read signal as a well-behaved OpenCode tool does.
              void toolCtx.signal;
              rpcCalls.push(`${move.from}->${move.to}:${move.amount}`);
              const moved = await ctx
                .rpc(books, 'main', {
                  idempotencyKey: `${ctx.request.id}:transfer:${move.from}:${move.to}:${move.amount}`,
                })
                .transfer(move);
              return { content: moved };
            },
          });
        });
        return () => reg.dispose();
      },
    });

    // Callee never answers: a call made after cancellation would never be cancelled and would stall.
    const object = objectOf(bank, () => new Promise(() => {}));
    const opts: OpenCodeOptions = {
      config: { default_agent: 'build' },
      fetch: scriptedFetch,
      model: MODEL,
      agent: 'build',
      plugins: (ctx) => [scriptedPlugin, toolPlugin(ctx), hookPlugin],
    };
    const run = object.run('inv1', (ctx) => ask(ctx, opts, 'Please move 5 from 1 to 2'));
    await inBefore.promise;
    const cancelledAt = performance.now();
    run.cancel();
    releaseBefore.resolve();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(performance.now() - cancelledAt).toBeLessThan(1_500);
    expect(rpcCalls).toEqual([]);
    expect(script.requests).toHaveLength(1);
  }, 30_000);

  it('[C-6][C-12] window 2: cancel while tool awaits its call with Session.interrupt delayed: ends cancelled without asking model again', async () => {
    const { object, inTool } = bankDyingIn(bank, [1]);
    const opts = optionsOf();
    const run = object.run('inv1', (ctx) => {
      // Forward signal.aborted/reason immediately, but delay abort listeners so ctx.rpc rejects before Session.interrupt runs.
      const delayedCtx: restate.SessionContext = Object.assign(Object.create(Object.getPrototypeOf(ctx)), ctx, {
        stoppable: <T>(fn: (signal: AbortSignal) => Promise<T>) =>
          ctx.stoppable((real) => {
            const proxy = new Proxy(real, {
              get(target, prop) {
                if (prop === 'addEventListener') {
                  return (...args: Parameters<AbortSignal['addEventListener']>) => {
                    const [type, listener, options] = args;
                    if (type !== 'abort' || !listener) return target.addEventListener(...args);
                    return target.addEventListener(
                      'abort',
                      (ev) => {
                        setTimeout(() => {
                          if (typeof listener === 'function') listener.call(target, ev);
                          else listener.handleEvent(ev);
                        }, 100);
                      },
                      options,
                    );
                  };
                }
                const value: unknown = Reflect.get(target, prop, target);
                return typeof value === 'function' ? value.bind(target) : value;
              },
            });
            return fn(proxy);
          }),
      });
      return ask(delayedCtx, opts, 'Please move 5 from 1 to 2');
    });
    await inTool(1);
    run.cancel();
    await expect(run.result).rejects.toBeInstanceOf(restate.CancelledError);
    expect(script.requests).toHaveLength(1);
  }, 30_000);
});
