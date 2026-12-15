'use client';

import { Button, DisplayAvatar, Dot } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { JSX } from 'react';

export interface LiveShareButtonViewer {
  readonly id: string;
  /** The person's email or name, shown only as an avatar initial. */
  readonly label: string;
}

/**
 * The header's Share button for a worktree or Cowork entry (CAN-10120,
 * D15): who is watching now, as an avatar stack with a green dot, then
 * Share. Host-neutral; the host decides when to show it.
 */
export function LiveShareButton({
  viewing,
  onClick,
}: {
  readonly viewing: readonly LiveShareButtonViewer[];
  readonly onClick: () => void;
}): JSX.Element {
  return (
    <div className="flex items-center gap-2">
      {viewing.length > 0 && (
        <span
          className="flex items-center gap-1"
          role="img"
          aria-label={`${viewing.length} viewing now`}
          data-testid="live-share-header-viewing"
        >
          <span className={`flex -space-x-1.5 ${REPLAY_BLOCK_CLASS}`}>
            {viewing.slice(0, 3).map((viewer) => (
              <DisplayAvatar key={viewer.id} name={viewer.label} />
            ))}
          </span>
          <Dot tone="success" />
        </span>
      )}
      <Button
        variant="ghost"
        size="compact"
        data-testid="live-share-header-button"
        onClick={onClick}
      >
        Share
      </Button>
    </div>
  );
}
