'use client';

import type { JSX } from 'react';
import { MessagingAppsSkeleton } from '../messaging/messaging-apps-skeleton';
import { WebhooksSectionSkeleton } from '../webhook/webhooks-skeleton';

/**
 * `/account/integrations` before its page data arrives, in the page's own
 * column: Messaging apps, then Webhooks. Which channels and
 * sections are offered isn't known yet, so it assumes every messaging app
 * and both webhook types.
 */
export function accountIntegrationsLoadingBody(): JSX.Element {
  return (
    <div className="flex flex-col gap-10">
      <MessagingAppsSkeleton channels={['slack', 'telegram', 'discord']} />
      <WebhooksSectionSkeleton />
    </div>
  );
}
