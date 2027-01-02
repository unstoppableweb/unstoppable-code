import type { JSX, ReactNode } from 'react';
import { REPLAY_BLOCK_CLASS } from '../lib/replay-privacy';
import { DialogModal } from '../primitives/DialogModal';
import { SPACE_ROLE_GAP_CLASS, type SpaceRole } from '../primitives/Stack';

const CONTENT_CLASS = 'px-6 pb-6';

export function BackDetailOverlayShell({
  title,
  titleId,
  onBack,
  badge,
  badgeGap,
  children,
  blockContentFromReplay = false,
}: {
  title: string;
  titleId: string;
  onBack: () => void;
  badge?: ReactNode;
  badgeGap?: SpaceRole;
  children: ReactNode;
  blockContentFromReplay?: boolean;
}): JSX.Element {
  return (
    <DialogModal
      onClose={onBack}
      title={
        badge ? (
          <span
            className={`flex min-w-0 items-center ${SPACE_ROLE_GAP_CLASS[badgeGap ?? 'inline']}`}
          >
            <span className="truncate">{title}</span>
            {badge}
          </span>
        ) : (
          title
        )
      }
      titleId={titleId}
      maxWidth="2xl"
      headerBorder={false}
      inset="flush"
      trapFocus
    >
      <div
        className={
          blockContentFromReplay
            ? `${REPLAY_BLOCK_CLASS} ${CONTENT_CLASS}`
            : CONTENT_CLASS
        }
      >
        {children}
      </div>
    </DialogModal>
  );
}
