import 'server-only';
import { projectUserOrganizationContext } from '@/lib/account/user-organization-context';
import type { BrowserFeatureFlagUser } from '@/lib/feature-flags/context';
import {
  isWebhookWorkflowsEnabledFor,
  webhookWorkflowsFlagState,
  type WebhookWorkflowsFlagState,
} from '@/lib/feature-flags/webhook-workflows';
import { isChannelDispatchPublishingEnabled } from '@/lib/messaging-channels/runtime/jobs';
import type { WorkflowTokenRow } from './store';

export interface WorkflowWebhookGate {
  isOnFor(
    user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
  ): Promise<boolean>;
  flagState(
    user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
  ): Promise<WebhookWorkflowsFlagState>;
  isDeploymentReady(): boolean;
}

export const DEFAULT_WORKFLOW_WEBHOOK_GATE: WorkflowWebhookGate = {
  isOnFor: isWebhookWorkflowsEnabledFor,
  flagState: webhookWorkflowsFlagState,
  isDeploymentReady: isChannelDispatchPublishingEnabled,
};

export function flagUserOfToken(
  token: WorkflowTokenRow,
): BrowserFeatureFlagUser & { readonly isAnonymous: boolean } {
  const { user } = token;
  return {
    id: user.id,
    externalId: user.externalId,
    email: user.email,
    name: user.name,
    role: user.role,
    isAnonymous: user.isAnonymous,
    ...projectUserOrganizationContext(user),
  };
}
