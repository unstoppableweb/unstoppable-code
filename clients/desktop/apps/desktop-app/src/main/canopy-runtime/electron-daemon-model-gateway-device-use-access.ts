import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import { normalizeUuid } from '@canopy/execution-engine/lib/workspace-owner';
import type { ModelGatewayDeviceOptOuts } from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  IPC_CHANNELS,
  type CanopyCloudAccountPublicState,
} from '@canopy/desktop-shared/types';
import { CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS } from '@canopy/protocol/canopy-core';
import type { ElectronDaemonClient } from './electron-daemon-host';
import {
  getElectronDaemonConnections,
  getElectronDaemonFilesContext,
  isAdmittedAnotherBuildDaemon,
  onElectronDaemonLeaseActive,
} from './electron-daemon-access';
import {
  createElectronDaemonRouteSessions,
  type ElectronDaemonRouteSessions,
} from './electron-daemon-connection';
import { getElectronDaemonHealth } from './electron-daemon-health';
import { getDaemonOwnerSession } from './electron-daemon-owner';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import { sendToAllWindows } from '../lib/window-send';

const GET_QUERY = 'core.config.modelGatewayDeviceUse.get';
const SET_INSTRUCTION = 'core.config.modelGatewayDeviceUse.set';
const CLIENT_ID = 'electron-main:model-gateway-device-use';

export const DAEMON_MODEL_GATEWAY_DEVICE_USE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface ModelGatewayDeviceUseClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

export interface ModelGatewayDeviceUseRoute {
  readonly client?: () => Promise<ModelGatewayDeviceUseClient>;
  readonly isLatched?: () => boolean;
  readonly notifyChanged?: () => void;
}

let lastConfirmedOptOuts: ReadonlySet<string> | null = null;
let requestSequence = 0;
let confirmedSequence = 0;
const driftListeners = new Set<() => void>();
let unknownServed = false;
let refusedSinceConfirm = false;
let inflightRead: Promise<ReadonlySet<string>> | null = null;
let serial: Promise<unknown> = Promise.resolve();
const REREAD_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
let rereadTimer: ReturnType<typeof setTimeout> | null = null;
let rereadRunning = false;
let rereadAttempt = 0;

function serialize<T>(work: () => Promise<T>): Promise<T> {
  const task = serial.then(work, work);
  serial = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

function sameIds(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const id of a) if (!b.has(id)) return false;
  return true;
}

function confirm(
  sequence: number,
  ids: readonly string[],
): {
  readonly next: Set<string>;
  readonly drifted: boolean;
  readonly owedNotice: boolean;
} {
  const next = new Set(ids);
  if (sequence <= confirmedSequence) {
    return { next, drifted: false, owedNotice: false };
  }
  const previous = lastConfirmedOptOuts;
  confirmedSequence = sequence;
  lastConfirmedOptOuts = next;
  const owedNotice =
    (previous === null && unknownServed) || refusedSinceConfirm;
  unknownServed = false;
  refusedSinceConfirm = false;
  stopReread();
  return {
    next,
    drifted: owedNotice || (previous !== null && !sameIds(previous, next)),
    owedNotice,
  };
}

function stopReread(): void {
  if (rereadTimer !== null) clearTimeout(rereadTimer);
  rereadTimer = null;
  rereadAttempt = 0;
}

function scheduleReread(route: ModelGatewayDeviceUseRoute): void {
  if (rereadTimer !== null) return;
  const delay = REREAD_DELAYS_MS[rereadAttempt] ?? 60_000;
  rereadAttempt += 1;
  rereadTimer = setTimeout(() => {
    rereadTimer = null;
    rereadRunning = true;
    void readModelGatewayDeviceOptOutsStrict(route)
      .catch(() => {
        scheduleReread(route);
      })
      .finally(() => {
        rereadRunning = false;
      });
  }, delay);
  rereadTimer.unref?.();
}

function markUnknown(route: ModelGatewayDeviceUseRoute): void {
  lastConfirmedOptOuts = null;
  confirmedSequence = requestSequence;
  unknownServed = true;
  scheduleReread(route);
  runDriftListeners();
}

function hostPlatform(): PlatformOperatingSystem | null {
  try {
    return hostPlatformOperatingSystem();
  } catch {
    return null;
  }
}

function selected(): boolean {
  const platform = hostPlatform();
  return (
    platform !== null && DAEMON_MODEL_GATEWAY_DEVICE_USE_PLATFORMS[platform]
  );
}

function daemonUnavailableError(
  message = 'Background service is unavailable for device AI gateway settings.',
  retry:
    | { readonly kind: 'same_request' }
    | {
        readonly kind: 'after_refresh';
        readonly resource: string;
      } = { kind: 'same_request' },
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    code: 'core.config.modelGatewayDeviceUse.unavailable',
    message,
    retry,
  });
}

function isDefiniteRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  return (
    error.payload.kind === 'invalid_argument' ||
    error.payload.kind === 'capability_unavailable' ||
    error.payload.code === 'core.config.modelGatewayDeviceUse.saveFailed'
  );
}

function notOfferedError(): CanopyOperationError {
  return daemonUnavailableError(
    'Background service does not advertise device AI gateway settings.',
    { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  );
}

let routeSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;

function sessions(): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  if (routeSessions === null) {
    const created = createElectronDaemonRouteSessions<ElectronDaemonClient>({
      operations: [GET_QUERY, SET_INSTRUCTION],
      clientInstanceId: CLIENT_ID,
      grants: [
        CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.read,
        CORE_CONFIG_MODEL_GATEWAY_DEVICE_USE_GRANTS.write,
      ],
      selected,
      unavailable: () => daemonUnavailableError(),
      notOffered: notOfferedError,
      connections: getElectronDaemonConnections,
      filesContext: getElectronDaemonFilesContext,
      sameDataRoot: (root) => isSameDataRoot(root, getDataDir()),
      health: {
        isLatched: () => getElectronDaemonHealth().isLatched(),
        enableConsumer: () =>
          getElectronDaemonHealth().setConsumerEnabled('preferences', true),
        noteFallback: (reason) =>
          getElectronDaemonHealth().noteFallback('preferences', reason),
      },
      onLeaseActive: onElectronDaemonLeaseActive,
      adoptOwner: () => getDaemonOwnerSession({ reprobe: true }),
      isAnotherBuild: isAdmittedAnotherBuildDaemon,
    });
    created.onOwnerAdopted(() => {
      if (lastConfirmedOptOuts === null && !unknownServed) return;
      void readModelGatewayDeviceOptOutsStrict().catch(() => undefined);
    });
    routeSessions = created;
  }
  return routeSessions;
}

async function send<T>(
  operation: typeof GET_QUERY | typeof SET_INSTRUCTION,
  route: ModelGatewayDeviceUseRoute,
  call: (
    client: ModelGatewayDeviceUseClient,
    options?: Parameters<ElectronDaemonClient['query']>[2],
  ) => Promise<T>,
): Promise<T> {
  if (route.client === undefined) {
    if (!selected()) {
      throw daemonUnavailableError(
        'Device AI gateway choice is unavailable on this platform.',
      );
    }
    try {
      return await sessions().run(operation, (client, options) =>
        call(client, options),
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError ||
        error instanceof CanopyClientError
      ) {
        throw error;
      }
      throw daemonUnavailableError();
    }
  }
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw daemonUnavailableError();
  let client: ModelGatewayDeviceUseClient;
  try {
    client = await route.client();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw daemonUnavailableError();
  }
  if (!client.manifest.has('operations', operation)) throw notOfferedError();
  return call(client);
}

function runDriftListeners(): void {
  for (const listener of Array.from(driftListeners)) {
    try {
      listener();
    } catch {}
  }
}

function notifyDrift(route: ModelGatewayDeviceUseRoute): void {
  (
    route.notifyChanged ??
    ((): void => {
      sendToAllWindows(IPC_CHANNELS.modelGatewayDeviceUseChanged);
    })
  )();
  runDriftListeners();
}

export function onModelGatewayDeviceUseDrift(listener: () => void): () => void {
  driftListeners.add(listener);
  return (): void => {
    driftListeners.delete(listener);
  };
}

export async function readModelGatewayDeviceOptOutsStrict(
  route: ModelGatewayDeviceUseRoute = {},
): Promise<ModelGatewayDeviceOptOuts> {
  if (inflightRead === null) {
    const read = readOnce(route);
    inflightRead = read;
    const clear = (): void => {
      if (inflightRead === read) inflightRead = null;
    };
    read.then(clear, clear);
  }
  return new Set(await inflightRead);
}

async function readOnce(
  route: ModelGatewayDeviceUseRoute,
): Promise<ReadonlySet<string>> {
  const { next, drifted } = await serialize(async () => {
    const sequence = ++requestSequence;
    try {
      const result = await send(GET_QUERY, route, (client, options) =>
        client.query(GET_QUERY, {}, options),
      );
      return confirm(sequence, result.offOrganizationIds);
    } catch (error) {
      refusedSinceConfirm = true;
      if (lastConfirmedOptOuts === null) unknownServed = true;
      scheduleReread(route);
      throw error;
    }
  });
  if (drifted) notifyDrift(route);
  return next;
}

export async function readModelGatewayDeviceOptOuts(
  route: ModelGatewayDeviceUseRoute = {},
): Promise<ModelGatewayDeviceOptOuts> {
  if (lastConfirmedOptOuts !== null) return new Set(lastConfirmedOptOuts);
  if (rereadTimer !== null || rereadRunning) throw daemonUnavailableError();
  return readModelGatewayDeviceOptOutsStrict(route);
}

export async function readModelGatewayDeviceOptOutsForRouting(
  account: Pick<CanopyCloudAccountPublicState, 'personalModelGateway'> | null,
  route: ModelGatewayDeviceUseRoute = {},
): Promise<ModelGatewayDeviceOptOuts> {
  try {
    return await readModelGatewayDeviceOptOuts(route);
  } catch {
    const hosted = normalizeUuid(account?.personalModelGateway?.organizationId);
    return new Set(hosted === null ? [] : [hosted]);
  }
}

export async function isModelGatewayUsedOnThisComputer(
  organizationId: string,
  route: ModelGatewayDeviceUseRoute = {},
): Promise<boolean> {
  const id = normalizeUuid(organizationId);
  return id === null || !(await readModelGatewayDeviceOptOuts(route)).has(id);
}

export async function setModelGatewayUsedOnThisComputer(
  organizationId: string,
  used: boolean,
  route: ModelGatewayDeviceUseRoute = {},
): Promise<boolean> {
  const id = normalizeUuid(organizationId);
  if (id === null) throw new Error('Invalid organization');
  const { result, known, owedNotice } = await serialize(async () => {
    const sequence = ++requestSequence;
    const before = lastConfirmedOptOuts;
    let dispatched = false;
    let answer: {
      readonly changed: boolean;
      readonly offOrganizationIds: readonly string[];
    };
    try {
      answer = await send(SET_INSTRUCTION, route, (client, options) => {
        dispatched = true;
        return client.instruction(
          SET_INSTRUCTION,
          { organizationId: id, used },
          options,
        );
      });
    } catch (error) {
      if (dispatched && !isDefiniteRefusal(error)) markUnknown(route);
      throw error;
    }
    const confirmed = confirm(sequence, answer.offOrganizationIds);
    return { result: answer, known: before, owedNotice: confirmed.owedNotice };
  });
  const changed =
    result.changed ||
    owedNotice ||
    (known !== null && !sameIds(known, new Set(result.offOrganizationIds)));
  if (changed) {
    (
      route.notifyChanged ??
      ((): void => {
        sendToAllWindows(IPC_CHANNELS.modelGatewayDeviceUseChanged);
      })
    )();
  }
  return changed;
}

export async function reconcileModelGatewayDeviceOptOuts(
  account: Pick<
    CanopyCloudAccountPublicState,
    'personalModelGateway' | 'personalModelGatewayConfig'
  > | null,
  route: ModelGatewayDeviceUseRoute = {},
): Promise<ModelGatewayDeviceOptOuts> {
  const gateway = account?.personalModelGateway;
  const config = account?.personalModelGatewayConfig;
  const clear = gateway?.enforced
    ? gateway.organizationId
    : config && config.baseUrl === null
      ? config.organizationId
      : undefined;
  const id = clear === undefined ? null : normalizeUuid(clear);
  const known =
    id === null
      ? null
      : await readModelGatewayDeviceOptOuts(route).catch(() => null);
  if (known !== null && id !== null && known.has(id)) {
    await setModelGatewayUsedOnThisComputer(id, true, route).catch(() => false);
  }
  return readModelGatewayDeviceOptOutsForRouting(account, route);
}
