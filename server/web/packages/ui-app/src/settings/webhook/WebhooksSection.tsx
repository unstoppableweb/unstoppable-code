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
  readonly userId: string;
  readonly messageOffered: boolean;
  readonly onOpenRun?: (run: WorkflowWebhookRecentRun) => void;
  readonly whenAbsent?: ReactNode;
}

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
