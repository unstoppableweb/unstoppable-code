// CAN-4176 PR 5 golden: the core PR state module runs only behind its host
// binding. Until Electron main binds the host, each host function throws a
// named error; loading the main-process module binds the host before any of
// its exports can run; and no other module imports the core module directly,
// so nothing can reach it unbound at startup.
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import type * as CoreModule from '@canopy/core-runtime/node/github/pr-state/hook-state';
import type * as HostModule from '@canopy/core-runtime/node/github/pr-state/host';
import type * as MainModule from '../lib/github-pr-hook-state';

jest.mock('../observability/ingest', () => ({
  getExecutionObservabilityIngest: (): object => ({
    recordUsageMetricEvent: (): void => undefined,
  }),
}));

const PROJECT = 'golden-github-host-binding';
const HOST_FUNCTIONS = [
  'mkdir',
  'writeFile',
  'rename',
  'rm',
  'getGitHubPrStateDir',
  'getWorktreeDataDir',
  'getExecutionObservabilityIngest',
  'logMainProcessWarn',
  'interpretPrMergeQueueHookSample',
  'readPrMergeQueueSnapshot',
] as const;

const REPO_ROOT = resolve(__dirname, '../../../../..');
const ADAPTER = 'apps/desktop-app/src/main/lib/github-pr-hook-state.ts';
const THIS_FILE =
  'apps/desktop-app/src/main/__tests__/github-pr-state-host-binding-golden.test.ts';
const CORE_DIR = 'packages/core-runtime/src/node/github/pr-state/';
const SKIP = new Set(['node_modules', 'dist', 'out', 'coverage', 'generated']);
const SOURCE = /\.(?:[cm]?[jt]s|tsx)$/;
const CORE_SPECIFIER = /['"][^'"]*pr-state\/(?:hook-state|host)['"]/;

function sourceFiles(dir: string, found: string[]): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) sourceFiles(path, found);
    else if (SOURCE.test(entry.name)) found.push(path);
  }
  return found;
}

describe('the core PR state module runs only behind its host binding (CAN-4176 PR 5)', () => {
  it('throws a named error from each host function until the host is bound', async () => {
    await jest.isolateModulesAsync(async () => {
      const host: typeof HostModule =
        await import('@canopy/core-runtime/node/github/pr-state/host');
      expect(host.isPrStateHostBound()).toBe(false);
      for (const name of HOST_FUNCTIONS) {
        const call = host[name] as () => unknown;
        expect(call).toThrow(host.PrStateHostUnboundError);
        expect(call).toThrow(`PR state host is not bound: ${name}`);
      }
      const core: typeof CoreModule =
        await import('@canopy/core-runtime/node/github/pr-state/hook-state');
      await expect(
        core.deletePrTrackingState({
          projectId: PROJECT,
          worktreeId: 'unbound-wt',
          repoStorageKey: core.getProjectRepoStorageKey(),
        }),
      ).rejects.toMatchObject({
        name: 'PrStateHostUnboundError',
        message: 'PR state host is not bound: getGitHubPrStateDir',
      });
    });
  });

  it('binds the host when the main-process module loads, before any export runs', async () => {
    await jest.isolateModulesAsync(async () => {
      const host: typeof HostModule =
        await import('@canopy/core-runtime/node/github/pr-state/host');
      expect(host.isPrStateHostBound()).toBe(false);
      const main: typeof MainModule =
        await import('../lib/github-pr-hook-state');
      expect(host.isPrStateHostBound()).toBe(true);
      await expect(
        main.deletePrTrackingState({
          projectId: PROJECT,
          worktreeId: 'bound-wt',
          repoStorageKey: main.getProjectRepoStorageKey(),
        }),
      ).resolves.toBeUndefined();
    });
  });

  it('lets only the main-process module import the core PR state module', () => {
    const importers = [
      ...sourceFiles(join(REPO_ROOT, 'apps'), []),
      ...sourceFiles(join(REPO_ROOT, 'packages'), []),
    ]
      .map((path) => relative(REPO_ROOT, path).split(sep).join('/'))
      .filter((path) => !path.startsWith(CORE_DIR))
      .filter((path) =>
        CORE_SPECIFIER.test(readFileSync(join(REPO_ROOT, path), 'utf8')),
      )
      .sort();
    expect(importers).toEqual([ADAPTER, THIS_FILE].sort());
  });
});
