'use client';

import { Button } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { JSX } from 'react';

/**
 * "Follow Aaron" (CAN-10565): a row at the top of a live share viewer's grid
 * once they changed their layout and stopped following the owner, above the
 * tab strips rather than over them. Pressing it applies the owner's current
 * layout and follows again. Host-neutral; the host decides when to show it.
 */
export function LiveShareFollowOwner({
  ownerName,
  onFollow,
}: {
  readonly ownerName: string;
  readonly onFollow: () => void;
}): JSX.Element {
  return (
    <div className="flex shrink-0 justify-center py-1.5">
      <Button
        variant="secondary"
        size="compact"
        data-testid="live-share-follow-pill"
        onClick={onFollow}
      >
        Follow <span className={REPLAY_BLOCK_CLASS}>{ownerName}</span>
      </Button>
    </div>
  );
}
