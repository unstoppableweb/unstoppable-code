import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { LiveShareOwnerPerson } from '@canopy/protocol/live-share';
import { useEffect, useState } from 'react';
import {
  liveShareEntryFor,
  useLiveShareDialogStore,
} from './live-share-dialog-store';
import { useLiveShareOwnerAvailable } from './useLiveShareOwnerAvailable';

const NONE: readonly LiveShareOwnerPerson[] = [];

/**
 * The people on one of the owner's shared entries (CAN-10120, CAN-10562):
 * who is here now, and each person's registered name and avatar once they
 * opened the share. Read again whenever who is here changes; main answers
 * from its last read of the web, and asks the web again only when someone
 * who just joined has no name yet. Nothing while `enabled` is false or this
 * window may not share.
 */
export function useOwnerLiveSharePeople(
  projectId: string | undefined,
  worktreeId: string | undefined,
  enabled = true,
): readonly LiveShareOwnerPerson[] {
  const available = useLiveShareOwnerAvailable();
  const presenceRevision = useLiveShareDialogStore(
    (state) => state.presenceRevision,
  );
  const [people, setPeople] = useState<readonly LiveShareOwnerPerson[]>(NONE);
  const active =
    available && enabled && projectId !== undefined && worktreeId !== undefined;

  useEffect(() => {
    if (!active) {
      setPeople(NONE);
      return undefined;
    }
    let cancelled = false;
    const entry = liveShareEntryFor(projectId, worktreeId);
    if (!entry) {
      setPeople(NONE);
      return undefined;
    }
    void window.api.liveShare
      .owner({ type: 'viewing', entry })
      .then((result) => {
        if (cancelled || !result.ok) return;
        setPeople(result.state.people.length > 0 ? result.state.people : NONE);
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: 'live-share-owner' });
      });
    return (): void => {
      cancelled = true;
    };
  }, [active, presenceRevision, projectId, worktreeId]);

  return active ? people : NONE;
}
