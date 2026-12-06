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
import { MODEL, script, scriptedFetch, scriptedPlugin, textOf } from './fakes/opencode.ts';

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

function writePlanted(path: string, content: string) {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, content);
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

  const files: [string, string][] = [
    [join(work, 'opencode.json'), JSON.stringify({ instructions: [MARKERS.projectConfig] })],
    [join(work, 'AGENTS.md'), MARKERS.projectAgents],
    [join(work, 'CLAUDE.md'), MARKERS.projectClaude],
    [
      join(work, '.opencode/skills/proj-skill/SKILL.md'),
      `---\nname: proj-skill\ndescription: ${MARKERS.projectSkill}\n---\n${MARKERS.projectSkill}\n`,
    ],
    [
      join(work, '.claude/skills/claude-skill/SKILL.md'),
      `---\nname: claude-skill\ndescription: ${MARKERS.claudeSkill}\n---\n${MARKERS.claudeSkill}\n`,
    ],
    [
      join(work, '.agents/skills/agents-skill/SKILL.md'),
      `---\nname: agents-skill\ndescription: ${MARKERS.agentsSkill}\n---\n${MARKERS.agentsSkill}\n`,
    ],
    [join(xdgConfig, 'opencode/opencode.json'), JSON.stringify({ instructions: [MARKERS.globalConfig] })],
    [join(xdgConfig, 'opencode/AGENTS.md'), MARKERS.globalAgents],
    [
      join(xdgConfig, 'opencode/skills/global-skill/SKILL.md'),
      `---\nname: global-skill\ndescription: ${MARKERS.globalSkill}\n---\n${MARKERS.globalSkill}\n`,
    ],
    [join(xdgData, 'opencode/auth.json'), JSON.stringify({ openai: { type: 'api', key: MARKERS.authSecret } })],
  ];
  for (const [path, content] of files) writePlanted(path, content);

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
    const { answer, credentials, sessions, dumpAll } = await o.run('inv1', async (ctx) => {
      const db = database(ctx.db, 'opencode');
      const reply = await ask(ctx, opts, 'Hello');
      const tables = await db.query<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'",
      );
      const rows = await Promise.all(
        tables.map(({ name }) => db.query<Record<string, unknown>>(`SELECT * FROM "${name}"`)),
      );
      return {
        answer: reply,
        credentials: await db.query<Record<string, unknown>>('SELECT * FROM credential'),
        sessions: await db.query<Record<string, unknown>>('SELECT * FROM session_v2'),
        dumpAll: JSON.stringify(rows),
      };
    }).result;

    expect(answer).toBe('ok');
    expect(script.requests.length).toBeGreaterThanOrEqual(1);
    for (const req of [...script.requests, ...script.titles]) {
      const dump = [...req.prompt.map((m) => `${m.role}:${textOf(m)}`), ...req.tools].join('\n');
      for (const [label, marker] of Object.entries(MARKERS)) expect(dump, `leaked ${label}`).not.toContain(marker);
      expect(dump, 'leaked working directory / environment block').not.toContain(tempRoot);
      expect(dump, 'leaked process.cwd()').not.toContain(process.cwd());
      expect(dump, 'leaked <env> environment block').not.toContain('<env>');
    }
    expect(JSON.stringify(credentials)).not.toContain(MARKERS.authSecret);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]!.directory).toBe('/');
    expect(dumpAll, 'stored database row leaked tempRoot').not.toContain(tempRoot);
    expect(dumpAll, 'stored database row leaked process.cwd()').not.toContain(process.cwd());
  }, 30_000);
});
