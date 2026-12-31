import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { type PlatformOperatingSystem } from '@canopy/core-runtime';
import type { CoreInitiatedWorkSourceHandlers } from '@canopy/core-runtime/node/initiated-work/hook-sources';
import {
  CORE_INITIATED_WORK_SOURCE_BINDING_PENDING,
  CORE_INITIATED_WORK_SOURCE_GRANTS,
  type CanopyCallerDescriptor,
  type CoreInitiatedWorkSourceGetParams,
  type CoreInitiatedWorkSourceGetResult,
  type CoreInitiatedWorkSourceListParams,
  type CoreInitiatedWorkSourceListResult,
} from '@canopy/protocol/canopy-core';
import {
  daemonUnreachableReason,
  markUnreachable,
} from '../canopy-runtime/electron-daemon-connection';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from '../canopy-runtime/electron-daemon-access';
import { getElectronDaemonHealth } from '../canopy-runtime/electron-daemon-health';
import { isDaemonRoutableCaller } from '../canopy-runtime/daemon-routable-caller';
import { organizationProjectsAvailable } from '../local-only/hosted-features';
import { logMainProcessWarn } from './main-process-logging';
import { isStoredHookAction } from './workspace-persistence';

export const DAEMON_HOOK_SOURCE_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function hostSelected(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_HOOK_SOURCE_READ_PLATFORMS[platform] === true
  );
}

function hookSourceUnavailable(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message:
      "The app's background service is unavailable. Try again in a moment.",
    retry: { kind: 'same_request' },
  });
}

const owner = new AbortController();

async function openHookSourceSession(): Promise<
  Awaited<
    ReturnType<ReturnType<typeof getElectronDaemonConnections>['get']>
  >['client']
> {
  getElectronDaemonHealth().setConsumerEnabled('hook_source_reads', true);
  let authorityId: string;
  try {
    ({ authorityId } = await getElectronDaemonFilesContext());
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:hook-source-reads',
    authorityId,
    interfaceKind: 'desktop',
    grants: [CORE_INITIATED_WORK_SOURCE_GRANTS.read],
  };
  return (await getElectronDaemonConnections().get(caller, owner.signal))
    .client;
}

async function getOnSession(
  params: CoreInitiatedWorkSourceGetParams,
): Promise<CoreInitiatedWorkSourceGetResult> {
  const session = await openHookSourceSession();
  try {
    return await session.query('core.initiatedWork.source.get', params);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

async function listOnSession(
  params: CoreInitiatedWorkSourceListParams,
): Promise<CoreInitiatedWorkSourceListResult> {
  const session = await openHookSourceSession();
  try {
    return await session.query('core.initiatedWork.source.list', params);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function isHostReadable(result: CoreInitiatedWorkSourceGetResult): boolean {
  return result.layers.every(
    (layer) =>
      layer.actions === null || layer.actions.every(isStoredHookAction),
  );
}

function isHostReadableList(
  result: CoreInitiatedWorkSourceListResult,
): boolean {
  return result.sources.every(
    (source) =>
      source.actions === null || source.actions.every(isStoredHookAction),
  );
}

function refusalOf(error: unknown): { kind: string; code: string } | undefined {
  const payload =
    error instanceof CanopyClientError || error instanceof CanopyOperationError
      ? error.payload
      : undefined;
  return payload && { kind: payload.kind, code: payload.code ?? payload.kind };
}

function logFallback(code: string): void {
  logMainProcessWarn('[hook-source-reads] read in process', {
    reason: 'untyped_failure',
    code,
  });
}

function logUnavailable(reason: string, code?: string): void {
  logMainProcessWarn(
    '[hook-source-reads] unavailable',
    code === undefined ? { reason } : { reason, code },
  );
}

function assertDaemonReadable(): void {
  const reason = !hostSelected()
    ? 'host_unselected'
    : getElectronDaemonHealth().isLatched()
      ? 'latched'
      : null;
  if (reason === null) return;
  logUnavailable(reason);
  throw hookSourceUnavailable();
}

export async function getHookSourceInDaemon(
  params: CoreInitiatedWorkSourceGetParams,
  inProcess: () => Promise<CoreInitiatedWorkSourceGetResult>,
): Promise<CoreInitiatedWorkSourceGetResult> {
  assertDaemonReadable();
  let result: CoreInitiatedWorkSourceGetResult;
  try {
    result = await getOnSession(params);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('hook_source_reads', reason);
      logUnavailable(reason);
      throw hookSourceUnavailable();
    }
    const refusal = refusalOf(error);
    if (refusal?.kind === 'not_found') {
      logUnavailable('lease_lapsed', refusal.code);
      throw hookSourceUnavailable();
    }
    if (refusal?.kind === 'internal') {
      logFallback(refusal.code);
      return inProcess();
    }
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  if (isHostReadable(result)) return result;
  logUnavailable('normalizer_mismatch');
  throw hookSourceUnavailable();
}

function organizationBindingUnconfirmed(cause: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message:
        "This project's organization hooks couldn't be bound. Try again in a moment.",
      retry: { kind: 'same_request' },
    },
    cause,
  );
}

export async function listHookSourcesInDaemon(
  params: CoreInitiatedWorkSourceListParams,
  inProcess: () => Promise<CoreInitiatedWorkSourceListResult>,
): Promise<CoreInitiatedWorkSourceListResult> {
  for (let attempt = 0; ; attempt += 1) {
    assertDaemonReadable();
    const requestParams: CoreInitiatedWorkSourceListParams = {
      sourceKind: params.sourceKind,
      target: params.target,
      bindOrganizationHooks: organizationProjectsAvailable(),
    };
    let result: CoreInitiatedWorkSourceListResult;
    try {
      result = await listOnSession(requestParams);
    } catch (error) {
      const reason = daemonUnreachableReason(error);
      if (reason !== null) {
        getElectronDaemonHealth().noteFallback('hook_source_reads', reason);
        logUnavailable(reason);
        throw hookSourceUnavailable();
      }
      const refusal = refusalOf(error);
      if (refusal?.kind === 'not_found') {
        logUnavailable('lease_lapsed', refusal.code);
        throw hookSourceUnavailable();
      }
      if (refusal?.code === CORE_INITIATED_WORK_SOURCE_BINDING_PENDING) {
        if (attempt > 0) throw organizationBindingUnconfirmed(error);
        await inProcess();
        continue;
      }
      if (refusal?.kind === 'internal') {
        if (attempt > 0) throw organizationBindingUnconfirmed(error);
        logFallback(refusal.code);
        return inProcess();
      }
      throw error instanceof CanopyClientError
        ? new CanopyOperationError(error.payload, error)
        : error;
    }
    if (isHostReadableList(result)) return result;
    logUnavailable('normalizer_mismatch');
    throw hookSourceUnavailable();
  }
}

export function withDaemonHookSourceRead(
  handlers: CoreInitiatedWorkSourceHandlers,
): CoreInitiatedWorkSourceHandlers {
  const inProcessGet = handlers.queries['core.initiatedWork.source.get'];
  const inProcessList = handlers.queries['core.initiatedWork.source.list'];
  return {
    ...handlers,
    queries: {
      ...handlers.queries,
      'core.initiatedWork.source.get': (params, context) =>
        isDaemonRoutableCaller(context?.caller)
          ? getHookSourceInDaemon(params, async () =>
              inProcessGet(params, context),
            )
          : inProcessGet(params, context),
      'core.initiatedWork.source.list': (params, context) =>
        isDaemonRoutableCaller(context?.caller)
          ? listHookSourcesInDaemon(params, async () =>
              inProcessList(params, context),
            )
          : inProcessList(params, context),
    },
  };
}
