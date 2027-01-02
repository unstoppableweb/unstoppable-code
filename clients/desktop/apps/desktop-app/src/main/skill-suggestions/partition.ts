import {
  peekSessionWorkOwner,
  resolveBackgroundWorkOwner,
} from '../agents/work-owner';
import { resolveLocalMemoryPolicy } from '../memory/local/policy';
import {
  partitionKeyFor,
  type SkillSuggestionPartition,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/partition-key';

export {
  isPrivatePartitionOfWorkspace,
  parsePartitionKey,
  type SkillSuggestionPartition,
} from '@canopy/core-runtime/node/catalog/skill-suggestions/partition-key';

export interface PartitionTurnIds {
  projectId: string;
  worktreeId: string;
  chatId: string;
}

export async function resolveTurnPartition(
  ids: PartitionTurnIds,
): Promise<SkillSuggestionPartition | null> {
  const policy = await resolveLocalMemoryPolicy({
    projectId: ids.projectId,
    worktreeId: ids.worktreeId,
  });
  if (policy.kind !== 'scoped') return null;
  const owner =
    (await peekSessionWorkOwner(ids)) ??
    (await resolveBackgroundWorkOwner(
      { projectId: policy.workspaceId },
      undefined,
    ));
  if (!owner) return null;
  const privateWorkspaceId = policy.privateMemory ? policy.workspaceId : null;
  return {
    key: partitionKeyFor(owner, privateWorkspaceId),
    owner,
    privateWorkspaceId,
  };
}
