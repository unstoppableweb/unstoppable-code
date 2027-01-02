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

export interface LiveShareViewerContextRow {
  readonly pullRequest: WorktreeRowPrStatus | null;
  readonly diff: WorktreeRowDiffStats | null;
}

export interface LiveShareViewerBarProps {
  readonly title: string;
  readonly ownerName: string;
  readonly ownerImage: string | null;
  readonly entryName?: string | null;
  readonly context?: LiveShareViewerContextRow | null;
  readonly connected: boolean;
  readonly reconnecting: boolean;
  readonly notUpdating: boolean;
  readonly follow: {
    readonly following: boolean;
    readonly onFollow: () => void;
    readonly onStopFollowing: () => void;
  } | null;
  readonly others: readonly AvatarStackPerson[];
  readonly fallbackCount?: number;
  readonly onClose: () => void;
}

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
