import { getCanopyRuntimeMode } from '@canopy/execution-engine/canopy-paths';
import {
  generateUniqueWorktreeName,
  isClaimableWorktreeName,
} from '@canopy/core-runtime/node/w5/worktree-identity';

export { ANIMAL_NAMES } from '@canopy/protocol/worktree-branch-names';

const DEV_WORKTREE_NAME_PREFIX = 'dev-';

/**
 * The prefix this host puts on generated worktree ids: `dev-` in dev runtime
 * mode, empty in production. Published in the session snapshot so a client
 * can claim an id the host will accept.
 */
export function getWorktreeIdClaimPrefix(): string {
  return getCanopyRuntimeMode() === 'dev' ? DEV_WORKTREE_NAME_PREFIX : '';
}

/** The name logic is core-runtime's, shared with the daemon (CAN-10304). */
export function generateUniqueAnimalName(existingNames: Set<string>): string {
  return generateUniqueWorktreeName(existingNames, getWorktreeIdClaimPrefix());
}

/**
 * Whether a client-claimed worktree name has the shape this host's generator
 * produces in its current mode. The claim names the checkout folder; the
 * worktree id stays a UUID. A claim from another mode (a `dev-` claim
 * against production) or with any other shape is not claimable.
 */
export function isClaimableWorktreeId(id: string): boolean {
  return isClaimableWorktreeName(id, getWorktreeIdClaimPrefix());
}
