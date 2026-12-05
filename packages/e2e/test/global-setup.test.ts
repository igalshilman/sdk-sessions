// The run's setup (global-setup.ts) when no server can start: under CI it fails
// the run; elsewhere it says so loudly and every test is skipped.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TestProject } from 'vitest/node';
import setup, { type RestateServer } from './global-setup.ts';

vi.mock('testcontainers', () => ({
  GenericContainer: vi.fn<() => never>(),
  ImageName: { fromString: (name: string) => name },
  Wait: {},
  getContainerRuntimeClient: async () => {
    throw new Error('no socket');
  },
}));

/** A project that records what the setup provides. */
function projectOf() {
  const provided: { restate?: RestateServer } = {};
  const project = { provide: (key: 'restate', value: RestateServer) => (provided[key] = value) };
  return { provided, project: project as unknown as TestProject };
}

describe('the setup without a container runtime', () => {
  const ci = process.env.CI;
  afterEach(() => {
    if (ci === undefined) delete process.env.CI;
    else process.env.CI = ci;
    vi.restoreAllMocks();
  });

  it('fails the run when CI is set', async () => {
    process.env.CI = '1';
    const { project } = projectOf();
    await expect(setup(project)).rejects.toThrow(/no container runtime: no socket/);
  });

  it('skips every test otherwise, with a warning that says so', async () => {
    delete process.env.CI;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { provided, project } = projectOf();
    expect(await setup(project)).toBeUndefined();
    expect(provided.restate).toEqual({ skip: 'no container runtime: no socket' });
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/SKIPPED.*no container runtime: no socket/s));
  });
});
