'use client';

import { useState, type JSX } from 'react';
import type { RemoteControlChatUsageLimit } from '@canopy/protocol/remote-control/shell';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';

const DESKTOP_OWNER: CreditsNoticeOwner = { kind: 'unknown' };
const DESKTOP_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

export function RemoteControlUsageLimitBanner({
  usageLimit,
}: {
  readonly usageLimit: RemoteControlChatUsageLimit;
}): JSX.Element | null {
  const [dismissedKey, setDismissedKey] = useState<string | null>(null);
  if (dismissedKey === usageLimit.dismissKey) return null;

  const resetsLabel =
    typeof usageLimit.resetsAt === 'number' &&
    Number.isFinite(usageLimit.resetsAt)
      ? new Date(usageLimit.resetsAt).toLocaleString()
      : null;

  return (
    <CreditsNotice
      condition="quota_limit"
      owner={DESKTOP_OWNER}
      placement="composer"
      purchase={DESKTOP_PURCHASE}
      provider={usageLimit.provider}
      data-testid="remote-control-usage-limit-banner"
      onDismiss={(): void => setDismissedKey(usageLimit.dismissKey)}
      dismissLabel="Dismiss usage limit notice"
      dismissTestId="remote-control-usage-limit-dismiss"
    >
      {resetsLabel
        ? `Your limit resets around ${resetsLabel}. You can wait, or switch provider in the desktop app.`
        : 'You can wait for your limit to reset, or switch provider in the desktop app.'}
    </CreditsNotice>
  );
}
