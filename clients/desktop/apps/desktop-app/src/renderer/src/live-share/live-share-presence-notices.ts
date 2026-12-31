import type {
  LiveSharePresenceNoticePerson,
  LiveShareViewerEvent,
} from '@canopy/protocol/live-share';
import { liveSharePresenceLine } from '@canopy/ui-app/sharing';
import { openToastWorktreeInContext } from '@/lib/toastWorktreeNavigation';
import { addToast } from '@/stores/toastStore';

function displayName(person: LiveSharePresenceNoticePerson): string {
  return person.name ?? person.email;
}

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
      openToastWorktreeInContext(notice.projectId, notice.entryId);
    },
    {
      category: 'Worktree',
      projectId: notice.projectId,
      worktreeId: notice.entryId,
      blockMessageFromReplay: true,
      suppressOsNotification: true,
    },
  );
}
