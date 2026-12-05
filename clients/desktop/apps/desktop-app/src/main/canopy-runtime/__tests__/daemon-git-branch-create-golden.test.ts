/**
 * CAN-4731: worktree:create-branch answers a partial failure the same way
 * whether the create ran in process or on the daemon: the branch name,
 * whether it exists and the state summary.
 */
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import { GitCheckoutCreationError } from '@canopy/core-runtime/node/git';
import type { CanopyErrorPayload } from '@canopy/protocol/canopy-core';
import {
  createDaemonGitWriteRoute,
  RoutedGitWriteDispatcher,
  type DaemonGitWriteClient,
  type DesktopGitWriteDispatcher,
} from '../daemon-git-write-route';
import { createElectronDaemonCallerLifetime } from '../electron-daemon-caller-lifetime';
import { createWorktreeBranch } from '../worker-git-dispatch';
import { FakeSender, localCaller } from './daemon-files-route-harness';

jest.mock('../daemon-git-environment', () => ({
  daemonGitRequestExecution: (): {
    childEnvironment: Record<string, string>;
  } => ({ childEnvironment: {} }),
}));
jest.mock('../../lib/resolve-worktree', () => ({
  resolveRegisteredChatWorktree: (
    projectId: string,
    worktreeId: string,
  ): { projectId: string; worktreeId: string } => ({
    projectId,
    worktreeId,
  }),
}));

const SUMMARY =
  'Could not finish creating "feature". Branch exists. HEAD is on "main". Upstream is unset.';
const INCOMPLETE: CanopyErrorPayload = {
  kind: 'failed_precondition',
  code: 'worker.git.branch.creationIncomplete',
  message: SUMMARY,
  details: { branch: 'feature', branchExists: true },
  retry: { kind: 'after_refresh', resource: 'worker.git.branch.list' },
};
const request = {
  projectId: 'project',
  worktreeId: 'task',
  newBranchName: 'feature',
  baseBranch: 'main',
  baseBranchIsRemote: false,
};
const expected = {
  success: false,
  branchName: 'feature',
  branchExists: true,
  failureMessage: SUMMARY,
};

/** A window's create over the real route, the daemon answering `reply`. */
function routedCreate(
  reply: () => Promise<never>,
  direct: DesktopGitWriteDispatcher['instruction'],
): { run: () => Promise<unknown>; sent: string[] } {
  const sent: string[] = [];
  const client: DaemonGitWriteClient = {
    signal: new AbortController().signal,
    manifest: { has: (): boolean => true },
    instruction: jest.fn().mockImplementation((name: string) => {
      sent.push(name);
      return reply();
    }),
  };
  const route = createDaemonGitWriteRoute({
    lifetime: createElectronDaemonCallerLifetime(),
    connections: () => ({
      get: (): Promise<{ client: DaemonGitWriteClient }> =>
        Promise.resolve({ client }),
    }),
    hostContext: () => Promise.resolve({ authorityId: 'authority' }),
    workspaceType: () => 'single-repo',
    resolveWorktreeTargetIds: (projectId, worktreeId) => ({
      projectId,
      worktreeId,
    }),
    platform: 'darwin',
  });
  const sender = new FakeSender(7);
  const dispatcher = new RoutedGitWriteDispatcher(
    route,
    { instruction: direct },
    { sender },
  );
  return {
    run: () =>
      createWorktreeBranch(dispatcher, () => localCaller(sender), request),
    sent,
  };
}

const unused: DesktopGitWriteDispatcher['instruction'] = (): Promise<never> =>
  Promise.reject(new Error('Sent in process.'));

describe('worktree:create-branch partial failure (CAN-4731)', () => {
  it('answers a daemon-routed partial failure from the typed code alone', async () => {
    for (const routed of [
      new CanopyClientError(INCOMPLETE),
      new CanopyOperationError(INCOMPLETE),
    ]) {
      const { run, sent } = routedCreate(() => Promise.reject(routed), unused);
      await expect(run()).resolves.toEqual(expected);
      expect(sent).toEqual(['worker.git.branch.create']);
    }
  });

  it('answers the same as an in-process partial failure', async () => {
    const host = new GitCheckoutCreationError(
      'feature',
      true,
      SUMMARY,
      new Error('fatal: git text'),
    );
    // Windows keeps the in-process path: the dispatcher's own host error.
    const direct = new RoutedGitWriteDispatcher(
      createDaemonGitWriteRoute({
        lifetime: createElectronDaemonCallerLifetime(),
        connections: () => ({
          get: (): Promise<never> => Promise.reject(new Error('unused')),
        }),
        hostContext: () => Promise.resolve({ authorityId: 'authority' }),
        workspaceType: () => 'single-repo',
        resolveWorktreeTargetIds: (projectId, worktreeId) => ({
          projectId,
          worktreeId,
        }),
        platform: 'win32',
      }),
      {
        instruction: (): Promise<never> =>
          Promise.reject(new CanopyOperationError(INCOMPLETE, host)),
      },
      undefined,
    );
    await expect(
      createWorktreeBranch(
        direct,
        () => localCaller(new FakeSender(7)),
        request,
      ),
    ).resolves.toEqual(expected);
  });

  it('leaves any other routed failure as an error', async () => {
    const other = new CanopyOperationError({
      kind: 'failed_precondition',
      code: 'worker.git.branch.uncommittedChanges',
      message: 'Cannot create a branch with uncommitted changes',
      retry: { kind: 'after_refresh', resource: 'worker.git.branch.list' },
    });
    const { run } = routedCreate(() => Promise.reject(other), unused);
    await expect(run()).rejects.toMatchObject({
      payload: { code: 'worker.git.branch.uncommittedChanges' },
    });
  });
});
