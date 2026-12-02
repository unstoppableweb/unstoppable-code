// CAN-4176 PR 4 golden: one write gateway for github_pr_state. Every write the
// PR state module makes under <worktreeDataDir>/github-pr/ goes through the
// core write gateway, and the Electron binding lets no caller choose a root.
// It drives the real module on the isolated test data root; only the usage
// metric sink is replaced, as in the CAN-4176 detection golden.
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { PersistedPrSnapshotFileV1 } from '@canopy/desktop-shared/types/github';
import {
  advancePrTrackingState,
  deletePrTrackingState,
  getProjectRepoStorageKey,
} from '../lib/github-pr-hook-state';
import type * as BindingModule from '../lib/github-pr-state-writer';
import { getDataDir, getGitHubPrStateDir } from '../lib/paths';

jest.mock('../observability/ingest', () => ({
  getExecutionObservabilityIngest: (): object => ({
    recordUsageMetricEvent: (): void => undefined,
  }),
}));

type Binding = typeof BindingModule;

async function binding(): Promise<Binding> {
  return import('../lib/github-pr-state-writer');
}

const PROJECT = 'golden-github-gateway';
const repo = getProjectRepoStorageKey();
let counter = 0;
let worktree = 'gateway-wt-0';
beforeEach(() => {
  counter += 1;
  worktree = `gateway-wt-${String(counter)}`;
});

function snapshot(
  minutes: number,
  comments: number[],
): PersistedPrSnapshotFileV1 {
  const at = new Date(
    Date.parse('2026-11-16T10:00:00.000Z') + minutes * 60_000,
  ).toISOString();
  return {
    version: 1,
    provider: 'github',
    capturedAt: at,
    credentialScope: 'scope-a',
    includesComments: true,
    includesReviews: true,
    includesReviewComments: true,
    repository: { owner: 'acme', name: 'app', fullName: 'acme/app' },
    branch: {
      currentName: 'feature',
      headRefName: 'feature',
      baseRefName: 'develop',
      headSha: 'head-1',
      baseSha: 'base-1',
    },
    pr: {
      id: 101,
      number: 101,
      nodeId: null,
      htmlUrl: 'https://github.com/acme/app/pull/101',
      apiUrl: null,
      state: 'open',
      isDraft: false,
      title: 'Feature',
      body: '',
      author: null,
      createdAt: '2026-11-16T10:00:00.000Z',
      updatedAt: at,
      mergedAt: null,
      closedAt: null,
      mergeCommitSha: null,
      mergedBy: null,
      isCrossRepository: false,
      labels: [],
      assignees: [],
      requestedReviewers: [],
    },
    issueComments: comments.map((id) => ({
      id,
      nodeId: null,
      htmlUrl: null,
      apiUrl: null,
      author: null,
      authorAssociation: null,
      body: `comment ${String(id)}`,
      createdAt: at,
      updatedAt: at,
    })),
    reviews: [],
    reviewComments: [],
  };
}

async function advance(
  current: PersistedPrSnapshotFileV1 | null,
): Promise<void> {
  await advancePrTrackingState({
    projectId: PROJECT,
    worktreeId: worktree,
    repoStorageKey: repo,
    branchName: 'feature',
    currentSnapshot: current,
    credentialScope: 'scope-a',
    worktreeCreatedAt: '2026-11-01T00:00:00.000Z',
  });
}

describe('one write gateway for github_pr_state (CAN-4176 PR 4)', () => {
  it('routes every write of an advance through the gateway, inside the state directory', async () => {
    const { observeGitHubPrStateWritesForTests } = await binding();
    const writes: { op: string; path: string }[] = [];
    const stop = observeGitHubPrStateWritesForTests((write) =>
      writes.push(write),
    );
    try {
      await advance(snapshot(0, []));
      await advance(snapshot(5, [1]));
    } finally {
      stop();
    }
    const dir = getGitHubPrStateDir(PROJECT, worktree, repo);
    expect(writes.length).toBeGreaterThan(0);
    for (const write of writes) expect(write.path.startsWith(dir)).toBe(true);
    const files = existsSync(dir) ? readdirSync(dir).sort() : [];
    for (const file of files)
      expect(writes.some((write) => write.path === join(dir, file))).toBe(true);
  });

  it('routes the tracking-state delete through the gateway', async () => {
    const { observeGitHubPrStateWritesForTests } = await binding();
    await advance(snapshot(0, []));
    const writes: { op: string; path: string }[] = [];
    const stop = observeGitHubPrStateWritesForTests((write) =>
      writes.push(write),
    );
    try {
      await deletePrTrackingState({
        projectId: PROJECT,
        worktreeId: worktree,
        repoStorageKey: repo,
      });
    } finally {
      stop();
    }
    expect(writes.map((write) => write.op)).toContain('rm');
  });

  it('exposes only the bound write functions, with no caller-chosen root', async () => {
    const mod = await binding();
    expect(Object.keys(mod).sort()).toEqual([
      'mkdir',
      'observeGitHubPrStateWritesForTests',
      'rename',
      'rm',
      'writeFile',
    ]);
    for (const name of ['mkdir', 'rename', 'rm', 'writeFile'] as const)
      expect(mod[name].length).toBeLessThanOrEqual(3);
  });

  it('refuses a write under the data root that is not a PR state directory', async () => {
    const { writeFile, mkdir } = await binding();
    await expect(
      writeFile(join(getDataDir(), 'not-pr-state.json'), '{}', 'utf8'),
    ).rejects.toThrow();
    await expect(
      mkdir(
        join(
          getDataDir(),
          'workspaces',
          PROJECT,
          'worktree-data',
          worktree,
          'other',
        ),
        {
          recursive: true,
        },
      ),
    ).rejects.toThrow();
  });
});
