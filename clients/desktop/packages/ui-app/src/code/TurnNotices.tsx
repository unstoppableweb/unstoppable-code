import type { JSX } from 'react';
import { Notice } from '@canopy/ui-shared/components';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';

export interface ChatTurnNotice {
  readonly kind: 'capability_copy_stale';
  readonly name: string;
}

export function TurnNotices({
  notices,
}: {
  readonly notices: readonly ChatTurnNotice[] | undefined;
}): JSX.Element | null {
  if (!notices || notices.length === 0) return null;
  return (
    <div className="flex flex-col gap-1" data-testid="chat-turn-notices">
      {notices.map((notice) => (
        <Notice
          key={`${notice.kind}:${notice.name}`}
          intent="neutral"
          icon={null}
        >
          <span className={REPLAY_BLOCK_CLASS}>
            Used the last published copy of {notice.name}.
          </span>
        </Notice>
      ))}
    </div>
  );
}
