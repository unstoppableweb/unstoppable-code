import { type JSX, useCallback, useEffect } from 'react';
import { LiveShareDialog } from '@canopy/ui-app/sharing';
import type { LiveShareOwnerResult } from '@canopy/protocol/live-share';
import {
  closeLiveShareDialog,
  noteLiveSharePresenceChanged,
  useLiveShareDialogStore,
} from './live-share-dialog-store';

/** The Share dialog on desktop, over main's owner service (CAN-10120). */
export function DesktopLiveShareDialog(): JSX.Element | null {
  const target = useLiveShareDialogStore((state) => state.target);
  const presenceRevision = useLiveShareDialogStore(
    (state) => state.presenceRevision,
  );

  useEffect(
    () =>
      window.api.liveShare.onEvent((event) => {
        if (event.type === 'ownerPresenceChanged')
          noteLiveSharePresenceChanged();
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

  if (!target) return null;
  return (
    <LiveShareDialog
      key={`${target.projectId}/${target.entryId}`}
      entryTitle={target.title}
      load={load}
      add={add}
      remove={remove}
      presenceRevision={presenceRevision}
      onClose={closeLiveShareDialog}
    />
  );
}
