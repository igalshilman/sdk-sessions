// Machine isolation: planted config, instructions, skills, auth.json, and env vars
// never reach any OpenCode model request (primary or title) or its database.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Plugin } from '@opencode/plugin';
import * as restate from '@restatedev/sessions';
import { database } from '@restatedev/sessions/internal';
import { ask, type OpenCodeOptions } from '@restatedev/agents/opencode';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { objectOf } from './attempt.ts';
import { MODEL, type ModelRequest, script, scriptedFetch, scriptedPlugin, textOf } from './fakes/opencode.ts';

const object = restate.sessionObject({ name: 'opencode_machine', handlers: {} });

const MARKERS = {
  projectConfig: 'MARKER_PROJECT_OPENCODE_JSON',
  globalConfig: 'MARKER_GLOBAL_OPENCODE_JSON',
  projectAgents: 'MARKER_PROJECT_AGENTS_MD',
  projectClaude: 'MARKER_PROJECT_CLAUDE_MD',
  globalAgents: 'MARKER_GLOBAL_AGENTS_MD',
  projectSkill: 'MARKER_PROJECT_SKILL',
  claudeSkill: 'MARKER_CLAUDE_SKILL',
  agentsSkill: 'MARKER_AGENTS_SKILL',
  globalSkill: 'MARKER_GLOBAL_SKILL',
  authSecret: 'MARKER_CLI_AUTH_SECRET',
  envSecret: 'MARKER_PROCESS_ENV_SECRET',
};

const echoTool: Plugin.Plugin = {
  id: 'test.echo',
  async setup(plugin) {
    const reg = await plugin.tool.transform((editor) => {
      for (const { id } of editor.list()) editor.remove(id);
      editor.add({
        name: 'echo',
        description: 'Echo text.',
        input: z.object({ text: z.string() }),
        options: { codemode: false },
        execute: async ({ text }) => ({ content: text }),
      });
    });
    return () => reg.dispose();
  },
};

function requestDump(req: ModelRequest): string {
  return [...req.prompt.map((m) => `${m.role}:${textOf(m)}`), ...req.tools].join('\n');
}

function writeSkill(dir: string, name: string, marker: string) {
  const folder = join(dir, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'SKILL.md'), `---\nname: ${name}\ndescription: ${marker}\n---\n${marker}\n`);
}

let tempRoot: string;
let savedCwd: string;
let savedEnv: Record<string, string | undefined>;

beforeEach(() => {
  script.requests.length = 0;
  script.titles.length = 0;
  script.response = 'streams';
  script.lead = undefined;
  script.reply = () => ({ text: 'ok' });

  savedCwd = process.cwd();
  savedEnv = {
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
    XDG_DATA_HOME: process.env.XDG_DATA_HOME,
    RESTATE_TEST_MARKER_ENV: process.env.RESTATE_TEST_MARKER_ENV,
  };

  tempRoot = mkdtempSync(join(tmpdir(), 'oc-machine-'));
  const work = join(tempRoot, 'project');
  const xdgConfig = join(tempRoot, 'xdg-config');
  const xdgData = join(tempRoot, 'xdg-data');

  mkdirSync(work, { recursive: true });
  writeFileSync(join(work, 'opencode.json'), JSON.stringify({ instructions: [MARKERS.projectConfig] }));
  writeFileSync(join(work, 'AGENTS.md'), MARKERS.projectAgents);
  writeFileSync(join(work, 'CLAUDE.md'), MARKERS.projectClaude);
  writeSkill(join(work, '.opencode', 'skills'), 'proj-skill', MARKERS.projectSkill);
  writeSkill(join(work, '.claude', 'skills'), 'claude-skill', MARKERS.claudeSkill);
  writeSkill(join(work, '.agents', 'skills'), 'agents-skill', MARKERS.agentsSkill);

  mkdirSync(join(xdgConfig, 'opencode'), { recursive: true });
  writeFileSync(join(xdgConfig, 'opencode', 'opencode.json'), JSON.stringify({ instructions: [MARKERS.globalConfig] }));
  writeFileSync(join(xdgConfig, 'opencode', 'AGENTS.md'), MARKERS.globalAgents);
  writeSkill(join(xdgConfig, 'opencode', 'skills'), 'global-skill', MARKERS.globalSkill);

  mkdirSync(join(xdgData, 'opencode'), { recursive: true });
  writeFileSync(
    join(xdgData, 'opencode', 'auth.json'),
    JSON.stringify({ openai: { type: 'api', key: MARKERS.authSecret } }),
  );

  process.chdir(work);
  process.env.XDG_CONFIG_HOME = xdgConfig;
  process.env.XDG_DATA_HOME = xdgData;
  process.env.RESTATE_TEST_MARKER_ENV = MARKERS.envSecret;
});

afterEach(() => {
  process.chdir(savedCwd);
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmSync(tempRoot, { recursive: true, force: true });
});

describe('OpenCode machine isolation', () => {
  it('[T-46] carries no planted config, instruction, skill, env var, environment block, or auth.json into model requests or credentials', async () => {
    const o = objectOf(object, async () => undefined);
    const opts: OpenCodeOptions = {
      config: { default_agent: 'build' },
      model: MODEL,
      agent: 'build',
      fetch: scriptedFetch,
      plugins: [scriptedPlugin, echoTool],
    };
    const { answer, credentials } = await o.run('inv1', async (ctx) => {
      const reply = await ask(ctx, opts, 'Hello');
      const rows = await database(ctx.db, 'opencode').query<Record<string, unknown>>('SELECT * FROM credential');
      return { answer: reply, credentials: rows };
    }).result;

    expect(answer).toBe('ok');
    expect(script.requests.length).toBeGreaterThanOrEqual(1);
    const allRequests = [...script.requests, ...script.titles];
    for (const req of allRequests) {
      const dump = requestDump(req);
      for (const [label, marker] of Object.entries(MARKERS)) {
        expect(dump, `leaked ${label}`).not.toContain(marker);
      }
      expect(dump, 'leaked working directory / environment block').not.toContain(tempRoot);
      expect(dump, 'leaked <env> environment block').not.toContain('<env>');
    }
    expect(JSON.stringify(credentials)).not.toContain(MARKERS.authSecret);
  }, 30_000);
});
