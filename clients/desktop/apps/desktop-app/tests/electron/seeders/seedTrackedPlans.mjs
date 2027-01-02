import path from 'node:path';
import { writeJson } from './fsHelpers.mjs';

export function seedTrackedPlans({
  userDataDir,
  workspaceId,
  worktreeId,
  plans,
}) {
  if (!userDataDir) {
    throw new Error('seedTrackedPlans requires userDataDir');
  }
  if (!workspaceId) {
    throw new Error('seedTrackedPlans requires workspaceId');
  }
  if (!worktreeId) {
    throw new Error('seedTrackedPlans requires worktreeId');
  }
  if (!Array.isArray(plans)) {
    throw new Error('seedTrackedPlans requires plans');
  }

  writeJson(
    path.join(
      userDataDir,
      'workspaces',
      workspaceId,
      'plans',
      `${worktreeId}.json`,
    ),
    { version: 1, plans },
  );
}
