import { type JSX, useMemo } from 'react';
import {
  LiveShareButton,
  type LiveShareButtonViewer,
  liveSharePersonIdentity,
} from '@canopy/ui-app/sharing';
import { openLiveShareDialog } from './live-share-dialog-store';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';
import { useOwnerLiveSharePeople } from './useOwnerLiveSharePeople';

/**
 * The worktree header's Share button and who is here now (CAN-10120), by
 * their registered names and avatars (CAN-10562), and who follows the
 * owner's view (CAN-10565).
 */
export function DesktopLiveShareButton({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const available = useLiveShareOwnerAvailable();
  const people = useOwnerLiveSharePeople(projectId, worktreeId);
  const viewing = useMemo(
    (): readonly LiveShareButtonViewer[] =>
      people
        .filter((person) => person.viewing)
        .map((person) => ({
          id: person.viewerId,
          identity: liveSharePersonIdentity(person),
          following: person.following,
        })),
    [people],
  );

  if (!available) return null;
  return (
    <LiveShareButton
      viewing={viewing}
      onClick={(): void => openLiveShareDialog(projectId, worktreeId)}
    />
  );
}
