/**
 * CAN-4731: a push the daemon answers carries no Git text (CAN-7113). Its
 * typed failures still reach the person: a sign-in failure on an HTTPS
 * GitHub remote as github_not_authenticated, and a locked vault as the typed
 * external.github_token_locked error. Neither is retried or pushed another
 * way.
 */
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CanopyCallerDescriptor } from '@canopy/protocol/canopy-core';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { githubAuthFailureCode } from '../../lib/github-push-auth-failure';
import type { WorkerGitCommitPushDispatcher } from '../worker-git-commit-push-adapter';
import { pushWorktreeRepository } from '../worker-git-commit-push-dispatch';

const HEAD = 'a'.repeat(40);
let mockRemote = 'https://github.com/owner/repo.git';

jest.mock('../../lib/git', () => ({
  commitWithMessage: jest.fn(),
  stageAllChanges: jest.fn(),
  pushBranch: jest.fn(),
  pushCommitToBranch: jest.fn(),
  getHeadCommitSha: jest.fn(() => Promise.resolve('a'.repeat(40))),
  getCurrentBranch: jest.fn(() => Promise.resolve('main')),
  resolveRefSha: jest.fn(() => Promise.reject(new Error('no ref'))),
  getPushRemoteUrlStrict: jest.fn(() => Promise.resolve(mockRemote)),
}));
jest.mock('../worker-git-sync-dispatch', () => ({
  syncScope: jest.fn(() => ({ workspaceId: 'project', worktreeId: 'task' })),
}));
jest.mock('../worker-git-adapter', () => ({
  resolveSyncWriteCheckout: jest.fn(),
}));

const caller: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'electron-web-contents:7',
  authorityId: 'local-desktop',
  interfaceKind: 'desktop',
  grants: [],
};

function refusingDispatcher(error: CanopyOperationError): {
  dispatcher: WorkerGitCommitPushDispatcher;
  calls: string[];
} {
  const calls: string[] = [];
  const dispatcher = {
    instruction: (name: string): Promise<never> => {
      calls.push(name);
      return Promise.reject(error);
    },
  } as WorkerGitCommitPushDispatcher;
  return { dispatcher, calls };
}

/** A routed push refusal as the route rethrows it: payload only, no cause. */
function routed(
  payload: ConstructorParameters<typeof CanopyOperationError>[0],
): CanopyOperationError {
  return new CanopyOperationError(payload);
}

const authFailed = (): CanopyOperationError =>
  routed({
    kind: 'failed_precondition',
    code: 'worker.git.push.rejected',
    message: 'The remote rejected the push; the commits are kept.',
    details: { gitFailure: 'authFailed' },
    retry: { kind: 'never' },
  });

function push(dispatcher: WorkerGitCommitPushDispatcher): Promise<void> {
  return pushWorktreeRepository(
    dispatcher,
    caller,
    { projectId: 'project', worktreeId: 'task' },
    { repoPath: '/repo' },
  );
}

beforeEach(() => {
  mockRemote = 'https://github.com/owner/repo.git';
});

describe('daemon push failures (CAN-4731)', () => {
  it('reports a routed sign-in failure on an HTTPS GitHub remote as github_not_authenticated', async () => {
    const { dispatcher, calls } = refusingDispatcher(authFailed());
    const error: unknown = await push(dispatcher).catch((e: unknown) => e);
    expect(githubAuthFailureCode(error)).toBe('github_not_authenticated');
    expect(calls).toEqual(['worker.git.push']);
  });

  it('leaves the same failure on an SSH remote as the typed push refusal', async () => {
    mockRemote = 'git@github.com:owner/repo.git';
    const { dispatcher } = refusingDispatcher(authFailed());
    const error: unknown = await push(dispatcher).catch((e: unknown) => e);
    expect(githubAuthFailureCode(error)).toBeUndefined();
    expect(error).toMatchObject({
      payload: { code: 'worker.git.push.rejected' },
    });
  });

  it('answers a locked vault with the typed unlock error, sent once and never retried', async () => {
    const { dispatcher, calls } = refusingDispatcher(
      routed({
        kind: 'failed_precondition',
        message: 'The vault that holds the GitHub credential is locked.',
        details: { credential: 'locked' },
        retry: { kind: 'never' },
      }),
    );
    const error: unknown = await push(dispatcher).catch((e: unknown) => e);
    expect(error).toMatchObject({ name: 'GitHubTokenLockedError' });
    expect(readErrorClassification(error)?.code).toBe(
      'external.github_token_locked',
    );
    expect(githubAuthFailureCode(error)).toBeUndefined();
    expect(calls).toEqual(['worker.git.push']);
  });

  it('pins the head the push was planned for', async () => {
    const sent: unknown[] = [];
    const dispatcher = {
      instruction: (_name: string, params: unknown): Promise<object> => {
        sent.push(params);
        return Promise.resolve({});
      },
    } as WorkerGitCommitPushDispatcher;
    await push(dispatcher);
    expect(sent).toEqual([
      expect.objectContaining({
        branch: 'main',
        expectedLocalHeadSha: HEAD,
        expectedRemoteHeadSha: null,
        setUpstream: true,
      }),
    ]);
  });
});
