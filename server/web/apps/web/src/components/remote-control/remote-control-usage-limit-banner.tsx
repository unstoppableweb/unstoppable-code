'use client';

import { useState, type JSX } from 'react';
import type { RemoteControlChatUsageLimit } from '@canopy/protocol/remote-control/shell';
import {
  CreditsNotice,
  type CreditsNoticeOwner,
  type CreditsNoticePurchase,
} from '@canopy/ui-app/credits';

// The paired desktop's limit carries no paying owner, and the Portal has no
// command to route the desktop chat onto credits, so the notice offers no
// purchase: the desktop's own banner does.
const DESKTOP_OWNER: CreditsNoticeOwner = { kind: 'unknown' };
const DESKTOP_PURCHASE: CreditsNoticePurchase = { kind: 'elsewhere' };

/**
 * Portal mirror of the desktop composer usage-limit banner (CAN-2601). The
 * raw provider limit frames are never projected as transcript messages; this
 * banner, driven by `RemoteControlChatSummaryEntity.usageLimit`, is the portal's
 * whole rendering of a provider quota limit: the shared `CreditsNotice`'s
 * usage-limit frame, as the desktop's `AiCreditsUsageLimitBanner` renders it,
 * minus the recovery CTAs (AI-credits routing, plans, and schedule-resume are
 * desktop-local flows with no portal command surface yet).
 *
 * Dismissal is local to this browser session, keyed on the wire `dismissKey`:
 * a later limit event carries a new key and re-shows the banner. The desktop's
 * own dismissal clears the wire field entirely, which also hides it here.
 */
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
      {/* Reworded only (CAN-6860): provider choice is the desktop
          composer's, so this mirror names it without offering it. */}
      {resetsLabel
        ? `Your limit resets around ${resetsLabel}. You can wait, or switch provider in the desktop app.`
        : 'You can wait for your limit to reset, or switch provider in the desktop app.'}
    </CreditsNotice>
  );
}
