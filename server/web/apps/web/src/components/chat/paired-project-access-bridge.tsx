import { useEffect, useRef, type JSX } from 'react';
import { FILE_COMPUTER_NOT_CONNECTED } from '@canopy/app-core/client';
import { useFileViewerStore, useFileViewerStoreApi } from '@canopy/app-state';
import type { RemoteControlFileReadPayload } from '@canopy/protocol/remote-control/shell';
import { isFilesOnlyRootId } from '@/lib/canopy-client/files-only-root-id';
import type { DirectState } from '@/lib/remote-control-direct/protocol';
import { accessEndedReason, NOT_SELECTED } from './files-only-access-bridge';

function isFilesOnly(file: RemoteControlFileReadPayload): boolean {
  return isFilesOnlyRootId(file.fileRootLocalId ?? file.repoId);
}

export function PairedProjectAccessBridge({
  state,
  deviceId,
  projects,
}: {
  readonly state: DirectState | null;
  readonly deviceId: string | undefined;
  readonly projects: readonly { readonly localId: string }[] | undefined;
}): JSX.Element {
  const files = useFileViewerStoreApi();
  const shownAsEnded = useFileViewerStore((store) => store.endedProjects);
  const ended = accessEndedReason(state, deviceId);
  const listed = ended === null ? projects : undefined;
  const projectsOf = useRef(new Map<string | undefined, Set<string>>());

  useEffect(() => {
    const selected = projectsOf.current.get(deviceId);
    const reasons = new Map(
      [...projectsOf.current.values()]
        .flatMap((projectIds) => [...projectIds])
        .map((projectId) => [
          projectId,
          selected?.has(projectId)
            ? (ended ?? FILE_COMPUTER_NOT_CONNECTED)
            : NOT_SELECTED,
        ]),
    );
    const store = files.getState();
    store.setEndedProjects(Object.fromEntries(reasons));
    for (const { key, request, dirty } of Object.values(store.files))
      if (reasons.has(request.projectId) && !dirty && !isFilesOnly(request))
        store.closeFile(key);
    for (const { key, request } of Object.values(store.diffs))
      if (reasons.has(request.workspaceId)) store.closeDiff(key);
  }, [files, deviceId, ended]);

  useEffect(() => {
    if (listed === undefined) return;
    const projectIds = new Set(listed.map(({ localId }) => localId));
    const known = projectsOf.current.get(deviceId) ?? [];
    projectsOf.current.set(deviceId, new Set([...known, ...projectIds]));
    const still = Object.entries(shownAsEnded).filter(
      ([projectId]) => !projectIds.has(projectId),
    );
    if (still.length < Object.keys(shownAsEnded).length)
      files.getState().setEndedProjects(Object.fromEntries(still));
  }, [files, shownAsEnded, deviceId, listed]);

  return <></>;
}
