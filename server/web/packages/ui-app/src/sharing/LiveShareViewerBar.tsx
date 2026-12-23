'use client';

import {
  AvatarStack,
  Badge,
  Button,
  DiffStatsBadge,
  PresenceAvatar,
  TitlebarIconButton,
  WorktreePrMetadata,
  type AvatarStackPerson,
  type WorktreeRowDiffStats,
  type WorktreeRowPrStatus,
} from '@canopy/ui-shared/components';
import { CloseIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import type { JSX } from 'react';
import { liveSharePresenceLabel } from './LiveShareButton';
import { LIVE_COLLABORATION_VIEWING_LABEL } from './live-collaboration-copy';

/** The owner's sidebar context row for the entry, read-only (CAN-10739). */
export interface LiveShareViewerContextRow {
  readonly pullRequest: WorktreeRowPrStatus | null;
  readonly diff: WorktreeRowDiffStats | null;
}

export interface LiveShareViewerBarProps {
  readonly title: string;
  readonly ownerName: string;
  readonly ownerImage: string | null;
  /** The worktree's name, once known. */
  readonly entryName?: string | null;
  /**
   * The owner's context row (its PR with CI, and lines changed), when the
   * owner's computer sends it.
   */
  readonly context?: LiveShareViewerContextRow | null;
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
 * A live share viewer's bar (CAN-10560): whose share this is on the left,
 * with the owner's sidebar context row (CAN-10739) after the worktree's
 * name; on the right, the follow control, the other people here, and Close.
 * Host-neutral and callback driven.
 *
 * The follow control says the state and offers the opposite action
 * (CAN-10739): while following, "Following <owner>" beside a "Stop
 * following" button; otherwise a "Follow <owner>" button. It is one button
 * whose label changes, so keyboard focus stays on it.
 */
export function LiveShareViewerBar({
  title,
  ownerName,
  ownerImage,
  entryName = null,
  context = null,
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
        {context !== null &&
          (context.pullRequest !== null || context.diff !== null) && (
            <span
              className="inline-flex shrink-0 items-center gap-1.5 text-s fg-tertiary"
              data-testid="live-share-context-row"
            >
              {context.pullRequest !== null && (
                <>
                  <span aria-hidden="true">·</span>
                  <WorktreePrMetadata
                    status={context.pullRequest}
                    testIdSuffix="-live-share"
                  />
                </>
              )}
              {context.diff !== null &&
                (context.diff.insertions > 0 || context.diff.deletions > 0) && (
                  <DiffStatsBadge stats={context.diff} variant="condensed" />
                )}
            </span>
          )}
      </span>
      <Badge>{LIVE_COLLABORATION_VIEWING_LABEL}</Badge>
      {reconnecting ? (
        <Badge data-testid="live-share-reconnecting">Reconnecting…</Badge>
      ) : (
        notUpdating && (
          <Badge data-testid="live-share-not-updating">Not updating</Badge>
        )
      )}
      <span className="flex-1" />
      {follow !== null && (
        <span
          className="inline-flex shrink-0 items-center gap-2"
          data-testid="live-share-follow-control"
        >
          <span
            role="status"
            className="text-s fg-secondary"
            data-testid="live-share-following"
          >
            {follow.following && (
              <>
                Following{' '}
                <span className={REPLAY_BLOCK_CLASS}>{ownerName}</span>
              </>
            )}
          </span>
          <Button
            variant="secondary"
            size="compact"
            data-testid={
              follow.following
                ? 'live-share-stop-following'
                : 'live-share-follow-pill'
            }
            onClick={
              follow.following ? follow.onStopFollowing : follow.onFollow
            }
          >
            {follow.following ? (
              'Stop following'
            ) : (
              <>
                Follow <span className={REPLAY_BLOCK_CLASS}>{ownerName}</span>
              </>
            )}
          </Button>
        </span>
      )}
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
