// The slow service of test/slow-opencode.ts (OpenCode), offline.
import * as restate from '@restatedev/sessions';
import { describe, expect, it } from 'vitest';
import { answer, chat, history, slowOpenCode } from './slow-opencode.ts';
import { asked, attempts } from './fakes/slow.ts';
import { objectOf } from './attempt.ts';

describe('the slow service of OpenCode', () => {
  it('answers a turn in one model request, which asked lists', async () => {
    const from = asked.length;
    const object = objectOf(slowOpenCode, async () => undefined);
    const answered = await object.run('inv1', (ctx) => answer(ctx, 'Hello', { seconds: 0.3 })).result;
    expect(answered).toMatch(/^Answered after 0.3 s \(request \d+ of this process\)$/);
    expect(asked.slice(from)).toEqual([
      {
        text: expect.stringContaining('Hello'),
        key: 'k',
        users: 1,
        began: expect.any(Number),
        ended: expect.any(Number),
        how: 'answered',
      },
    ]);
    expect(asked[from]!.ended! - asked[from]!.began).toBeGreaterThanOrEqual(290);
  }, 30_000);

  it('takes a turn of its own settings, counts its attempt, and reads the conversation back', async () => {
    const object = objectOf(slowOpenCode, async () => undefined);
    const answered = await object.run('turn-own', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05 })).result;
    expect(answered).toMatch(/^Answered after 0.05 s/);
    expect(attempts['turn-own']).toBe(1);
    const read = (await object.run('read-own', (ctx) => history(ctx)).result).filter(
      (m) => m.role === 'user' || m.role === 'assistant',
    );
    expect(read).toEqual([
      { role: 'user', text: 'Hi' },
      { role: 'assistant', text: answered },
    ]);
  }, 30_000);

  it('with a model that fails (400), fails the invocation with a TerminalError', async () => {
    const object = objectOf(slowOpenCode, async () => undefined);
    const run = object.run('turn-fails', (ctx) => chat(ctx, { text: 'Hi', seconds: 0.05, fails: true }));
    await expect(run.result).rejects.toThrow(restate.TerminalError);
    await expect(run.result).rejects.toThrow('unanswered: failed');
  }, 30_000);
});
