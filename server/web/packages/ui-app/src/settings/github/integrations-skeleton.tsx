'use client';

import type { JSX } from 'react';
import { MessagingAppsSkeleton } from '../messaging/messaging-apps-skeleton';
import { WebhooksSectionSkeleton } from '../webhook/webhooks-skeleton';

export function accountIntegrationsLoadingBody(): JSX.Element {
  return (
    <div className="flex flex-col gap-10">
      <MessagingAppsSkeleton channels={['slack', 'telegram', 'discord']} />
      <WebhooksSectionSkeleton />
    </div>
  );
}
