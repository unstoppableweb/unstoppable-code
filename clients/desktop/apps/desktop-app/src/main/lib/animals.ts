import { getCanopyRuntimeMode } from '@canopy/execution-engine/canopy-paths';
import {
  generateUniqueWorktreeName,
  isClaimableWorktreeName,
} from '@canopy/core-runtime/node/w5/worktree-identity';

export { ANIMAL_NAMES } from '@canopy/protocol/worktree-branch-names';

const DEV_WORKTREE_NAME_PREFIX = 'dev-';

export function getWorktreeIdClaimPrefix(): string {
  return getCanopyRuntimeMode() === 'dev' ? DEV_WORKTREE_NAME_PREFIX : '';
}

export function generateUniqueAnimalName(existingNames: Set<string>): string {
  return generateUniqueWorktreeName(existingNames, getWorktreeIdClaimPrefix());
}

export function isClaimableWorktreeId(id: string): boolean {
  return isClaimableWorktreeName(id, getWorktreeIdClaimPrefix());
}
