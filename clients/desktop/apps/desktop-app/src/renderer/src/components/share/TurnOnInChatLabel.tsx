import { POSTHOG_REPLAY_MASK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { shareInstallTurnOnInChatLabelParts } from '@canopy/ui-app/sharing/share-install-copy';
import type { ReactNode } from 'react';

export function renderTurnOnInChatLabel(title: string): ReactNode {
  return (
    <span>
      {shareInstallTurnOnInChatLabelParts(title).map((part, index) =>
        part.kind === 'name' ? (
          <span key={index} className={POSTHOG_REPLAY_MASK_CLASS} title={title}>
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </span>
  );
}
