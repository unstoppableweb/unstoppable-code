'use client';

import {
  AvatarStack,
  Button,
  HoverCard,
  MenuLabel,
  TitlebarIconButton,
} from '@canopy/ui-shared/components';
import { ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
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
 * The top bar's Share control for a worktree or Cowork entry (CAN-10120,
 * CAN-10561, CAN-10560): the share icon, with the people here now as one
 * avatar stack in the same button. Anywhere on it opens the Share dialog.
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
  if (presence === null)
    return (
      <TitlebarIconButton
        icon={ShareIcon}
        aria-label="Share"
        data-testid="live-share-header-button"
        onClick={onClick}
      />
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
      <Button
        variant="ghost"
        size="compact"
        className="electron-no-drag"
        data-testid="live-share-header-button"
        onClick={(): void => {
          setPressed(true);
          onClick();
        }}
        onMouseLeave={(): void => setPressed(false)}
        onBlur={(): void => setPressed(false)}
      >
        {/* The name reads "Share, Sergii is here": the names stay inside
            the replay-blocked span, out of the button's own attributes. */}
        <span className="sr-only">Share, </span>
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
        <ShareIcon size="sm" aria-hidden="true" />
      </Button>
    </HoverCard>
  );
}
