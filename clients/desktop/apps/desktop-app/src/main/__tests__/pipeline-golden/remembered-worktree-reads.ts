import type * as WorktreeBaseBranchEnv from '../../pipelines/worktree-base-branch-env';
import type * as WorktreeService from '../../lib/worktree-service';

type ReadRecord = typeof WorktreeService.getWorktreeCliRecord;
type ReadBaseBranch = typeof WorktreeBaseBranchEnv.buildPipelineBaseBranchEnv;

function rememberAnswers<Args extends unknown[], Answer>(
  answers: Map<string, Promise<Answer>>,
  read: (...args: Args) => Promise<Answer>,
): (...args: Args) => Promise<Answer> {
  return async (...args) => {
    const key = JSON.stringify(args);
    const answer = answers.get(key) ?? read(...args);
    answers.set(key, answer);
    try {
      return structuredClone(await answer);
    } catch (error) {
      answers.delete(key);
      throw error;
    }
  };
}

interface RememberedWorktreeReads {
  use(): Promise<void>;
  stop(): void;
}

export function rememberWorktreeReads(): RememberedWorktreeReads {
  const records = new Map<string, ReturnType<ReadRecord>>();
  const baseBranches = new Map<string, ReturnType<ReadBaseBranch>>();
  let restore: (() => void) | undefined;
  return {
    use: async (): Promise<void> => {
      const worktrees = await import('../../lib/worktree-service');
      const environment =
        await import('../../pipelines/worktree-base-branch-env');
      const readRecord = worktrees.getWorktreeCliRecord;
      const readBaseBranch = environment.buildPipelineBaseBranchEnv;
      const record = jest
        .spyOn(worktrees, 'getWorktreeCliRecord')
        .mockImplementation(rememberAnswers(records, readRecord));
      const baseBranch = jest
        .spyOn(environment, 'buildPipelineBaseBranchEnv')
        .mockImplementation(rememberAnswers(baseBranches, readBaseBranch));
      restore = (): void => {
        record.mockRestore();
        baseBranch.mockRestore();
      };
    },
    stop: (): void => {
      restore?.();
      restore = undefined;
    },
  };
}
