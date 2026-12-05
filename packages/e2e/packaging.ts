// The packages as a user installs them: @restatedev/sessions, its addon's package
// for this machine, and @restatedev/agents packed (pnpm pack, which builds their
// JavaScript), checked (publint, and Are the Types Wrong?), then installed
// with npm into a new project with pi's harness. Every tarball carries the
// licence. A database opens through the addon, a handler runs attempt by
// attempt as docs/sessions/testing.md shows, `withPi` with a pi tool
// (`defineTool`, its parameters from pi-schema) loads and type-checks in a
// session object, and the install is weighed.
//
//   pnpm --filter @restatedev/sessions build:dist   # the addon as a package ships it
//   pnpm --filter e2e packaging
//
// PACKAGES=<dir> takes the tarballs there instead, every platform's addon
// among them, as the CI packs them (.github/workflows/packages.yml).
import { execFileSync, type ExecFileSyncOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { platform } from '../sessions/src/platform.ts';

const root = new URL('../../', import.meta.url).pathname;
const bin = (name: string) => join(root, 'node_modules/.bin', name);
const run = (file: string, args: string[], options: ExecFileSyncOptions = {}) =>
  execFileSync(file, args, { stdio: 'inherit', ...options });
const output = (file: string, args: string[], cwd: string) =>
  execFileSync(file, args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

// Kept if a check fails, to look into.
const at = mkdtempSync(join(tmpdir(), 'restate-packaging-'));
console.log(`in ${at}`);

// Packed, as published: the JavaScript in dist/, and the exports to it.
const packages = process.env.PACKAGES ?? at;
if (!process.env.PACKAGES) {
  const addon = `./packages/sessions/npm/${platform()}`;
  const filters = ['@restatedev/sessions', '@restatedev/agents', addon].flatMap((name) => ['--filter', name]);
  run('pnpm', [...filters, 'pack', '--pack-destination', at], { cwd: root, stdio: ['ignore', 'ignore', 'inherit'] });
}
// A tarball is named after its package, scope and all: restatedev-sessions-<version>.tgz.
const tarballs = readdirSync(packages).filter((name) => name.endsWith('.tgz'));
const packed = (name: string) => name.replace(/^@/, '').replace('/', '-');
const tarball = (name: string) =>
  join(
    packages,
    tarballs.find((t) => t.slice(0, t.lastIndexOf('-')) === packed(name))!,
  );
// Each platform's addon, which npm installs on its platform alone.
const addons = Object.fromEntries(
  tarballs
    .filter((t) => t.startsWith('restatedev-sessions-') && !/^restatedev-sessions-\d/.test(t))
    .map((t) => [`@restatedev/${t.slice('restatedev-'.length, t.lastIndexOf('-'))}`, `file:${join(packages, t)}`]),
);
// The licence, in every tarball: the packages', and each platform's addon.
for (const t of tarballs) {
  const listed = output('tar', ['-tzf', join(packages, t)], packages).split('\n');
  if (!listed.includes('package/LICENSE')) throw new Error(`${t} has no LICENSE`);
}
console.log(`each of ${tarballs.length} tarballs has its LICENSE`);
for (const name of ['@restatedev/sessions', '@restatedev/agents']) {
  run(bin('publint'), ['run', tarball(name), '--strict']);
  // ESM only: CommonJS imports them with import().
  run(bin('attw'), [tarball(name), '--profile', 'esm-only', '--no-emoji', '--format', 'table-flipped']);
}

// A user's project, with pi: what @restatedev/agents/pi needs beside @restatedev/agents (chord for the user's own
// code, as pi-durable's context is chord's), and pi-schema for a tool's parameters.
const agents = JSON.parse(readFileSync(join(root, 'packages/agents/package.json'), 'utf8')) as {
  devDependencies: Record<string, string>;
};
const pi = [
  '@earendil-works/pi-durable',
  '@earendil-works/pi-ai',
  '@earendil-works/chord',
  '@earendil-works/pi-schema',
];
const app = join(at, 'app');
mkdirSync(app);
writeFileSync(
  join(app, 'package.json'),
  JSON.stringify({
    name: 'app',
    private: true,
    type: 'module',
    dependencies: {
      '@restatedev/sessions': `file:${tarball('@restatedev/sessions')}`,
      '@restatedev/agents': `file:${tarball('@restatedev/agents')}`,
      ...Object.fromEntries(pi.map((name) => [name, agents.devDependencies[name]])),
    },
    // Not published: from their tarballs, each skipped on another platform.
    optionalDependencies: addons,
  }),
);
run('npm', ['install', '--no-audit', '--no-fund', '--loglevel=error'], { cwd: app });

// A database opens through the addon, and the pi integration loads in a
// session object, from the package's JavaScript: `withPi` with a tool, as
// docs/agents/pi.md configures it.
writeFileSync(
  join(app, 'agent.ts'),
  `import * as restate from '@restatedev/sessions';
import { createModels } from '@earendil-works/pi-ai/models';
import { defineTool } from '@earendil-works/pi-durable';
import { int, obj } from '@earendil-works/pi-schema';
import { keptModels, openSqlKvStorage, withPi } from '@restatedev/agents/pi';
import { open } from '@restatedev/sessions/internal';

const values = new Map<string, Uint8Array>();
const db = await open('packaging', {
  get: async (key) => values.get(key),
  set: (key, value) => void values.set(key, value),
  clear: (key) => void values.delete(key),
  sync: async () => {},
});
await db.execute('CREATE TABLE t (n INTEGER)');
await db.execute('INSERT INTO t VALUES (42)');
console.log(\`the addon runs SQL: \${JSON.stringify(await db.values('SELECT n FROM t'))}\`);
await db.save();

// A tool that reaches its invocation's ctx, and the factory that hands it to each invocation.
const double = (ctx: restate.SessionContext) =>
  defineTool({
    name: 'double',
    description: 'Doubles a number.',
    parameters: obj({ n: int() }),
    replay: 'safe',
    execute: async ({ n }, { callId }) => ({ output: [{ type: 'text', text: \`\${2 * n} (\${ctx.request.id}:\${callId})\` }] }),
  });
const pi = withPi({
  models: createModels(),
  agent: { model: { provider: 'openai', modelId: 'gpt-6-sol' } },
  tools: (ctx) => [double(ctx)],
});

// pi's storage in the key's database, as a handler opens it, and a turn and the history through the factory.
export const agent = restate.sessionObject({
  name: 'agent',
  handlers: {
    storage: async (ctx, message: string) => \`\${typeof (await openSqlKvStorage(ctx.db))}: \${message}\`,
    chat: (ctx, message: string) => pi(ctx, ({ ask }) => ask(message)),
    history: (ctx) => pi(ctx, async ({ messages }) => (await messages()).map((m) => m.role)),
  },
});
const loaded = Object.keys(agent).length > 0 && typeof keptModels === 'function' && typeof pi === 'function';
console.log(loaded ? '@restatedev/agents/pi runs' : 'no pi integration');

// Types, not run: the storage takes a session's database, and \`tools\` gives pi tools.
// @ts-expect-error
export const wrong = () => openSqlKvStorage(42);
// @ts-expect-error
export const notTools = () => withPi({ models: createModels(), tools: () => [42] });
`,
);
run(process.execPath, ['agent.ts'], { cwd: app });

// docs/sessions/testing.md, from the published package: a handler's
// attempts over its state in a Map, through `@restatedev/sessions/internal`.
writeFileSync(
  join(app, 'attempts.ts'),
  `import * as restate from '@restatedev/sessions';
import { invoke, Stop, type AttemptHost, type Store } from '@restatedev/sessions/internal';
import assert from 'node:assert/strict';

const points = restate.sessionObject({
  name: 'points',
  schema: ['CREATE TABLE awards (id TEXT PRIMARY KEY, points INTEGER NOT NULL)'],
  handlers: {
    award: async (ctx, amount: number) => {
      await ctx.db.execute('INSERT OR IGNORE INTO awards (id, points) VALUES (?, ?)', [ctx.request.id, amount]);
      const row = await ctx.db.get<{ total: number }>('SELECT sum(points) AS total FROM awards');
      return row?.total ?? 0;
    },
  },
});

function attempt(state: Map<string, Uint8Array>, id: string, key = 'alice'): AttemptHost {
  const store: Store = {
    get: async (name) => state.get(name),
    set: (name, value) => void state.set(name, Uint8Array.from(value)),
    clear: (name) => void state.delete(name),
    sync: async () => {},
  };
  const signal = new AbortController().signal;
  const request = { id, target: { service: points.name, key }, attempt: 1, attemptCompletedSignal: signal };
  return {
    key,
    request: request as unknown as restate.SessionRequest,
    stop: new Stop(),
    store,
    call: () => {
      throw new Error('this test makes no calls');
    },
    send: () => {},
    cancel: () => {},
  };
}

const state = new Map<string, Uint8Array>();
assert.equal(await invoke(points, 'award', attempt(state, 'inv_1'), 10), 10);
assert.equal(await invoke(points, 'award', attempt(state, 'inv_1'), 10), 10);
assert.equal(await invoke(points, 'award', attempt(state, 'inv_2'), 5), 15);
console.log('a handler runs attempt by attempt, as the testing page shows');
`,
);
run(process.execPath, ['attempts.ts'], { cwd: app });

// It type-checks against the package's declarations, which type pi's storage
// (skipping libraries' own checks, as pi-ai's fail on a package it lacks).
writeFileSync(
  join(app, 'tsconfig.json'),
  JSON.stringify({
    compilerOptions: {
      target: 'esnext',
      module: 'nodenext',
      strict: true,
      noEmit: true,
      allowImportingTsExtensions: true,
      types: [],
      skipLibCheck: true,
    },
    include: ['agent.ts', 'attempts.ts'],
  }),
);
run(bin('tsc'), ['-p', app]);
console.log('@restatedev/agents/pi type-checks');

// What the install weighs.
const size = (path: string): number =>
  readdirSync(path, { withFileTypes: true }).reduce((total, entry) => {
    const full = join(path, entry.name);
    if (entry.isSymbolicLink()) return total;
    return total + (entry.isDirectory() ? size(full) : statSync(full).size);
  }, 0);
const installed = output('npm', ['ls', '--all', '--parseable'], app).trim().split('\n').length - 1;
const mb = (bytes: number) => `${(bytes / 1e6).toFixed(1)} MB`;
console.log(`installed: ${installed} packages, ${mb(size(join(app, 'node_modules')))}`);
for (const name of ['@restatedev/sessions', `@restatedev/sessions-${platform()}`, '@restatedev/agents']) {
  console.log(`  ${name}: ${mb(size(join(app, 'node_modules', name)))} (packed ${mb(statSync(tarball(name)).size)})`);
}
rmSync(at, { recursive: true });
