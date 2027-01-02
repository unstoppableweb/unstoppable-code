import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { prepareSessionWorkOwner } from '../agents/work-owner';
import { checkedWorkOwner } from '../canopy-runtime/daemon-turn-credentials';
import { isModelBlockedByStoredPolicy } from '../lib/model-policy-state';
import { resolveSendBillingRefusal } from '../lib/send-billing-refusal';

export async function assertAutomationPaid(
  { projectId, worktreeId, chatId, model }: ChatSendMessageRequest,
  executionContext = 'personal',
): Promise<void> {
  if (!model) return;
  const run = { projectId, worktreeId, chatId, executionContext };
  const workOwner = checkedWorkOwner(
    { owner: await prepareSessionWorkOwner(run).owner },
    executionContext,
  );
  if (await isModelBlockedByStoredPolicy(model, workOwner))
    throw new Error('This model is blocked by your organization policy.');
  const refusal = await resolveSendBillingRefusal({
    concreteModel: model,
    credentialScope: { workspaceId: projectId, workOwner },
  });
  if (refusal) throw refusal;
}
