import {
  PLAN_GRANTS,
  type CanopyCallerDescriptor,
  type CanopyStreamCursor,
  type CorePlanFileForgetParams,
  type CorePlanFileForgetResult,
  type CorePlanFileMaterializeParams,
  type CorePlanFileMaterializeResult,
  type CorePlanFilePrepareSystemInstructionParams,
  type CorePlanFilePrepareSystemInstructionResult,
  type CorePlanFileTurnLeaseBeginParams,
  type CorePlanFileTurnLeaseBeginResult,
  type CorePlanFileTurnLeaseEndParams,
  type CorePlanFileTurnLeaseEndResult,
  type CorePlanFileEvent,
  type CorePlanFileVisibilitySetParams,
  type CorePlanFileVisibilitySetResult,
} from '@canopy/protocol/canopy-core';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import type { ElectronDaemonClient } from './electron-daemon-host';
import { getDataDir, isSameDataRoot } from '../lib/paths';

const owner = new AbortController();

export const ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID =
  'electron-main:plan-file-sync';
export const ELECTRON_DAEMON_PLAN_FILE_SYNC_EVENTS_CLIENT_ID =
  'electron-main:plan-file-sync-events';

async function getPlanFileSyncClient(
  clientInstanceId: string,
  operation: string,
  kind: 'operations' | 'streams' = 'operations',
): Promise<ElectronDaemonClient> {
  const context = await getElectronDaemonFilesContext();
  if (!(await isSameDataRoot(context.canonicalDataRoot, getDataDir()))) {
    throw new Error('core-daemon serves another data root.');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId,
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [PLAN_GRANTS.write],
  };
  const { client } = await getElectronDaemonConnections().get(
    caller,
    owner.signal,
  );
  if (!client.manifest.has(kind, operation)) {
    throw new Error(`core-daemon does not advertise ${operation}.`);
  }
  return client;
}

export async function preparePlanFileSystemInstructionInDaemon(
  params: CorePlanFilePrepareSystemInstructionParams,
  signal?: AbortSignal,
): Promise<CorePlanFilePrepareSystemInstructionResult> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID,
    'core.plan.fileSystemInstruction.prepare',
  );
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction('core.plan.fileSystemInstruction.prepare', params, {
    signal: callSignal,
  });
}

export async function materializePlanFileInDaemon(
  params: CorePlanFileMaterializeParams,
  signal?: AbortSignal,
): Promise<CorePlanFileMaterializeResult> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID,
    'core.plan.file.materialize',
  );
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction('core.plan.file.materialize', params, {
    signal: callSignal,
  });
}

const observedConnections = new WeakSet<AbortSignal>();
function observeConnection(
  client: ElectronDaemonClient,
  onLoss?: () => void,
): void {
  if (!onLoss || observedConnections.has(client.signal)) return;
  client.signal.throwIfAborted();
  observedConnections.add(client.signal);
  client.signal.addEventListener('abort', onLoss, { once: true });
}

export async function beginPlanFileTurnLeaseInDaemon(
  params: CorePlanFileTurnLeaseBeginParams,
  signal?: AbortSignal,
  onLoss?: () => void,
): Promise<CorePlanFileTurnLeaseBeginResult> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID,
    'core.plan.file.turnLease.begin',
  );
  observeConnection(client, onLoss);
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction('core.plan.file.turnLease.begin', params, {
    signal: callSignal,
  });
}

export async function endPlanFileTurnLeaseInDaemon(
  params: CorePlanFileTurnLeaseEndParams,
): Promise<CorePlanFileTurnLeaseEndResult> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID,
    'core.plan.file.turnLease.end',
  );
  return client.instruction('core.plan.file.turnLease.end', params, {
    signal: owner.signal,
  });
}

export async function setPlanFileVisibilityInDaemon(
  params: CorePlanFileVisibilitySetParams,
  signal?: AbortSignal,
  onLoss?: () => void,
): Promise<CorePlanFileVisibilitySetResult> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID,
    'core.plan.file.visibility.set',
  );
  observeConnection(client, onLoss);
  const callSignal = signal
    ? AbortSignal.any([owner.signal, signal])
    : owner.signal;
  return client.instruction('core.plan.file.visibility.set', params, {
    signal: callSignal,
  });
}

export async function forgetPlanFileInDaemon(
  params: CorePlanFileForgetParams,
): Promise<CorePlanFileForgetResult> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_CLIENT_ID,
    'core.plan.file.forget',
  );
  return client.instruction('core.plan.file.forget', params, {
    signal: owner.signal,
  });
}

let cursor: CanopyStreamCursor | undefined;
export async function subscribePlanFileEventsInDaemon(
  onEvent: (event: CorePlanFileEvent) => void,
  signal: AbortSignal,
  onEnd: () => void,
): Promise<() => void> {
  const client = await getPlanFileSyncClient(
    ELECTRON_DAEMON_PLAN_FILE_SYNC_EVENTS_CLIENT_ID,
    'core.plan.file.events',
    'streams',
  );
  const stream = await client.openStream(
    'core.plan.file.events',
    { cursor },
    {
      signal,
      onFrame: (frame) => {
        if (!signal.aborted && frame.kind === 'item') {
          cursor = frame.cursor;
          onEvent(frame.item);
        } else if (!signal.aborted && frame.kind === 'end') {
          onEnd();
        }
      },
    },
  );
  if (signal.aborted || client.signal.aborted) {
    stream.close();
    onEnd();
  } else {
    client.signal.addEventListener('abort', onEnd, { once: true, signal });
  }
  return () => {
    client.signal.removeEventListener('abort', onEnd);
    stream.close();
  };
}
