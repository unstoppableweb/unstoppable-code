import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CANOPY_NOT_ADMITTED_CODE,
  CONFIG_GRANTS,
  type CanopyCallerDescriptor,
  type ConfigGetParamsSchema,
  type ConfigGetResult,
} from '@canopy/protocol/canopy-core';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
} from './electron-daemon-access';
import {
  daemonUnreachableReason,
  markUnreachable,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { daemonWorktreeReadUnavailable } from './electron-daemon-worktree-access';
import type { ElectronDaemonClient } from './electron-daemon-host';

export const DAEMON_CONFIG_READ_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = {
  darwin: true,
  linux: true,
  win32: true,
};

type ConfigReadOperation = 'core.config.get';

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function isConfigReadHost(): boolean {
  const platform = hostPlatform();
  return platform !== null && DAEMON_CONFIG_READ_PLATFORMS[platform] === true;
}

const owner = new AbortController();
const IN_PROCESS = Symbol('in process');

async function askDaemon<T>(
  operation: ConfigReadOperation,
  ask: (session: ElectronDaemonClient) => Promise<T>,
): Promise<T | typeof IN_PROCESS> {
  getElectronDaemonHealth().setConsumerEnabled('config_reads', true);
  const dataDir = getDataDir();
  let context: { authorityId: string; canonicalDataRoot: string };
  try {
    context = await getElectronDaemonFilesContext();
  } catch (error) {
    throw markUnreachable(error, 'host_unavailable');
  }
  if (!(await isSameDataRoot(context.canonicalDataRoot, dataDir)))
    return IN_PROCESS;
  const caller: CanopyCallerDescriptor = {
    principalId: 'local-desktop-user',
    clientInstanceId: 'electron-main:config-reads',
    authorityId: context.authorityId,
    interfaceKind: 'desktop',
    grants: [CONFIG_GRANTS.read],
  };
  const session = (
    await getElectronDaemonConnections().get(caller, owner.signal)
  ).client;
  if (!session.manifest.has('operations', operation)) return IN_PROCESS;
  try {
    return await ask(session);
  } catch (error) {
    throw session.signal.aborted && !owner.signal.aborted
      ? markUnreachable(error, 'connection_lost')
      : error;
  }
}

function refusalPayload(
  error: unknown,
): CanopyClientError['payload'] | undefined {
  return error instanceof CanopyClientError ||
    error instanceof CanopyOperationError
    ? error.payload
    : undefined;
}

function notServedByDaemon(error: unknown): boolean {
  const payload = refusalPayload(error);
  return (
    payload?.kind === 'capability_unavailable' ||
    payload?.kind === 'permission_denied'
  );
}

function refusedBeforeRead(error: unknown): boolean {
  const payload = refusalPayload(error);
  return (
    (payload?.kind === 'not_found' &&
      payload.code !== 'core.config.notFound') ||
    payload?.code === CANOPY_NOT_ADMITTED_CODE
  );
}

type OnOutage<T> = () => Promise<T>;

async function readOnDaemon<T>(
  operation: ConfigReadOperation,
  ask: (session: ElectronDaemonClient) => Promise<T>,
  inProcess: () => Promise<T>,
  onOutage: OnOutage<T>,
): Promise<T> {
  if (!isConfigReadHost()) return inProcess();
  if (getElectronDaemonHealth().isLatched()) return onOutage();
  let answer: T | typeof IN_PROCESS;
  try {
    answer = await askDaemon(operation, ask);
  } catch (error) {
    const reason = daemonUnreachableReason(error);
    if (reason !== null) {
      getElectronDaemonHealth().noteFallback('config_reads', reason);
      return onOutage();
    }
    if (refusedBeforeRead(error)) return onOutage();
    if (notServedByDaemon(error)) return inProcess();
    throw error instanceof CanopyClientError
      ? new CanopyOperationError(error.payload, error)
      : error;
  }
  return answer === IN_PROCESS ? inProcess() : answer;
}

export type DaemonConfigGetParams = z.input<typeof ConfigGetParamsSchema>;

export function readConfigNamespaceInDaemon(
  params: DaemonConfigGetParams,
  inProcess: () => Promise<ConfigGetResult>,
): Promise<ConfigGetResult> {
  return readOnDaemon(
    'core.config.get',
    (session) => session.query('core.config.get', params),
    inProcess,
    inProcess,
  );
}

export function readConfigNamespaceInDaemonFailClosed(
  params: DaemonConfigGetParams,
  inProcess: () => Promise<ConfigGetResult>,
): Promise<ConfigGetResult> {
  return readOnDaemon(
    'core.config.get',
    (session) => session.query('core.config.get', params),
    inProcess,
    () => Promise.reject(daemonWorktreeReadUnavailable()),
  );
}
