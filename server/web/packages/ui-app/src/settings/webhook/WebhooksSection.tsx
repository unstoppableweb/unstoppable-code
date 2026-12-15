'use client';

import type { JSX, ReactNode } from 'react';
import {
  DelayedLoadingPlaceholder,
  SettingsRowsGroup,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import type { WorkflowWebhookRecentRun } from '@canopy/protocol/settings/account-workflow-webhooks';
import { MessageWebhooks } from './WebhookMessagingApp';
import { WorkflowWebhooks } from './WorkflowWebhooks';
import { WebhookRowsSkeleton } from './webhooks-skeleton';
import { WEBHOOKS_SECTION_TITLE } from './workflow-webhook-copy';

export interface WebhooksSectionProps {
  /** The signed-in session user; a change drops pending work and reloads. */
  readonly userId: string;
  /** Whether message webhooks are offered (the CAN-9006 webhook flag). */
  readonly messageOffered: boolean;
  /** Opens a workflow webhook request's run, where the host can. */
  readonly onOpenRun?: (run: WorkflowWebhookRecentRun) => void;
  /** Shown in the section's place when neither kind is offered. */
  readonly whenAbsent?: ReactNode;
}

/**
 * Settings → Connections → Webhooks, shared by desktop and web: its own
 * section, apart from Messaging apps. Message webhooks (send a message to
 * the Orchestrator, get a response) and Workflow webhooks (run a workflow
 * with inputs, get results), each a type row with Add and its defined
 * webhooks beneath it. Message webhooks stay reachable when workflow
 * webhooks aren't offered; the section is absent when neither is, or
 * `whenAbsent` stands in its place.
 */
export function WebhooksSection({
  userId,
  messageOffered,
  onOpenRun,
  whenAbsent = null,
}: WebhooksSectionProps): JSX.Element {
  return (
    <MessageWebhooks userId={userId} offered={messageOffered}>
      {(message) => (
        <WorkflowWebhooks
          userId={userId}
          {...(onOpenRun === undefined ? {} : { onOpenRun })}
        >
          {(workflow) => {
            if (!message.offered && !workflow.available) return whenAbsent;
            const loading =
              (message.offered && message.loading) ||
              (workflow.available && workflow.loading);
            return (
              <SettingsRowsSection
                title={WEBHOOKS_SECTION_TITLE}
                ariaLabel={WEBHOOKS_SECTION_TITLE}
                dataTestId="webhooks-section"
              >
                {loading && !message.offered ? (
                  // Workflow webhooks may turn out not to be offered, so
                  // their row is a sample until the read answers.
                  <DelayedLoadingPlaceholder>
                    <WebhookRowsSkeleton kinds={['workflow']} />
                  </DelayedLoadingPlaceholder>
                ) : (
                  <SettingsRowsGroup dataTestId="webhooks-group">
                    {message.rows}
                    {workflow.available ? workflow.rows : null}
                  </SettingsRowsGroup>
                )}
                {message.overlays}
                {workflow.overlays}
              </SettingsRowsSection>
            );
          }}
        </WorkflowWebhooks>
      )}
    </MessageWebhooks>
  );
}
