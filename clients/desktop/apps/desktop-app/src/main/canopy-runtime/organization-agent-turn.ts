import type { ToolsOnMainReason } from '@canopy/core-runtime/node/agent/tools-on-turns';
import { parseWorkspaceContext } from '@canopy/protocol/workspace-context';

export async function organizationTurnKeptBy(
  executionContext: string | undefined,
  model: string | undefined,
): Promise<
  Extract<ToolsOnMainReason, 'settings_unread' | 'model_blocked'> | undefined
> {
  if (executionContext === undefined || executionContext === 'personal')
    return undefined;
  const owner = parseWorkspaceContext(executionContext);
  if (owner?.kind !== 'organization') return 'settings_unread';
  const { isModelBlockedByStoredPolicy } =
    await import('../lib/model-policy-state');
  return (await isModelBlockedByStoredPolicy(model, owner))
    ? 'model_blocked'
    : undefined;
}
