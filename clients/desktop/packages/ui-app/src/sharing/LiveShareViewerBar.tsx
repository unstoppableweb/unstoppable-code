'use client';

import {
  AvatarStack,
  Badge,
  Button,
  PresenceAvatar,
  TitlebarIconButton,
  type AvatarStackPerson,
} from '@canopy/ui-shared/components';
import { CloseIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { JSX } from 'react';
import { liveSharePresenceLabel } from './LiveShareButton';

export interface LiveShareViewerBarProps {
  readonly title: string;
  readonly ownerName: string;
  readonly ownerImage: string | null;
  /** The worktree's name, once known. */
  readonly entryName?: string | null;
  /** The owner's computer is connected now. */
  readonly connected: boolean;
  readonly reconnecting: boolean;
  readonly notUpdating: boolean;
  /** Null when the owner's computer publishes no layout. */
  readonly follow: {
    readonly following: boolean;
    readonly onFollow: () => void;
    readonly onStopFollowing: () => void;
  } | null;
  /** The other people in the chats this view has open. */
  readonly others: readonly AvatarStackPerson[];
  /** Shown as "N here" only when `others` cannot be known. */
  readonly fallbackCount?: number;
  readonly onClose: () => void;
}

/**
 * A live share viewer's bar (CAN-10560): whose share this is on the left; on
 * the right, following as a control that is always there (the two states
 * share one place, so nothing else moves), the other people here, and
 * Close. Host-neutral and callback driven.
 */
export function LiveShareViewerBar({
  title,
  ownerName,
  ownerImage,
  entryName = null,
  connected,
  reconnecting,
  notUpdating,
  follow,
  others,
  fallbackCount,
  onClose,
}: LiveShareViewerBarProps): JSX.Element {
  const othersLabel = liveSharePresenceLabel(
    others.map((person) => person.name),
  );
  return (
    <div className="flex h-11 min-w-0 shrink-0 items-center gap-3">
      <PresenceAvatar
        name={ownerName}
        image={ownerImage}
        size="md"
        presence={connected ? 'here' : 'away'}
        presenceLabel={
          connected
            ? "Owner's computer is online"
            : "Owner's computer is offline"
        }
      />
      <span className="flex min-w-0 items-baseline gap-2">
        <span
          className={`truncate text-m font-medium fg-primary ${REPLAY_MASK_CLASS}`}
        >
          {title}
        </span>
        <span className="shrink-0 text-s fg-tertiary">
          <span className={REPLAY_BLOCK_CLASS}>{ownerName}</span>
          {entryName !== null && entryName !== '' && (
            <>
              {' · '}
              <span className={REPLAY_MASK_CLASS}>{entryName}</span>
            </>
          )}
        </span>
      </span>
      <Badge>View only</Badge>
      {reconnecting ? (
        <Badge data-testid="live-share-reconnecting">Reconnecting…</Badge>
      ) : (
        notUpdating && (
          <Badge data-testid="live-share-not-updating">Not updating</Badge>
        )
      )}
      <span className="flex-1" />
      {follow !== null &&
        (follow.following ? (
          <Button
            variant="ghost"
            size="compact"
            aria-pressed
            pressedHover
            data-testid="live-share-following"
            onClick={follow.onStopFollowing}
          >
            Following <span className={REPLAY_BLOCK_CLASS}>{ownerName}</span>
          </Button>
        ) : (
          <Button
            variant="secondary"
            size="compact"
            data-testid="live-share-follow-pill"
            onClick={follow.onFollow}
          >
            Follow <span className={REPLAY_BLOCK_CLASS}>{ownerName}</span>
          </Button>
        ))}
      {others.length > 0 ? (
        <span
          className="inline-flex items-center"
          data-testid="live-share-viewing-others"
        >
          {othersLabel !== null && (
            <span className={`sr-only ${REPLAY_BLOCK_CLASS}`}>
              {othersLabel}
            </span>
          )}
          <AvatarStack size="sm" people={others} />
        </span>
      ) : (
        fallbackCount !== undefined &&
        fallbackCount > 0 && (
          <span
            className="text-s fg-secondary"
            data-testid="live-share-viewing-count"
          >
            {fallbackCount} here
          </span>
        )
      )}
      <TitlebarIconButton
        icon={CloseIcon}
        aria-label="Close"
        onClick={onClose}
      />
    </div>
  );
}
