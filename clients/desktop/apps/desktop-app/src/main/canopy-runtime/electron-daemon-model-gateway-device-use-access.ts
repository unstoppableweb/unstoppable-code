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

/*
 * "Use on this computer" for the Personal AI gateway (CAN-7657 / CAN-9913).
 * core-daemon owns `<data>/model-gateway-device-use.json` as the sole reader
 * and writer; Electron main only routes reads and mutations over its proven
 * peer session (`createElectronDaemonRouteSessions`: bounded acquisition,
 * owner handover reprobe, lease recovery) and never touches the file.
 *
 * An unknown choice never counts as "used on this computer". With no
 * daemon-confirmed set (first read failed, or a save's outcome is unknown),
 * strict reads reject and routing readers treat the account's optional hosted
 * Personal gateway as opted out, while every other policy still comes from the
 * current account. Main re-reads the daemon with a bounded backoff until it
 * answers, then tells windows and policy.
 */

const GET_QUERY = 'core.config.modelGatewayDeviceUse.get';
const SET_INSTRUCTION = 'core.config.modelGatewayDeviceUse.set';
const CLIENT_ID = 'electron-main:model-gateway-device-use';

/** Where core-daemon serves model-gateway device use: every desktop platform. */
export const DAEMON_MODEL_GATEWAY_DEVICE_USE_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export interface ModelGatewayDeviceUseClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
}

/** Test seams; production uses main's shared route session. */
export interface ModelGatewayDeviceUseRoute {
  readonly client?: () => Promise<ModelGatewayDeviceUseClient>;
  readonly isLatched?: () => boolean;
  readonly notifyChanged?: () => void;
}

/**
 * Last daemon-confirmed opt-out set; never populated from disk in main. The
 * daemon is the file's only writer and every set goes through this module,
 * so a confirmed set stays current until a newer daemon answer replaces it.
 */
let lastConfirmedOptOuts: ReadonlySet<string> | null = null;
/** Issue order of daemon requests; only a newer answer replaces the cache. */
let requestSequence = 0;
let confirmedSequence = 0;
const driftListeners = new Set<() => void>();
/** A reader was answered with the unknown-choice fallback since last confirmed. */
let unknownServed = false;
/** A strict read (a window's, say) failed since the last daemon answer. */
let refusedSinceConfirm = false;
/** The strict read in flight; concurrent readers share it. */
let inflightRead: Promise<ReadonlySet<string>> | null = null;
/** One daemon call at a time, so answers confirm in daemon execution order. */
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

/**
 * Records a daemon answer issued at `sequence`. Returns whether it changed
 * the set main last confirmed (for example, a save whose reply was lost).
 */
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
  // Whoever was refused or answered with the fallback is told once the
  // daemon answers, even when the set is what they assumed.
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

/** Re-reads the daemon with a bounded backoff until the choice is known. */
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

/** Forgets the confirmed set: the next routing read must ask the daemon. */
function markUnknown(route: ModelGatewayDeviceUseRoute): void {
  lastConfirmedOptOuts = null;
  confirmedSequence = requestSequence;
  unknownServed = true;
  scheduleReread(route);
  // Policy re-resolves now, counting the hosted Personal gateway as off.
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

/** A daemon refusal that guarantees the save did not commit. */
function isDefiniteRefusal(error: unknown): boolean {
  if (!(error instanceof CanopyOperationError)) return false;
  return (
    error.payload.kind === 'invalid_argument' ||
    error.payload.kind === 'capability_unavailable' ||
    // The daemon's write failed before its rename replaced the file.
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
    // A save whose reply was lost leaves main's view behind the daemon's;
    // re-read once the session recovers and reconcile any difference.
    created.onOwnerAdopted(() => {
      if (lastConfirmedOptOuts === null && !unknownServed) return;
      void readModelGatewayDeviceOptOutsStrict().catch(() => undefined);
    });
    routeSessions = created;
  }
  return routeSessions;
}

/** Sends one call to core-daemon; failures are typed or fixed-text `unavailable`. */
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
      // Daemon refusals keep their typed payload; anything else (host setup,
      // transport) reaches callers as fixed text.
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
    // Host setup errors can carry native paths; callers get fixed text.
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
    } catch {
      // A listener never breaks the read.
    }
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

/**
 * Runs `listener` when a daemon read finds a set other than the one main last
 * confirmed (a save committed after its reply was lost), so policy refreshes.
 */
export function onModelGatewayDeviceUseDrift(listener: () => void): () => void {
  driftListeners.add(listener);
  return (): void => {
    driftListeners.delete(listener);
  };
}

/**
 * Strict daemon read used by IPC (`model-gateway-device-use:read`): rejects on
 * daemon outage, latch, or unadvertised operation with zero local fallback.
 */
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
      // Someone (a window, a router) saw no answer: once the daemon answers,
      // tell windows and policy even if the set is what they assumed.
      refusedSinceConfirm = true;
      if (lastConfirmedOptOuts === null) unknownServed = true;
      scheduleReread(route);
      throw error;
    }
  });
  if (drifted) notifyDrift(route);
  return next;
}

/**
 * Personal organizations this computer opts out of, for main-process routing
 * and policy readers. Answers from the last daemon-confirmed set when there is
 * one. With none, it reads core-daemon and rejects on failure: an unknown
 * device choice must never count as "used on this computer", so callers keep
 * their current policy or refuse the gateway route (fail closed).
 */
export async function readModelGatewayDeviceOptOuts(
  route: ModelGatewayDeviceUseRoute = {},
): Promise<ModelGatewayDeviceOptOuts> {
  if (lastConfirmedOptOuts !== null) return new Set(lastConfirmedOptOuts);
  // Unknown with a re-read pending: answer at once rather than queue each
  // admission behind a daemon that is not answering.
  if (rereadTimer !== null || rereadRunning) throw daemonUnavailableError();
  return readModelGatewayDeviceOptOutsStrict(route);
}

/**
 * Opt-outs for routing and policy readers that must not fail on an outage.
 * While the choice is unknown, the account's optional hosted Personal gateway
 * counts as opted out (an enforced one ignores opt-outs), so work never goes
 * to a gateway the user may have turned off on this computer.
 */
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

/** Whether this computer uses the Personal gateway of `organizationId`. */
export async function isModelGatewayUsedOnThisComputer(
  organizationId: string,
  route: ModelGatewayDeviceUseRoute = {},
): Promise<boolean> {
  const id = normalizeUuid(organizationId);
  return id === null || !(await readModelGatewayDeviceOptOuts(route)).has(id);
}

/**
 * Save whether this computer uses the Personal gateway of `organizationId` via
 * core-daemon. Strictly fail-closed with zero local fallback. Returns whether
 * the set main knows changed (the daemon's change, or one an earlier save
 * committed after its reply was lost) and then broadcasts
 * `model-gateway-device-use:changed`.
 */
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
      // A dispatched save may have committed before its reply was lost:
      // routing must not keep using the set from before it until the daemon
      // confirms. A refusal before sending, or a definite one, changes nothing.
      if (dispatched && !isDefiniteRefusal(error)) markUnknown(route);
      throw error;
    }
    const confirmed = confirm(sequence, answer.offOrganizationIds);
    return { result: answer, known: before, owedNotice: confirmed.owedNotice };
  });
  // A save can be the first answer after an unknown choice (a retried
  // toggle whose earlier save committed): it reports a change, so windows
  // hear of it and every caller refreshes policy as for any other change.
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

/**
 * This computer's opt-outs for routing `account`. "Use only my AI gateway"
 * applies everywhere, so it clears this computer's opt-out, as the account
 * does for cloud chats. A removed gateway clears it too, so setting one up
 * again starts on everywhere.
 */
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
    // Routing ignores the opt-out either way; a failed write retries next time.
    await setModelGatewayUsedOnThisComputer(id, true, route).catch(() => false);
  }
  return readModelGatewayDeviceOptOutsForRouting(account, route);
}

export function resetModelGatewayDeviceUseCacheForTests(): void {
  lastConfirmedOptOuts = null;
  requestSequence = 0;
  confirmedSequence = 0;
  driftListeners.clear();
  unknownServed = false;
  refusedSinceConfirm = false;
  inflightRead = null;
  serial = Promise.resolve();
  stopReread();
  rereadRunning = false;
  routeSessions?.resetForTests();
}
