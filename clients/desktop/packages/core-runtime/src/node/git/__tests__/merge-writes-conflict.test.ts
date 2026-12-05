/**
 * CAN-4731: a conflicted merge answers `conflict`, which the desktop shows as
 * "Nothing was merged", only when the abort ran, HEAD is where it was and no
 * path is left unmerged. Anything less is the typed abortFailed refusal.
 */
import { GitMergeRefusal, mergeGitBranches } from '../merge-writes';
import type { GitMergeWritePort } from '../merge-writes';

const BEFORE = 'a'.repeat(40);

function port(
  overrides: {
    readonly abort?: () => Promise<void>;
    readonly headAfter?: string;
    readonly unmergedAfterAbort?: boolean;
    readonly existing?: string | null;
  } = {},
): { port: GitMergeWritePort; removed: string[] } {
  const removed: string[] = [];
  let aborted = false;
  return {
    removed,
    port: {
      currentBranch: () => Promise.resolve('task'),
      repositoryRoot: () => Promise.resolve('/repo'),
      localBranchExists: () => Promise.resolve(true),
      baseWorktree: () =>
        Promise.resolve(
          overrides.existing === undefined ? '/repo' : overrides.existing,
        ),
      temporaryWorktree: () => '/tmp-worktree',
      addWorktree: () => Promise.resolve(),
      isDirty: () => Promise.resolve(false),
      merge: () => Promise.reject(new Error('CONFLICT (content)')),
      hasUnmergedPaths: () =>
        Promise.resolve(!aborted || overrides.unmergedAfterAbort === true),
      abort: async () => {
        await (overrides.abort ?? ((): Promise<void> => Promise.resolve()))();
        aborted = true;
      },
      head: () =>
        Promise.resolve(aborted ? (overrides.headAfter ?? BEFORE) : BEFORE),
      removeWorktree: (_root, path) => {
        removed.push(path);
        return Promise.resolve();
      },
    },
  };
}

describe('merge conflict state (CAN-4731)', () => {
  it('answers conflict only after a clean abort', async () => {
    await expect(
      mergeGitBranches(port().port, 'task', 'main'),
    ).resolves.toEqual({ outcome: 'conflict' });
  });

  it.each([
    [
      'the abort fails',
      { abort: (): Promise<void> => Promise.reject(new Error('abort')) },
    ],
    ['HEAD moved', { headAfter: 'b'.repeat(40) }],
    ['a path is still unmerged', { unmergedAfterAbort: true }],
  ] as const)(
    'refuses as abortFailed, never conflict, when %s',
    async (_case, overrides) => {
      const error: unknown = await mergeGitBranches(
        port(overrides).port,
        'task',
        'main',
      ).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(GitMergeRefusal);
      expect(error).toMatchObject({ reason: 'abortFailed' });
    },
  );

  it('still removes its temporary worktree when the abort fails', async () => {
    const { port: temporary, removed } = port({
      existing: null,
      abort: () => Promise.reject(new Error('abort')),
    });
    await expect(
      mergeGitBranches(temporary, 'task', 'main'),
    ).rejects.toMatchObject({ reason: 'abortFailed' });
    expect(removed).toEqual(['/tmp-worktree']);
  });
});
