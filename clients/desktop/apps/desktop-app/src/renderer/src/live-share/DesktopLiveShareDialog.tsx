import { type JSX, useCallback, useEffect } from 'react';
import { LiveShareDialog, type ShareAccessPorts } from '@canopy/ui-app/sharing';
import type { LiveShareAudienceInput } from '@canopy/protocol/canopy-core';
import type { LiveShareOwnerResult } from '@canopy/protocol/live-share';
import { useSidebarScopingContext } from '@/components/sidebar/useSidebarScopingContext';
import {
  listDesktopShareOrganizations,
  listDesktopShareTeams,
  loadDesktopShareAccount,
  subscribeDesktopAccountChanged,
} from '@/components/shared/share/DesktopShareResourceDialog';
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

function LiveShareTitleSync(): null {
  useLiveShareTitleSync();
  return null;
}

function LiveShareLayoutPublisher(): null {
  const available = useLiveShareOwnerAvailable();
  useEffect(
    () => (available ? startOwnerLayoutPublisher() : undefined),
    [available],
  );
  return null;
}

const ACCESS_PORTS: ShareAccessPorts = {
  loadAccount: loadDesktopShareAccount,
  subscribeAccountChanged: subscribeDesktopAccountChanged,
  listTeams: listDesktopShareTeams,
  listOrganizations: listDesktopShareOrganizations,
};

export function DesktopLiveShareDialog(): JSX.Element {
  const target = useLiveShareDialogStore((state) => state.target);
  const presenceRevision = useLiveShareDialogStore(
    (state) => state.presenceRevision,
  );
  const context = useSidebarScopingContext();
  const workOrganizationId =
    context === undefined
      ? undefined
      : context.kind === 'organization'
        ? context.organizationId
        : null;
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

  const setAudience = useCallback(
    (
      audience: LiveShareAudienceInput,
      organizationId: string | undefined,
    ): Promise<LiveShareOwnerResult> =>
      target
        ? window.api.liveShare.owner({
            type: 'audience',
            entry: target,
            audience,
            ...(organizationId === undefined ? {} : { organizationId }),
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
          setAudience={setAudience}
          accessPorts={ACCESS_PORTS}
          {...(workOrganizationId === undefined ? {} : { workOrganizationId })}
          presenceRevision={presenceRevision}
          onClose={closeLiveShareDialog}
        />
      )}
    </>
  );
}
