import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import {
  AppErrorSchema,
  getAppErrorDefinition,
  type AppError,
} from '@canopy/protocol/app-errors';
import { githubAuthFailureCode } from './github-push-auth-failure';

export type GitFailureSource =
  | 'git.commit_and_push'
  | 'git.commit_message'
  | 'git.create_pr'
  | 'git.merge_local'
  | 'git.merge_pr'
  | 'git.pull'
  | 'git.push';

export function reportRepoGitFailure(
  error: unknown,
  source: GitFailureSource,
): AppError | undefined {
  if (githubAuthFailureCode(error)) return undefined;
  return recordWireSafeError(error, source);
}

export function reportGitSetupFailure(error: unknown): AppError | undefined {
  return recordWireSafeError(error, 'worktree.git_setup');
}

export class WorktreeSetupNotStartedError extends Error {
  constructor() {
    super('Setup was not started for this step');
    this.name = 'WorktreeSetupNotStartedError';
  }
}

export function reportPostCreateSetupFailure(error: unknown): void {
  if (error instanceof WorktreeSetupNotStartedError) return;
  reportGitSetupFailure(error);
}

function recordWireSafeError(
  error: unknown,
  source: GitFailureSource | 'worktree.git_setup',
): AppError | undefined {
  const report = reportMainAppError(error, { source });
  if (report === undefined || report.disposition === 'none') return undefined;
  return AppErrorSchema.parse({
    ...report.error,
    copy: getAppErrorDefinition(report.error.code).copy,
    detail: { message: report.error.code },
  });
}
