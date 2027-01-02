import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  LIVE_SHARE_COMMENT_GRANTS,
  LIVE_SHARE_HOST_GRANTS,
  type CanopyCallerDescriptor,
  type LiveShareHostEndedShare,
  type LiveShareHostFileWatchItem,
  type LiveShareHostScope,
  type LiveShareHostShare,
  type LiveShareHostShareEndParams,
  type LiveShareHostSharePutParams,
  type LiveShareLayoutWatchItem,
  type LiveShareOwnerLayout,
  type LiveShareRangeReadParams,
  type LiveShareRangeReadResult,
  type LiveShareViewerIdentity,
} from '@canopy/protocol/canopy-core';
import { markUnreachable } from './electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import type { ElectronDaemonSession } from './electron-daemon-connection';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_LIVE_SHARE_HOST_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function selectDaemonLiveShareHost(): boolean {
  let platform: PlatformOperatingSystem;
  try {
    platform = hostPlatformOperatingSystem();
  } catch {
    return false;
  }
  return DAEMON_LIVE_SHARE_HOST_PLATFORMS[platform];
}

export class LiveShareHostUnavailableError extends Error {
  constructor() {
    super('Live share is not available on this computer.');
    this.name = 'LiveShareHostUnavailableError';
  }
}

const owner = new AbortController();

async function liveShareSession(
  clientInstanceId = 'electron-main:live-share-host',
): Promise<ElectronDaemonSession<ElectronDaemonClient>> {
  if (!selectDaemonLiveShareHost()) throw new LiveShareHostUnavailableError();
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId,
    interfaceKind: 'desktop',
    grants: [
      LIVE_SHARE_HOST_GRANTS.owner,
      LIVE_SHARE_HOST_GRANTS.transport,
      LIVE_SHARE_COMMENT_GRANTS.owner,
      LIVE_SHARE_COMMENT_GRANTS.transport,
    ],
  };
  return getElectronDaemonConnections().get(caller, owner.signal);
}

export async function onLiveShareSession<T>(
  fn: (session: ElectronDaemonClient) => Promise<T>,
  clientInstanceId?: string,
): Promise<T> {
  const session = (await liveShareSession(clientInstanceId)).client;
  try {
    return await fn(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

export function getLiveShareHostShareInDaemon(
  projectId: string,
  entryId: string,
): Promise<{
  share: LiveShareHostShare | null;
  admittedViewerIds: string[];
}> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareHost.share.get', { projectId, entryId }),
  );
}

export function listLiveShareHostSharesInDaemon(): Promise<
  LiveShareHostShare[]
> {
  return onLiveShareSession(
    async (s) => (await s.query('core.liveShareHost.shares.list', {})).shares,
  );
}

export function putLiveShareHostShareInDaemon(
  params: LiveShareHostSharePutParams,
): Promise<LiveShareHostShare> {
  return onLiveShareSession((s) =>
    s.instruction('core.liveShareHost.share.put', params),
  );
}

export function removeLiveShareHostShareInDaemon(
  shareId: string,
): Promise<boolean> {
  return onLiveShareSession(
    async (s) =>
      (await s.instruction('core.liveShareHost.share.remove', { shareId }))
        .removed,
  );
}

export function endLiveShareHostSharesInDaemon(
  params: LiveShareHostShareEndParams,
): Promise<LiveShareHostShare[]> {
  return onLiveShareSession(
    async (s) =>
      (await s.instruction('core.liveShareHost.share.end', params)).ended,
  );
}

export function endMissingLiveShareHostSharesInDaemon(): Promise<{
  ended: LiveShareHostShare[];
  recheckAfterMs?: number;
}> {
  return onLiveShareSession((s) =>
    s.instruction('core.liveShareHost.shares.endMissing', {}),
  );
}

export function listLiveShareHostEndedSharesInDaemon(): Promise<
  LiveShareHostEndedShare[]
> {
  return onLiveShareSession(
    async (s) =>
      (await s.query('core.liveShareHost.endedShares.list', {})).endedShares,
  );
}

export function settleLiveShareHostEndedShareInDaemon(
  shareId: string,
): Promise<boolean> {
  return onLiveShareSession(
    async (s) =>
      (
        await s.instruction('core.liveShareHost.endedShares.settle', {
          shareId,
        })
      ).settled,
  );
}

export function putLiveShareHostViewerInDaemon(
  shareId: string,
  viewerId: string,
  label?: string,
): Promise<LiveShareHostShare> {
  return onLiveShareSession((s) =>
    s.instruction('core.liveShareHost.viewer.put', {
      shareId,
      viewerId,
      ...(label !== undefined && { label }),
    }),
  );
}

export function removeLiveShareHostViewerInDaemon(
  shareId: string,
  viewerId: string,
): Promise<boolean> {
  return onLiveShareSession(
    async (s) =>
      (
        await s.instruction('core.liveShareHost.viewer.remove', {
          shareId,
          viewerId,
        })
      ).removed,
  );
}

export function publishLiveShareLayoutInDaemon(params: {
  projectId: string;
  entryId: string;
  layout: LiveShareOwnerLayout;
}): Promise<boolean> {
  return onLiveShareSession(
    async (s) =>
      (await s.instruction('core.liveShareHost.layout.publish', params))
        .published,
  );
}

export function admitLiveShareViewerInDaemon(
  viewer: LiveShareViewerIdentity,
): Promise<LiveShareHostScope> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareHost.viewer.admit', { viewer }),
  );
}

export type LiveShareViewerFileQuery =
  | { operation: 'core.liveShareHost.files.roots' }
  | {
      operation: 'core.liveShareHost.files.directory';
      fileRootId: string;
      relativePath: string;
    };

export function readUnredactedLiveShareFileInDaemon(
  viewer: LiveShareViewerIdentity,
  request: { readonly fileRootId: string; readonly relativePath: string },
): Promise<unknown> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareHost.files.read', {
      viewer,
      ...request,
      unredacted: true,
    }),
  );
}

export function readLiveShareViewerRangeInDaemon(
  viewer: LiveShareViewerIdentity,
  request: Omit<LiveShareRangeReadParams, 'viewer'>,
): Promise<LiveShareRangeReadResult> {
  return onLiveShareSession((s) =>
    s.query('core.liveShareHost.files.readRange', { viewer, ...request }),
  );
}

export function queryLiveShareViewerFilesInDaemon(
  viewer: LiveShareViewerIdentity,
  query: LiveShareViewerFileQuery,
): Promise<unknown> {
  return onLiveShareSession((s): Promise<unknown> => {
    switch (query.operation) {
      case 'core.liveShareHost.files.roots':
        return s.query('core.liveShareHost.files.roots', { viewer });
      case 'core.liveShareHost.files.directory':
        return s.query('core.liveShareHost.files.directory', {
          viewer,
          fileRootId: query.fileRootId,
          relativePath: query.relativePath,
        });
    }
  });
}

export type ViewerStreamHandle<Item> = {
  onFrame(
    listener: (
      frame:
        | { kind: 'item'; item: Item }
        | { kind: 'end'; error?: { code?: string } | null },
    ) => void,
  ): () => void;
  close(): void;
};

export function openLiveShareViewerFileWatchInDaemon(params: {
  viewer: LiveShareViewerIdentity;
  fileRootId: string;
  onItem: (item: LiveShareHostFileWatchItem) => void;
  onEnd: (failure: { code?: string } | null) => void;
}): Promise<() => void> {
  return onLiveShareSession(async (s) => {
    const handle = await s.openStream('core.liveShareHost.files.watch', {
      viewer: params.viewer,
      fileRootId: params.fileRootId,
      cursor: null,
    });
    return relayViewerStream(s, handle, params);
  }, 'electron-main:live-share-watch');
}

export function openLiveShareViewerLayoutWatchInDaemon(params: {
  viewer: LiveShareViewerIdentity;
  onItem: (item: LiveShareLayoutWatchItem) => void;
  onEnd: (failure: { code?: string } | null) => void;
}): Promise<() => void> {
  return onLiveShareSession(async (s) => {
    const handle = await s.openStream('core.liveShareHost.layout.watch', {
      viewer: params.viewer,
      cursor: null,
    });
    return relayViewerStream(s, handle, params);
  }, 'electron-main:live-share-watch');
}

export function relayViewerStream<Item>(
  s: ElectronDaemonClient,
  handle: ViewerStreamHandle<Item>,
  params: {
    onItem: (item: Item) => void;
    onEnd: (failure: { code?: string } | null) => void;
  },
): () => void {
  let closed = false;
  const ended = (failure: { code?: string } | null): void => {
    if (closed) return;
    closed = true;
    params.onEnd(failure);
  };
  const unsubscribe = handle.onFrame((frame) => {
    if (frame.kind === 'item') params.onItem(frame.item);
    else
      ended(
        frame.error
          ? {
              ...(frame.error.code !== undefined && {
                code: frame.error.code,
              }),
            }
          : null,
      );
  });
  const aborted = (): void => ended({});
  s.signal.addEventListener('abort', aborted, { once: true });
  return (): void => {
    closed = true;
    s.signal.removeEventListener('abort', aborted);
    unsubscribe();
    handle.close();
  };
}
