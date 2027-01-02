import { toAppError } from '@canopy/protocol/app-errors';
import { branchNameProblem } from '@canopy/protocol/worktree-branch-names';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';

const BRANCH_NAME_CONFLICT =
  'This name conflicts with an existing branch. Choose a different name.';

export function branchRenameRefusalText(
  error: unknown,
  name: string,
): string | null {
  const appError = toAppError(resolveClientAppError(error));
  if (appError?.code !== 'input.not_accepted') return null;
  return branchNameProblem(name) ?? BRANCH_NAME_CONFLICT;
}
