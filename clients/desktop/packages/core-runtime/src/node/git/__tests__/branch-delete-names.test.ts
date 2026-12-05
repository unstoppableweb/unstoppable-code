/**
 * CAN-4731: every branch delete, the instruction on the daemon or in process
 * and the desktop's in-process lifecycle deletes alike, runs through
 * deleteGitBranch. A name containing `@{`, which Git would resolve to
 * another branch, is refused there before any port call, so the name
 * checked is always the name deleted. A branch literally named `@` is a
 * real branch and reaches the checks and the delete.
 */
import {
  deleteGitBranch,
  GitBranchWriteRefusal,
  type GitBranchDeletePort,
  type GitBranchDeletion,
} from '../branch-writes';

function recordingPort(): { port: GitBranchDeletePort; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    port: {
      listCheckedOutBranches: () => {
        calls.push('listCheckedOutBranches');
        return Promise.resolve(new Map<string, string>());
      },
      protectedBranches: () => {
        calls.push('protectedBranches');
        return Promise.resolve(new Set(['main']));
      },
      deleteBranch: (branch) => {
        calls.push(`deleteBranch ${branch}`);
        return Promise.resolve();
      },
      deleteBranchRef: (branch) => {
        calls.push(`deleteBranchRef ${branch}`);
        return Promise.resolve();
      },
    },
  };
}

const DELETIONS: readonly GitBranchDeletion[] = [
  { kind: 'merged' },
  { kind: 'force' },
  { kind: 'tip', tip: '0'.repeat(40) },
];

describe('branch delete names (CAN-4731)', () => {
  it.each(['@{-1}', 'topic@{upstream}', '-d', ''])(
    'refuses %p as an invalid name before any Git call, for every kind',
    async (name) => {
      for (const deletion of DELETIONS) {
        const { port, calls } = recordingPort();
        const error: unknown = await deleteGitBranch(
          port,
          name,
          deletion,
        ).catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(GitBranchWriteRefusal);
        expect(error).toMatchObject({ reason: 'invalid-name' });
        expect(calls).toEqual([]);
      }
    },
  );

  it.each(['topic', '@'])(
    'lets the real branch name %p through to the checks and the delete, for every kind',
    async (name) => {
      for (const deletion of DELETIONS) {
        const { port, calls } = recordingPort();
        await deleteGitBranch(port, name, deletion);
        expect(calls).toEqual([
          'listCheckedOutBranches',
          'protectedBranches',
          `${deletion.kind === 'tip' ? 'deleteBranchRef' : 'deleteBranch'} ${name}`,
        ]);
      }
    },
  );
});
