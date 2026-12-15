import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { type JSX, useEffect, useState } from 'react';
import {
  LiveShareButton,
  type LiveShareButtonViewer,
} from '@canopy/ui-app/sharing';
import {
  liveShareEntryFor,
  openLiveShareDialog,
  useLiveShareDialogStore,
} from './live-share-dialog-store';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';

/** The worktree header's Share button and who is watching now (CAN-10120). */
export function DesktopLiveShareButton({
  projectId,
  worktreeId,
}: {
  readonly projectId: string;
  readonly worktreeId: string;
}): JSX.Element | null {
  const available = useLiveShareOwnerAvailable();
  const presenceRevision = useLiveShareDialogStore(
    (state) => state.presenceRevision,
  );
  const [viewing, setViewing] = useState<readonly LiveShareButtonViewer[]>([]);

  useEffect(() => {
    if (!available) return undefined;
    let cancelled = false;
    const entry = liveShareEntryFor(projectId, worktreeId);
    if (!entry) return undefined;
    void window.api.liveShare
      .owner({ type: 'viewing', entry })
      .then((result) => {
        if (cancelled || !result.ok) return;
        setViewing(
          result.state.people
            .filter((person) => person.viewing)
            .map((person) => ({ id: person.viewerId, label: person.email })),
        );
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-owner' });
      });
    return (): void => {
      cancelled = true;
    };
  }, [available, presenceRevision, projectId, worktreeId]);

  if (!available) return null;
  return (
    <LiveShareButton
      viewing={viewing}
      onClick={(): void => openLiveShareDialog(projectId, worktreeId)}
    />
  );
}
