import type { ChatModel } from '@canopy/desktop-shared/types';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { isModelBlockedByStoredPolicy } from '../../lib/model-policy-state';
import { resolveHelperWorkOwner } from '../../ollama/helper-invocation';

export async function isLocalMemoryModelBlockedByPolicy(
  model: ChatModel,
  workspaceId?: string,
  owner?: { workOwner: WorkOwner | null },
): Promise<boolean> {
  const workOwner = await resolveHelperWorkOwner({
    ...(workspaceId ? { workspaceId } : {}),
    ...(owner ? { workOwner: owner.workOwner } : {}),
  });
  return isModelBlockedByStoredPolicy(model, workOwner);
}
