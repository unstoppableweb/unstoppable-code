'use client';

import {
  Button,
  DisplayAvatar,
  TitlebarIconButton,
  Tooltip,
} from '@canopy/ui-shared/components';
import { ShareIcon } from '@canopy/ui-shared/icons/AppIcons';
import { REPLAY_BLOCK_CLASS } from '@canopy/ui-shared/lib/replay-privacy';
import type { JSX } from 'react';
import {
  LiveSharePersonName,
  type LiveSharePersonIdentity,
} from './live-share-people';

export interface LiveShareButtonViewer {
  readonly id: string;
  /** Who they are, from the share's people (CAN-10562). */
  readonly identity: LiveSharePersonIdentity;
  /** Following the owner's view (CAN-10565). */
  readonly following?: boolean;
}

/** Avatars the control shows before "+N". */
const MAX_AVATARS = 3;

/**
 * Who is here, for the control's tooltip (CAN-10561): "Sergii is here",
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
 * CAN-10561): the share icon, with the people here now as up to three
 * avatars and "+N" in the same button. Anywhere on it opens the Share
 * dialog. Host-neutral; the host decides when to show it.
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
  if (presence === null)
    return (
      <TitlebarIconButton
        icon={ShareIcon}
        aria-label="Share"
        data-testid="live-share-header-button"
        onClick={onClick}
      />
    );
  const shown = viewing.slice(0, MAX_AVATARS);
  const more = viewing.length - shown.length;
  return (
    // Names are personal: the tooltip stays out of session replay.
    <Tooltip
      label={
        // The presence list: who is here, each with their name, and an
        // outside person's email and External too.
        <span
          className="flex flex-col items-start gap-1.5"
          data-testid="live-share-presence-list"
        >
          <span>{presence}</span>
          {viewing.map((viewer) => (
            <span key={viewer.id} className="flex items-center gap-2">
              <DisplayAvatar
                name={viewer.identity.displayName}
                image={viewer.identity.image}
                size="xs"
              />
              <LiveSharePersonName identity={viewer.identity} />
            </span>
          ))}
        </span>
      }
      replayBlock
    >
      <Button
        variant="ghost"
        size="compact"
        className="electron-no-drag"
        data-testid="live-share-header-button"
        onClick={onClick}
      >
        {/* The name reads "Share, Sergii is here": the names stay inside
            the replay-blocked span, out of the button's own attributes. */}
        <span className="sr-only">Share, </span>
        <span
          // Side by side: overlapped initials ran together into one word.
          className={`flex gap-0.5 ${REPLAY_BLOCK_CLASS}`}
          data-testid="live-share-header-viewing"
          data-count={viewing.length}
        >
          <span className="sr-only">{presence}</span>
          {shown.map((viewer) => (
            <span
              key={viewer.id}
              data-testid="live-share-header-person"
              data-following={viewer.following === true ? 'true' : 'false'}
            >
              <DisplayAvatar
                name={viewer.identity.displayName}
                image={viewer.identity.image}
                size="sm"
              />
            </span>
          ))}
        </span>
        {more > 0 && (
          <span
            className="tabular-nums"
            aria-hidden="true"
            data-testid="live-share-header-viewing-more"
          >
            +{more}
          </span>
        )}
        <ShareIcon size="sm" aria-hidden="true" />
      </Button>
    </Tooltip>
  );
}
