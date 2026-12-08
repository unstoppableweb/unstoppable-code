// ---------------------------------------------------------------------------
// Whether workflow webhooks are open for an account. Two parts:
//
// - the flags: the personal webhook flag and `canopy-desktop-webhook-workflows`,
//   both on for the account (`isWebhookWorkflowsEnabledFor`);
// - the deployment: the channel worker's dispatch topic is configured, so an
//   accepted request has a consumer. Without it the feature reads as
//   unavailable and nothing is accepted, instead of queueing work nobody
//   will run. The bounded sweeper still runs every few seconds when the
//   topic is set but a wake publish fails.
// ---------------------------------------------------------------------------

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
  /**
   * The flags for work already accepted (queued starts, callbacks): `unknown`
   * when the lookup failed, which defers that work instead of failing it.
   */
  flagState(
    user: BrowserFeatureFlagUser & { readonly isAnonymous: boolean },
  ): Promise<WebhookWorkflowsFlagState>;
  /**
   * Whether this deployment is set up to hand accepted requests to a worker
   * (its dispatch topic is configured). It doesn't prove a worker is
   * consuming; the bounded sweep is what runs them.
   */
  isDeploymentReady(): boolean;
}

export const DEFAULT_WORKFLOW_WEBHOOK_GATE: WorkflowWebhookGate = {
  isOnFor: isWebhookWorkflowsEnabledFor,
  flagState: webhookWorkflowsFlagState,
  isDeploymentReady: isChannelDispatchPublishingEnabled,
};

/** The flag user of a token's account. */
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
