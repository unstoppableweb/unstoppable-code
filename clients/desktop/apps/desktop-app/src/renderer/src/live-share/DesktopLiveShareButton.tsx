import { type JSX, useMemo } from 'react';
import { useShallow } from 'zustand/shallow';
import {
  LiveShareButton,
  type LiveShareButtonViewer,
  liveSharePersonIdentity,
} from '@canopy/ui-app/sharing';
import { useChatStore } from '@/stores/chatStore';
import { openLiveShareDialog } from './live-share-dialog-store';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';
import { useOwnerLiveSharePeople } from './useOwnerLiveSharePeople';

/**
 * The worktree header's Collaborate live button and who is here now
 * (CAN-10120, CAN-10741), by their registered names and avatars (CAN-10562),
 * who follows the owner's view (CAN-10565), and the chat each has open
 * (CAN-10560).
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
  const here = useMemo(
    () => people.filter((person) => person.viewing),
    [people],
  );
  // The chat each person has open (the first, when several), for the
  // control's card. Only the titles are selected, compared shallowly, so a
  // streaming turn in the worktree doesn't re-render the top bar.
  const titles = useChatStore(
    useShallow((state): readonly (string | null)[] => {
      const tabs = state.worktreeChats[`${projectId}/${worktreeId}`]?.tabs;
      return here.map((person) => {
        const chatId = person.chatIds?.[0];
        if (chatId === undefined) return null;
        return tabs?.find((tab) => tab.id === chatId)?.title?.trim() || null;
      });
    }),
  );
  const viewing = useMemo(
    (): readonly LiveShareButtonViewer[] =>
      here.map((person, index) => ({
        id: person.viewerId,
        identity: liveSharePersonIdentity(person),
        following: person.following,
        chatTitle: titles[index] ?? null,
      })),
    [here, titles],
  );

  if (!available) return null;
  return (
    <LiveShareButton
      viewing={viewing}
      onClick={(): void => openLiveShareDialog(projectId, worktreeId)}
    />
  );
}
