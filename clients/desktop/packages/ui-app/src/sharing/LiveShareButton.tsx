'use client';

import {
  ActivityActionRow,
  useInActivityCard,
  AvatarStack,
  Button,
  HoverCard,
  MenuLabel,
  TitlebarIconButton,
} from '@canopy/ui-shared/components';
import { UserGroupIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  REPLAY_BLOCK_CLASS,
  REPLAY_MASK_CLASS,
} from '@canopy/ui-shared/lib/replay-privacy';
import { useState, type JSX } from 'react';
import {
  LiveSharePersonRow,
  liveSharePersonDetail,
  type LiveSharePersonIdentity,
} from './live-share-people';
import { LIVE_COLLABORATION_TITLE } from './live-collaboration-copy';

export interface LiveShareButtonViewer {
  readonly id: string;
  readonly identity: LiveSharePersonIdentity;
  readonly following?: boolean;
  readonly chatTitle?: string | null;
}

export function liveSharePresenceLabel(
  names: readonly string[],
): string | null {
  const [first, second, third] = names;
  if (first === undefined) return null;
  if (second === undefined) return `${first} is here`;
  if (names.length === 2) return `${first} and ${second} are here`;
  if (names.length === 3 && third !== undefined)
    return `${first}, ${second} and ${third} are here`;
  return `${first}, ${second} and ${names.length - 2} others are here`;
}

export function liveShareFollowingLabel(
  names: readonly string[],
): string | null {
  const [first, second] = names;
  if (first === undefined) return null;
  if (second === undefined) return `${first} follows your view.`;
  if (names.length === 2) return `${first} and ${second} follow your view.`;
  return `${String(names.length)} people follow your view.`;
}

export function LiveShareButton({
  viewing,
  onClick,
}: {
  readonly viewing: readonly LiveShareButtonViewer[];
  readonly onClick: () => void;
}): JSX.Element {
  const here = liveSharePresenceLabel(
    viewing.map((viewer) => viewer.identity.displayName),
  );
  const following = liveShareFollowingLabel(
    viewing
      .filter((viewer) => viewer.following)
      .map((viewer) => viewer.identity.displayName),
  );
  const presence =
    here === null ? null : following === null ? here : `${here}. ${following}`;
  const [pressed, setPressed] = useState(false);
  const card = useInActivityCard();
  if (card && presence === null)
    return (
      <ActivityActionRow
        icon={<UserGroupIcon />}
        label={LIVE_COLLABORATION_TITLE}
        testId="live-share-header-button"
        onClick={onClick}
      />
    );
  if (presence === null)
    return (
      <TitlebarIconButton
        icon={UserGroupIcon}
        aria-label={LIVE_COLLABORATION_TITLE}
        data-testid="live-share-header-button"
        onClick={onClick}
      />
    );
  const handleClick = (): void => {
    setPressed(true);
    onClick();
  };
  const release = (): void => setPressed(false);
  const avatars = (
    <span
      className={`flex ${REPLAY_BLOCK_CLASS}`}
      data-testid="live-share-header-viewing"
      data-count={viewing.length}
    >
      <span className="sr-only">{presence}</span>
      <AvatarStack
        size="sm"
        people={viewing.map((viewer) => ({
          id: viewer.id,
          name: viewer.identity.displayName,
          image: viewer.identity.image,
        }))}
      />
    </span>
  );
  return (
    <HoverCard
      suppressed={pressed}
      elevation="menu"
      surfacePadding="frame"
      surfaceWidth="preview-card"
      content={
        <div className="flex flex-col" data-testid="live-share-presence-list">
          <MenuLabel>Here now</MenuLabel>
          {viewing.map((viewer) => (
            <div key={viewer.id} className="flex min-w-0 px-2 py-1.5">
              <LiveSharePersonRow
                identity={viewer.identity}
                presence="here"
                detail={liveSharePersonDetail(viewer.identity, [
                  viewer.chatTitle ? (
                    <span key="chat" className={REPLAY_MASK_CLASS}>
                      In “{viewer.chatTitle}”
                    </span>
                  ) : null,
                  viewer.following === true ? 'Following you' : null,
                ])}
              />
            </div>
          ))}
        </div>
      }
    >
      {card ? (
        <ActivityActionRow
          icon={<UserGroupIcon />}
          label={LIVE_COLLABORATION_TITLE}
          testId="live-share-header-button"
          onClick={handleClick}
          buttonProps={{ onMouseLeave: release, onBlur: release }}
        >
          {avatars}
        </ActivityActionRow>
      ) : (
        <Button
          variant="ghost"
          size="compact"
          className="electron-no-drag"
          data-testid="live-share-header-button"
          onClick={handleClick}
          onMouseLeave={release}
          onBlur={release}
        >
          <span className="sr-only">{`${LIVE_COLLABORATION_TITLE}, `}</span>
          {avatars}
          <UserGroupIcon size="sm" aria-hidden="true" />
        </Button>
      )}
    </HoverCard>
  );
}
