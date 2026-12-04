'use client';

import type { JSX } from 'react';
import { LoadingSpinner } from '@canopy/ui-shared/components';
import { REPLAY_MASK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface BotOpeningRegionProps {
  /** The opening Bot's name, as its sidebar row shows it; null if unknown. */
  readonly botName: string | null;
  readonly testId: string;
}

/**
 * A Bot page's body while the Bot's chat opens (CAN-8917): one centered
 * spinner over a line naming the Bot. It fills the region it is placed in,
 * so a host lays it over the area the chat will take.
 */
export function BotOpeningRegion({
  botName,
  testId,
}: BotOpeningRegionProps): JSX.Element {
  return (
    <div
      role="status"
      className="flex size-full flex-col items-center justify-center gap-3"
      data-testid={testId}
    >
      <LoadingSpinner tone="secondary" sizePx={16} decorative />
      <p className="text-pretty text-m fg-secondary">
        {botName === null ? (
          'Opening Bot…'
        ) : (
          <>
            Opening <span className={REPLAY_MASK_CLASS}>{botName}</span>…
          </>
        )}
      </p>
    </div>
  );
}
