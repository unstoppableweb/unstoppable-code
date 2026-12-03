// CAN-4097 L5-1: each worker.git.worktree.add revision 2 mode, dispatched in
// process through the desktop runtime, leaves what its createWorktree* helper
// leaves, compared on twin clones of one origin over real Git.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { types } from 'node:util';
import { CanopyOperationError } from '@canopy/core-runtime';
import {
  WORKER_GIT_GRANTS,
  type CanopyCallerDescriptor,
  type WorkerGitWorktreeAddParams,
} from '@canopy/protocol/canopy-core';
import * as git from '../../lib/git';
import { getWorkspaceWorktreesRootDir } from '../../lib/paths';
import {
  createDesktopRuntime,
  type DesktopCanopyDispatcher,
} from '../desktop-runtime';
import { sourceChangeGit } from '../worker-git-worktree-adapter';

jest.mock('../../observability', () => ({
  getObservabilityService: jest.fn(() => ({
    recordAppDiagnostic: jest.fn(),
    recordUsageMetricEvent: jest.fn(),
  })),
}));

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'renderer',
  authorityId: 'local',
  interfaceKind: 'desktop',
  grants: [],
};
const run = (cwd: string, args: string[]): string =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
const probe = (cwd: string, args: string[]): string => {
  try {
    return run(cwd, args);
  } catch {
    return '<none>';
  }
};
const sha = (repo: string, ref: string): string =>
  run(repo, ['rev-parse', ref]);

type Add = Parameters<ReturnType<typeof sourceChangeGit>['createWorktree']>[3];
type AddFields = Omit<WorkerGitWorktreeAddParams, 'scope' | 'branch'>;
/**
 * What the routed add must leave, besides matching the direct helper: a
 * checkout of `branch` at `head`, tracking `upstream`, or a refusal whose
 * message matches. Equality alone passes when both paths fail alike.
 */
type Expected =
  | {
      readonly branch: string;
      readonly head: string;
      readonly upstream: string;
    }
  | { readonly refused: RegExp };
interface Case {
  readonly name: string;
  readonly branch: string;
  readonly prepare?: (repo: string) => void;
  readonly direct: (repo: string, target: string) => Promise<string>;
  readonly add: (repo: string) => Add;
  readonly expected: Expected;
}
const ORIGIN_DEVELOP = 'refs/remotes/origin/develop';
const ON_ORIGIN_DEVELOP = {
  head: ORIGIN_DEVELOP,
  upstream: 'origin/develop',
} as const;
const CASES: readonly Case[] = [
  {
    name: 'no mode: revision 1 createWorktree',
    branch: 'develop',
    direct: (repo, target) => git.createWorktree(repo, target, 'develop'),
    add: () => ({}),
    expected: {
      branch: 'develop',
      head: 'refs/remotes/origin/main',
      upstream: 'origin/main',
    },
  },
  {
    name: 'existing branch, local namespace',
    branch: 'loc',
    prepare: (repo) => run(repo, ['branch', 'loc', 'main']),
    direct: (repo, target) =>
      git.createWorktreeForExistingBranch(repo, target, 'loc', {
        namespace: 'local',
      }),
    add: () => ({ existingBranch: { namespace: 'local' } }),
    expected: { branch: 'loc', head: 'refs/heads/main', upstream: '<none>' },
  },
  {
    name: 'existing branch, origin namespace',
    branch: 'develop',
    direct: (repo, target) =>
      git.createWorktreeForExistingBranch(repo, target, 'develop', {
        namespace: 'origin',
      }),
    add: () => ({ existingBranch: { namespace: 'origin' } }),
    expected: { branch: 'develop', ...ON_ORIGIN_DEVELOP },
  },
  {
    name: 'existing branch, origin namespace, refused: it exists locally',
    branch: 'develop',
    prepare: (repo) => run(repo, ['branch', 'develop', 'main']),
    direct: (repo, target) =>
      git.createWorktreeForExistingBranch(repo, target, 'develop', {
        namespace: 'origin',
      }),
    add: () => ({ existingBranch: { namespace: 'origin' } }),
    expected: { refused: /^Error: Branch "develop" exists locally$/ },
  },
  {
    name: 'existing branch, local namespace, refused: only on origin',
    branch: 'develop',
    direct: (repo, target) =>
      git.createWorktreeForExistingBranch(repo, target, 'develop', {
        namespace: 'local',
      }),
    add: () => ({ existingBranch: { namespace: 'local' } }),
    expected: { refused: /^Error: Branch "develop" was not found$/ },
  },
  {
    name: 'existing branch, either namespace, origin fallback, background priority',
    branch: 'develop',
    direct: (repo, target) =>
      git.createWorktreeForExistingBranch(repo, target, 'develop', {
        backgroundPriority: true,
      }),
    add: () => ({ existingBranch: {}, backgroundPriority: true }),
    expected: { branch: 'develop', ...ON_ORIGIN_DEVELOP },
  },
  {
    name: 'existing branch, refused: not found',
    branch: 'nowhere',
    direct: (repo, target) =>
      git.createWorktreeForExistingBranch(repo, target, 'nowhere'),
    add: () => ({ existingBranch: {} }),
    expected: { refused: /^Error: Branch "nowhere" was not found$/ },
  },
  {
    // A short-name start point: -b never guesses a remote, so the clone
    // needs its own develop.
    name: 'start point, a taken name takes a suffix',
    branch: 'main',
    prepare: (repo) => run(repo, ['branch', 'develop', ORIGIN_DEVELOP]),
    direct: (repo, target) =>
      git.createWorktreeFromStartPoint(repo, target, 'main', 'develop'),
    add: () => ({ startPoint: 'develop' }),
    expected: {
      branch: 'main-2',
      head: 'refs/heads/develop',
      upstream: '<none>',
    },
  },
  {
    name: 'start point, exact catalogue ref, background priority',
    branch: 'fresh',
    direct: (repo, target) =>
      git.createWorktreeFromStartPoint(repo, target, 'fresh', ORIGIN_DEVELOP, {
        backgroundPriority: true,
      }),
    add: () => ({ startPoint: ORIGIN_DEVELOP, backgroundPriority: true }),
    expected: { branch: 'fresh', ...ON_ORIGIN_DEVELOP },
  },
  {
    name: 'start point with tracking ref, pinned',
    branch: 'tracked',
    direct: (repo, target) =>
      git.createWorktreeFromStartPoint(
        repo,
        target,
        'tracked',
        `${sha(repo, ORIGIN_DEVELOP)}^{commit}`,
        { trackingRef: ORIGIN_DEVELOP },
      ),
    add: (repo) => ({
      startPoint: `${sha(repo, ORIGIN_DEVELOP)}^{commit}`,
      trackingRef: ORIGIN_DEVELOP,
    }),
    expected: { branch: 'tracked', ...ON_ORIGIN_DEVELOP },
  },
  {
    name: 'start point with tracking ref, refused: not pinned',
    branch: 'tracked',
    direct: (repo, target) =>
      git.createWorktreeFromStartPoint(repo, target, 'tracked', 'develop', {
        trackingRef: ORIGIN_DEVELOP,
      }),
    add: () => ({ startPoint: 'develop', trackingRef: ORIGIN_DEVELOP }),
    expected: {
      refused: /^Error: Worktree tracking requires a pinned commit\.$/,
    },
  },
  {
    name: 'start point, refused: unknown revision',
    branch: 'bad',
    direct: (repo, target) =>
      git.createWorktreeFromStartPoint(repo, target, 'bad', 'no-such-rev'),
    add: () => ({ startPoint: 'no-such-rev' }),
    expected: { refused: /no-such-rev/ },
  },
];

describe('worker.git.worktree.add revision 2 on the desktop (CAN-4097 L5-1)', () => {
  let root: string;
  let origin: string;
  let runtime: DesktopCanopyDispatcher;
  const clone = (name: string): string => {
    const work = path.join(root, name);
    execFileSync('git', ['clone', '-q', '-o', 'origin', origin, work], {
      stdio: 'ignore',
    });
    for (const [key, value] of [
      ['core.hooksPath', os.devNull],
      ['user.name', 'Add'],
      ['user.email', 'add@example.com'],
      ['commit.gpgsign', 'false'],
      ['branch.autoSetupMerge', 'true'],
    ] as const)
      run(work, ['config', key, value]);
    return work;
  };
  beforeAll(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'worktree-add-revision-'));
    origin = path.join(root, 'origin.git');
    execFileSync('git', ['init', '--bare', '-q', '-b', 'main', origin]);
    const seed = clone('seed');
    run(seed, ['checkout', '-q', '-b', 'main']);
    run(seed, ['commit', '-q', '--allow-empty', '-m', 'main']);
    run(seed, ['push', '-q', '-u', 'origin', 'main']);
    run(seed, ['checkout', '-q', '-b', 'develop']);
    run(seed, ['commit', '-q', '--allow-empty', '-m', 'develop']);
    run(seed, ['push', '-q', '-u', 'origin', 'develop']);
    runtime = createDesktopRuntime({ shutdownTimeoutMs: 25 });
  }, 60_000);
  afterAll(async () => {
    await runtime.shutdown();
    await rm(root, { recursive: true, force: true });
  });

  it.each(CASES.map((testCase, index) => [testCase.name, index] as const))(
    '%s',
    async (_name, index) => {
      const testCase = CASES[index];
      if (!testCase) throw new Error(`No case ${index}`);
      const directRepo = clone(`direct-${index}`);
      const routedRepo = clone(`routed-${index}`);
      testCase.prepare?.(directRepo);
      testCase.prepare?.(routedRepo);
      const directTarget = path.join(root, `direct-worktree-${index}`);
      const routedTarget = path.join(
        getWorkspaceWorktreesRootDir('revision'),
        `worktree-${index}`,
      );
      const settle = (
        created: Promise<string>,
        target: string,
      ): Promise<Record<string, string>> =>
        created.then(
          (branch) => ({ branch }),
          (error: unknown) => ({
            // The helper's own error, rethrown in process; its text names the target.
            // Git's errors can come from another realm here.
            error: types.isNativeError(error)
              ? `${error.name}: ${error.message.split(target).join('<target>')}`
              : String(error),
          }),
        );
      const direct = await settle(
        testCase.direct(directRepo, directTarget),
        directTarget,
      );
      const routed = await settle(
        sourceChangeGit('revision', runtime, caller).createWorktree(
          routedRepo,
          routedTarget,
          testCase.branch,
          testCase.add(routedRepo),
        ),
        routedTarget,
      );
      const state = (
        repo: string,
        target: string,
      ): Record<string, unknown> => ({
        // An empty leftover directory would otherwise probe like no worktree.
        exists: existsSync(target),
        branch: probe(target, ['branch', '--show-current']),
        head: probe(target, ['rev-parse', 'HEAD']),
        upstream: probe(target, [
          'rev-parse',
          '--abbrev-ref',
          '--symbolic-full-name',
          '@{upstream}',
        ]),
        branches: run(repo, ['branch', '--format=%(refname)']),
      });
      const routedState = state(routedRepo, routedTarget);
      const { expected } = testCase;
      if ('refused' in expected) {
        const refusal: unknown = expect.stringMatching(expected.refused);
        expect(routed).toEqual({ error: refusal });
        expect(routedState).toMatchObject({
          exists: false,
          branch: '<none>',
          head: '<none>',
        });
      } else {
        expect(routed).toEqual({ branch: expected.branch });
        expect(routedState).toMatchObject({
          branch: expected.branch,
          head: sha(routedRepo, expected.head),
          upstream: expected.upstream,
        });
      }
      expect(routed).toEqual(direct);
      expect(routedState).toEqual(state(directRepo, directTarget));
    },
    60_000,
  );

  const illFormed: ReadonlyArray<readonly [string, AddFields]> = [
    ['a mode without revision 2', { startPoint: 'main' }],
    ['an existing branch without revision 2', { existingBranch: {} }],
    ['a tracking ref alone', { revision: 2, trackingRef: ORIGIN_DEVELOP }],
    [
      'an existing branch with a start point',
      { revision: 2, existingBranch: {}, startPoint: 'main' },
    ],
    [
      'an existing branch with a tracking ref',
      { revision: 2, existingBranch: {}, trackingRef: ORIGIN_DEVELOP },
    ],
  ];
  it.each(illFormed)(
    'refuses %s before resolving the scope',
    async (_name, fields) => {
      const refusal = await runtime
        .instruction(
          'worker.git.worktree.add',
          {
            // Not recorded anywhere: a resolution would fail differently.
            scope: { workspaceId: 'unrecorded', worktreeId: 'created' },
            branch: 'created',
            ...fields,
          },
          { caller: { ...caller, grants: [WORKER_GIT_GRANTS.worktreeWrite] } },
        )
        .then(
          () => undefined,
          (error: unknown) => error,
        );
      if (!(refusal instanceof CanopyOperationError))
        throw new Error('The add was not refused by the dispatcher.');
      expect(refusal.payload.kind).toBe('invalid_argument');
      expect(refusal.payload.code).toBeUndefined();
    },
  );

  it('admits revision 2 without a mode as revision 1, to the scope check', async () => {
    await expect(
      runtime.instruction(
        'worker.git.worktree.add',
        {
          scope: { workspaceId: 'unrecorded', worktreeId: 'created' },
          branch: 'created',
          revision: 2,
        },
        { caller: { ...caller, grants: [WORKER_GIT_GRANTS.worktreeWrite] } },
      ),
    ).rejects.toMatchObject({
      payload: { code: 'worker.git.worktree.scopeUnsupported' },
    });
  });
});
