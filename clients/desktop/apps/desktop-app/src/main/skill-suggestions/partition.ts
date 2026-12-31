import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import {
  peekSessionWorkOwner,
  resolveBackgroundWorkOwner,
} from '../agents/work-owner';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import {
  partitionKeyFor,
  type SkillSuggestionPartition,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/partition-key';

// The pure key format moved to core-runtime (CAN-9911): core-daemon parses
// stored partitions without main's owner and memory policy resolvers.
export {
  isPrivatePartition,
  isPrivatePartitionOfWorkspace,
  parsePartitionKey,
  partitionKeyFor,
  type SkillSuggestionPartition,
  type SkillSuggestionPartitionKey,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/partition-key';

export interface PartitionTurnIds {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export interface PartitionResolverDeps {
  resolvePolicy: typeof resolveLocalMemoryPolicy;
  peekSessionOwner: typeof peekSessionWorkOwner;
  resolvePersistedOwner: (
    workspaceId: string,
  ) => Promise<WorkOwner | undefined>;
}

const defaultDeps: PartitionResolverDeps = {
  resolvePolicy: resolveLocalMemoryPolicy,
  peekSessionOwner: peekSessionWorkOwner,
  // In the Personal context the persisted workspace owner decides.
  resolvePersistedOwner: (workspaceId) =>
    resolveBackgroundWorkOwner({ projectId: workspaceId }, undefined),
};

/**
 * The partition a turn belongs to, or `null` when it must not be recorded:
 * the workspace policy is `blocked` or `unscoped`, or no owner is readable.
 * Does not depend on the global local-memory preference.
 */
export async function resolveTurnPartition(
  ids: PartitionTurnIds,
  deps: PartitionResolverDeps = defaultDeps,
): Promise<SkillSuggestionPartition | null> {
  const policy = await deps.resolvePolicy({
    projectId: ids.projectId,
    worktreeId: ids.worktreeId,
  });
  if (policy.kind !== 'scoped') return null;
  const owner =
    (await deps.peekSessionOwner(ids)) ??
    (await deps.resolvePersistedOwner(policy.workspaceId));
  if (!owner) return null;
  const privateWorkspaceId = policy.privateMemory ? policy.workspaceId : null;
  return {
    key: partitionKeyFor(owner, privateWorkspaceId),
    owner,
    privateWorkspaceId,
  };
}
