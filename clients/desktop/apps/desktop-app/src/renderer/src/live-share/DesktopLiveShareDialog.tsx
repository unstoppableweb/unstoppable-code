import { type JSX, useCallback, useEffect } from 'react';
import { LiveShareDialog } from '@canopy/ui-app/sharing';
import type { LiveShareOwnerResult } from '@canopy/protocol/live-share';
import {
  closeLiveShareDialog,
  noteLiveSharePresenceChanged,
  useLiveShareDialogStore,
} from './live-share-dialog-store';
import { useLiveShareTitleSync } from './live-share-entry-titles';
import { showLiveSharePresenceNotice } from './live-share-presence-notices';
import { startOwnerLayoutPublisher } from './owner-layout-publisher';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';
import { useProjectsStore } from '@/stores/projectsStore';

/** Keeps shared entries' titles current; renders nothing (CAN-10561). */
function LiveShareTitleSync(): null {
  useLiveShareTitleSync();
  return null;
}

/**
 * Sends the shared entries' layouts while someone views them, so viewers
 * follow the owner (CAN-10565); renders nothing.
 */
function LiveShareLayoutPublisher(): null {
  const available = useLiveShareOwnerAvailable();
  useEffect(
    () => (available ? startOwnerLayoutPublisher() : undefined),
    [available],
  );
  return null;
}

/** The Share dialog on desktop, over main's owner service (CAN-10120). */
export function DesktopLiveShareDialog(): JSX.Element {
  const target = useLiveShareDialogStore((state) => state.target);
  const presenceRevision = useLiveShareDialogStore(
    (state) => state.presenceRevision,
  );
  // A Cowork entry's people see its whole project's files (CAN-10742).
  const coworkProjectName = useProjectsStore((state) =>
    target?.kind === 'coworkEntry'
      ? (state.projects.find((project) => project.id === target.projectId)
          ?.name ?? null)
      : undefined,
  );

  useEffect(
    () =>
      window.api.liveShare.onEvent((event) => {
        if (event.type === 'ownerPresenceChanged')
          noteLiveSharePresenceChanged();
        else if (event.type === 'ownerPresenceNotice')
          showLiveSharePresenceNotice(event);
      }),
    [],
  );

  const load = useCallback(
    (): Promise<LiveShareOwnerResult> =>
      target
        ? window.api.liveShare.owner({ type: 'state', entry: target })
        : Promise.resolve({ ok: false, reason: 'unavailable' }),
    [target],
  );
  const add = useCallback(
    (emails: readonly string[]): Promise<LiveShareOwnerResult> =>
      target
        ? window.api.liveShare.owner({
            type: 'add',
            entry: target,
            emails: [...emails],
          })
        : Promise.resolve({ ok: false, reason: 'unavailable' }),
    [target],
  );
  const remove = useCallback(
    (viewerId: string): Promise<LiveShareOwnerResult> =>
      target
        ? window.api.liveShare.owner({
            type: 'remove',
            entry: target,
            viewerId,
          })
        : Promise.resolve({ ok: false, reason: 'unavailable' }),
    [target],
  );

  return (
    <>
      <LiveShareTitleSync />
      <LiveShareLayoutPublisher />
      {target && (
        <LiveShareDialog
          key={`${target.projectId}/${target.entryId}`}
          entryTitle={target.title}
          sharedProjectName={coworkProjectName}
          load={load}
          add={add}
          remove={remove}
          presenceRevision={presenceRevision}
          onClose={closeLiveShareDialog}
        />
      )}
    </>
  );
}
