import { CanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CORE_CATALOG_INVOCABLE_INVENTORY_GRANT,
  type CanopyCallerDescriptor,
  type CatalogInvocableInventoryChatListParams,
  type CatalogInvocableInventoryChatListResult,
  type CatalogInvocableInventoryChatResolveParams,
  type CatalogInvocableInventoryChatResolveResult,
  type CatalogInvocableInventoryLoadParams,
  type CatalogInvocableInventoryLoadResult,
  type CatalogInvocableInventoryRefreshParams,
  type CatalogInvocableInventoryRefreshResult,
  type CatalogInvocableInventoryResolveParams,
  type CatalogInvocableInventoryResolveResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import type { ElectronDaemonClient } from '../canopy-runtime/electron-daemon-host';
import {
  daemonNotOfferedError,
  daemonUnavailableError,
  selectDaemonMcpCurated,
} from './daemon-mcp-curated-route';
import { logMainProcessWarn } from './main-process-logging';
import { registerDaemonCatalogOwnerHandler } from './daemon-catalog-selection-route';
import { ensureDaemonPipelineOwnerSettlement } from '../pipelines/daemon-pipeline-owner';
import { getDataDir, isSameDataRoot } from './paths';

export const DAEMON_INVOCABLE_INVENTORY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

export function selectDaemonInvocableInventory(): boolean {
  return selectDaemonMcpCurated(DAEMON_INVOCABLE_INVENTORY_PLATFORMS);
}

type InvocableInventoryFallbackCode =
  | 'data_root_mismatch'
  | 'daemon_unreachable';

function noteFallback(
  operation: string,
  code: InvocableInventoryFallbackCode,
  reason: string,
): void {
  logMainProcessWarn('Invocable inventory operation unavailable', {
    operation,
    code,
    reason,
  });
}

const owner = new AbortController();

const OP_LOAD = 'core.catalog.invocableInventory.load' as const;
const OP_REFRESH = 'core.catalog.invocableInventory.refresh' as const;
const OP_RESOLVE = 'core.catalog.invocableInventory.resolve' as const;
const OP_CHAT_LIST = 'core.catalog.invocableInventory.chatList' as const;
const OP_CHAT_RESOLVE = 'core.catalog.invocableInventory.chatResolve' as const;

async function acquireSession(
  operation: string,
): Promise<ElectronDaemonClient> {
  getElectronDaemonHealth().setConsumerEnabled(
    'catalog_invocable_inventory',
    true,
  );
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (operation === OP_CHAT_LIST || operation === OP_CHAT_RESOLVE)
    await answerCatalogOwner();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    noteFallback(operation, 'data_root_mismatch', 'another data root spelling');
    throw daemonUnavailableError('same_request');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:invocable-inventory',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_CATALOG_INVOCABLE_INVENTORY_GRANT],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) {
    throw daemonNotOfferedError();
  }
  return session;
}

async function runOnDaemon<T>(
  operation: string,
  call: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T> {
  if (!selectDaemonInvocableInventory()) {
    throw daemonUnavailableError('same_request');
  }
  let session: ElectronDaemonClient;
  try {
    session = await acquireSession(operation);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback(
        'catalog_invocable_inventory',
        reason,
      );
      noteFallback(operation, 'daemon_unreachable', reason);
      throw daemonUnavailableError('same_request');
    }
    throw error;
  }
  try {
    return await call(session);
  } catch (error) {
    const wrapped =
      session.signal.aborted && !owner.signal.aborted
        ? markUnreachable(error, 'connection_lost')
        : error;
    const reason = daemonUnreachableReason(wrapped);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback(
        'catalog_invocable_inventory',
        reason,
      );
      noteFallback(operation, 'daemon_unreachable', reason);
      throw daemonUnavailableError('same_request');
    }
    if (
      wrapped instanceof CanopyClientError ||
      wrapped instanceof CanopyOperationError
    ) {
      if (
        wrapped.payload.kind === 'not_found' &&
        !wrapped.payload.code?.startsWith('core.catalog.invocableInventory.')
      ) {
        getElectronDaemonHealth().noteFallback(
          'catalog_invocable_inventory',
          'connection_lost',
        );
        noteFallback(operation, 'daemon_unreachable', 'lease_lapsed');
        throw daemonUnavailableError('same_request');
      }
      throw new CanopyOperationError(wrapped.payload);
    }
    throw wrapped;
  }
}

export function loadInvocableInventoryInDaemon(
  params: CatalogInvocableInventoryLoadParams,
): Promise<CatalogInvocableInventoryLoadResult> {
  return runOnDaemon(OP_LOAD, (session) => session.query(OP_LOAD, params));
}

export function refreshInvocableInventoryInDaemon(
  params: CatalogInvocableInventoryRefreshParams = {},
): Promise<CatalogInvocableInventoryRefreshResult> {
  return runOnDaemon(OP_REFRESH, (session) =>
    session.instruction(OP_REFRESH, params),
  );
}

export function resolveInvocableSelectionInDaemon(
  params: CatalogInvocableInventoryResolveParams,
): Promise<CatalogInvocableInventoryResolveResult> {
  return runOnDaemon(OP_RESOLVE, (session) =>
    session.query(OP_RESOLVE, params),
  );
}

export function listChatInvocablesInDaemon(
  params: CatalogInvocableInventoryChatListParams,
): Promise<CatalogInvocableInventoryChatListResult> {
  return runOnDaemon(OP_CHAT_LIST, (session) =>
    session.query(OP_CHAT_LIST, params),
  );
}

async function answerCatalogOwner(): Promise<void> {
  registerDaemonCatalogOwnerHandler();
  try {
    await ensureDaemonPipelineOwnerSettlement();
  } catch {
    throw daemonUnavailableError('same_request');
  }
}

export function resolveChatInvocableInDaemon(
  params: CatalogInvocableInventoryChatResolveParams,
): Promise<CatalogInvocableInventoryChatResolveResult> {
  return runOnDaemon(OP_CHAT_RESOLVE, (session) =>
    session.query(OP_CHAT_RESOLVE, params),
  );
}
