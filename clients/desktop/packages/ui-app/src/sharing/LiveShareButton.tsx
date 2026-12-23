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
  /** Who they are, from the share's people (CAN-10562). */
  readonly identity: LiveSharePersonIdentity;
  /** Following the owner's view (CAN-10565). */
  readonly following?: boolean;
  /** The chat they have open, when known (CAN-10560). */
  readonly chatTitle?: string | null;
}

/**
 * Who is here, for the control's accessible name (CAN-10561, CAN-10560): "Sergii is here",
 * "Sergii and Priya are here", "Sergii, Priya and Sam are here", then
 * "Sergii, Priya and 2 others are here". Presence, never watching.
 */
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

/**
 * Who follows the owner's view, after who is here (CAN-10565): "Sergii
 * follows your view.", "Sergii and Priya follow your view.", "3 people
 * follow your view."
 */
export function liveShareFollowingLabel(
  names: readonly string[],
): string | null {
  const [first, second] = names;
  if (first === undefined) return null;
  if (second === undefined) return `${first} follows your view.`;
  if (names.length === 2) return `${first} and ${second} follow your view.`;
  return `${String(names.length)} people follow your view.`;
}

/**
 * The top bar's Collaborate live control for a worktree or Cowork entry
 * (CAN-10120, CAN-10561, CAN-10560, CAN-10741): the people icon, with the
 * people here now as one avatar stack in the same button. Anywhere on it
 * opens the owner's dialog.
 * Hover or focus opens a card listing each person here, where they are and
 * whether they follow. Host-neutral; the host decides when to show it.
 *
 * It sits in the top bar's window-drag strip, so it carries
 * `electron-no-drag` itself: without it macOS takes the click as a window
 * drag and the dialog never opens.
 */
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
  // Pressing the control opens the dialog: its card closes and stays closed
  // until the pointer leaves or focus moves, so it never sits over the
  // dialog and takes the Escape that should close it.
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
  // Keep the names inside the replay-blocked element in both presentations.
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
