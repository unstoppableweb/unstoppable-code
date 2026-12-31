import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  evaluateStorageWrite,
  STORAGE_OWNERSHIP,
  type StorageOwnershipRow,
} from '@canopy/core-runtime/storage';
import {
  CORE_SEARCH_GRANTS,
  type CanopyCallerDescriptor,
  type CoreSearchIndexDeleteParams,
  type CoreSearchIndexRefreshParams,
} from '@canopy/protocol/canopy-core';

/*
 * CAN-9199 B1 (Rulings 13:52 Q1 = B, 14:30): once the rows make core-daemon
 * the chat search index's writer, main sends the index changes no daemon
 * chat commit shows (plans writes, deletions) and never writes its own index
 * or retries; the daemon's next sync reconciles from disk.
 */

/** Platforms where the daemon writes the chat search index once the rows say so. */
export const DAEMON_SEARCH_INDEX_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

/** Whether core-daemon, not Electron main, writes the chat search index. */
export function daemonWritesChatSearchIndex(
  rows: readonly StorageOwnershipRow[] = STORAGE_OWNERSHIP,
  platform?: PlatformOperatingSystem | null,
): boolean {
  let os = platform;
  if (os === undefined) {
    try {
      os = hostPlatformOperatingSystem();
    } catch {
      return false;
    }
  }
  return (
    os !== null &&
    DAEMON_SEARCH_INDEX_PLATFORMS[os] &&
    evaluateStorageWrite('chat_search_index', 'daemon', rows).allowed
  );
}

type IndexParams = {
  'core.search.index.refresh': CoreSearchIndexRefreshParams;
  'core.search.index.delete': CoreSearchIndexDeleteParams;
};

/** Sends one index write; tests inject one. */
export type DaemonSearchIndexSend = <Name extends keyof IndexParams>(
  operation: Name,
  params: IndexParams[Name],
) => Promise<unknown>;

const owner = new AbortController();

export const electronDaemonSearchIndexSend: DaemonSearchIndexSend = async (
  operation,
  params,
) => {
  // Loaded on first use: main never opens this session under in-process rows.
  const { getElectronDaemonConnections, getElectronDaemonFilesContext } =
    await import('./electron-daemon-access');
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:search-index',
    authorityId: (await getElectronDaemonFilesContext()).authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_SEARCH_GRANTS.index],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  return operation === 'core.search.index.refresh'
    ? client.instruction(
        'core.search.index.refresh',
        params as CoreSearchIndexRefreshParams,
      )
    : client.instruction('core.search.index.delete', params);
};

/**
 * main's forward: false while main writes its own index, else a
 * fire-and-forget send that logs one line on failure.
 */
export function daemonSearchIndexForwarder(
  send: DaemonSearchIndexSend = electronDaemonSearchIndexSend,
  selected: () => boolean = daemonWritesChatSearchIndex,
): <Name extends keyof IndexParams>(
  operation: Name,
  params: IndexParams[Name],
) => boolean {
  return (operation, params) => {
    if (!selected()) return false;
    void send(operation, params).catch((error: unknown) => {
      // eslint-disable-next-line no-console
      console.warn('Chat search index write was not delivered.', {
        operation,
        error: error instanceof Error ? error.message : String(error),
      });
    });
    return true;
  };
}
