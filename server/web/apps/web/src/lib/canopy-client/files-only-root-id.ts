import type { IpcCanopyClientPorts } from '@canopy/ipc-canopy-client';

const PREFIX = 'files-only:';

export function filesOnlyRootIds(
  deviceId: string,
): NonNullable<IpcCanopyClientPorts['filesOnlyRootIds']> {
  const prefixOf = (worktreeId: string): string =>
    `${PREFIX}${encodeURIComponent(deviceId)}:${encodeURIComponent(worktreeId)}:`;
  return {
    isPageRoot: isFilesOnlyRootId,
    toPage: (worktreeId, rootId) => `${prefixOf(worktreeId)}${rootId}`,
    toComputer: (worktreeId, pageRootId) => {
      const prefix = prefixOf(worktreeId);
      return pageRootId.startsWith(prefix) && pageRootId.length > prefix.length
        ? pageRootId.slice(prefix.length)
        : undefined;
    },
  };
}

export function isFilesOnlyRootId(rootId: string | undefined): boolean {
  return rootId?.startsWith(PREFIX) === true;
}
