import type {
  LiveSharePresenceNoticePerson,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';
import { liveSharePresenceLine } from '@canopy/ui-app/sharing';
import { navigateToToastWorktree } from '@/lib/toastWorktreeNavigation';
import { addToast } from '@/stores/toastStore';

/*
 * The owner hears who joins and leaves their shared entries (CAN-10740):
 * "Sergii joined", "Sergii left", or "Dana joined · Sergii left", in the
 * same words as the chat's own presence line, under the entry's name.
 * Clicking it opens the entry. Copy talks about presence, never watching.
 */

function displayName(person: LiveSharePresenceNoticePerson): string {
  return person.name ?? person.email;
}

/** Raises the owner's toast for one presence notice from main. */
export function showLiveSharePresenceNotice(
  notice: Extract<LiveShareViewerEvent, { type: 'ownerPresenceNotice' }>,
): void {
  const line = liveSharePresenceLine(
    notice.joined.map(displayName),
    notice.left.map(displayName),
  );
  if (line === null) return;
  addToast(
    line,
    'info',
    (): void => {
      navigateToToastWorktree(notice.projectId, notice.entryId);
    },
    {
      category: 'Worktree',
      projectId: notice.projectId,
      worktreeId: notice.entryId,
      // The line names people.
      blockMessageFromReplay: true,
      // The app is where the owner hears it; a banner would be noise.
      suppressOsNotification: true,
    },
  );
}
