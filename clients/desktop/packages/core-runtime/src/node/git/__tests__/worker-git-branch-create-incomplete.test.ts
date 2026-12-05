/**
 * CAN-4731: a branch create that fails after changing Git state answers the
 * typed worker.git.branch.creationIncomplete, with the branch, whether it
 * exists and Canopy's own state summary (no Git text), so a daemon-routed
 * create keeps the partial-failure state the desktop shows.
 */
import type { CanopyHandlerContext } from '../../../runtime/types';
import { CanopyOperationError } from '../../../runtime/errors';
import {
  GitCheckoutCreationError,
  type GitBranchDeletePort,
  type GitBranchWritePort,
} from '../branch-writes';
import { createWorkerGitBranchWriteHandlers } from '../worker-git-branch-writes';

const GIT_TEXT = "fatal: cannot lock ref 'refs/heads/feature': secret-path";

function port(): GitBranchWritePort {
  let created = false;
  return {
    readTrackingConfig: () => Promise.resolve(''),
    hasUncommittedChanges: () => Promise.resolve(false),
    readWorktreeList: () => Promise.resolve({ output: '', checkoutPath: '/w' }),
    localBranchExists: (branch) =>
      Promise.resolve(branch === 'main' || (created && branch === 'feature')),
    remoteBranchExists: () => Promise.resolve(false),
    fetchRemoteBranch: () => Promise.resolve(),
    isValidBranchName: () => Promise.resolve(true),
    listLocalBranchesUnder: () => Promise.resolve(''),
    currentBranch: () => Promise.resolve('main'),
    // The branch was created, but HEAD stayed where it was.
    readHeadRef: () => Promise.resolve('refs/heads/main'),
    checkout: () => Promise.resolve(),
    resolveCatalogBranch: () => Promise.resolve(undefined),
    checkoutNewBranch: () => {
      created = true;
      return Promise.reject(new Error(GIT_TEXT));
    },
    createBranch: () => Promise.resolve(),
    renameCurrentBranch: () => Promise.resolve(),
  };
}

const context: CanopyHandlerContext = {
  requestId: 'create',
  caller: {
    principalId: 'core',
    clientInstanceId: 'core',
    authorityId: 'authority',
    interfaceKind: 'desktop',
    grants: ['worker.git.write'],
  },
  metadata: {},
  signal: new AbortController().signal,
};

describe('branch create partial failure (CAN-4731)', () => {
  it('answers creationIncomplete with the branch, its existence and no Git text', async () => {
    const handlers = createWorkerGitBranchWriteHandlers<string, string>({
      authorityId: 'authority',
      resolveCheckout: () => Promise.resolve('/w'),
      port: () => port(),
      resolveRepository: () => Promise.resolve('/w'),
      deletePort: () => ({}) as GitBranchDeletePort,
    });
    const error: unknown = await Promise.resolve(
      handlers['worker.git.branch.create'](
        {
          scope: { workspaceId: 'w', worktreeId: 't' },
          name: 'feature',
          startPoint: { branch: 'main', remote: false },
        },
        context,
      ),
    ).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(CanopyOperationError);
    if (!(error instanceof CanopyOperationError)) return;
    expect(error.payload).toMatchObject({
      kind: 'failed_precondition',
      code: 'worker.git.branch.creationIncomplete',
      details: { branch: 'feature', branchExists: true },
      retry: { kind: 'after_refresh', resource: 'worker.git.branch.list' },
    });
    expect(error.payload.message).toContain(
      'Could not finish creating "feature".',
    );
    expect(error.payload.message).toContain('Branch exists.');
    expect(error.payload.message).not.toContain('fatal');
    expect(JSON.stringify(error.payload)).not.toContain('secret-path');
    // What crosses the socket is the serialized error: exactly the payload,
    // with only these fields. The host error stays a non-enumerable cause.
    expect(JSON.parse(JSON.stringify(error))).toEqual(error.payload);
    expect(JSON.stringify(error)).not.toContain('secret-path');
    expect(Object.keys(error.payload).sort()).toEqual([
      'code',
      'details',
      'kind',
      'message',
      'retry',
    ]);
    expect(error.payload.details).toEqual({
      branch: 'feature',
      branchExists: true,
    });
    expect(Object.keys(error)).not.toContain('runtimeCause');
    // In process, the host error stays the cause the desktop rethrows.
    expect(error.runtimeCause).toBeInstanceOf(GitCheckoutCreationError);
  });
});
