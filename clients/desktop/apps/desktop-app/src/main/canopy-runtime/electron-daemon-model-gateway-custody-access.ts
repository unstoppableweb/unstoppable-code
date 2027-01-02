import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { CANOPY_OUTCOME_UNKNOWN_MESSAGE } from '@canopy/core-client/outcome';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
  CANOPY_OUTCOME_UNKNOWN_CODE,
  CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  VAULT_EXECUTION_READ_GRANT,
  type CoreIntegrationModelGatewayCredentialSaveParamsSchema,
  type ModelGatewayCredentialClaimLegacyParamsSchema,
  type ModelGatewayCredentialClaimLegacyResultSchema,
  type ModelGatewayCredentialClearParamsSchema,
  type ModelGatewayCredentialClearResult,
  type ModelGatewayCredentialGatewayIdsParamsSchema,
  type ModelGatewayCredentialGatewayIdsResultSchema,
  type ModelGatewayCredentialLeaseParamsSchema,
  type ModelGatewayCredentialLeaseResult,
  type ModelGatewayCredentialProbeParamsSchema,
  type ModelGatewayCredentialProbeResultSchema,
  type ModelGatewayCredentialRejectParamsSchema,
  type ModelGatewayCredentialRejectResult,
  type ModelGatewayCredentialSaveResult,
  type ModelGatewayCredentialStatusParamsSchema,
  type ModelGatewayCredentialStatusResult,
  type ModelGatewayCustodyEvent,
  type ModelGatewayDeviceAdoptParamsSchema,
  type ModelGatewayDeviceAdoptResult,
  type ModelGatewayDeviceChoiceRecordParamsSchema,
  type ModelGatewayDeviceChoiceRecordResultSchema,
  type ModelGatewayDeviceClearParamsSchema,
  type ModelGatewayDeviceClearResultSchema,
  type ModelGatewayDeviceGetParamsSchema,
  type ModelGatewayDeviceGetResult,
  type ModelGatewayDeviceUpdateParamsSchema,
  type ModelGatewayDeviceUpdateResultSchema,
} from '@canopy/protocol/canopy-core';
import { getDataDir, isSameDataRoot } from '../lib/paths';
import type { CloudAccountDaemonRoute } from './daemon-cloud-account-cutover';
import { daemonCredentialRoute } from './daemon-credential-route';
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
import {
  DAEMON_DOMAIN_IDS,
  getDaemonDomainRoute,
} from './electron-daemon-runtime-client';

const CLIENT_ID = 'electron-main:model-gateway-custody';
const EVENTS_CLIENT_ID = 'electron-main:model-gateway-custody-events';
const EVENTS = 'core.integration.modelGateway.events';
const EVENTS_OFFER = 'core.integration.modelGateway.device.get';
const SAVE = 'core.integration.modelGatewayCredential.save';
const PROBE = 'core.integration.modelGateway.credential.probe';

const UNARY_OPERATIONS = [
  'core.integration.modelGateway.credential.status',
  'core.integration.modelGateway.credential.lease',
  'core.integration.modelGateway.credential.gatewayIds',
  'core.integration.modelGateway.device.get',
  'core.integration.modelGateway.credential.clear',
  'core.integration.modelGateway.credential.claimLegacy',
  'core.integration.modelGateway.credential.reject',
  'core.integration.modelGateway.device.adopt',
  'core.integration.modelGateway.device.update',
  'core.integration.modelGateway.device.clear',
  'core.integration.modelGateway.device.choice.record',
] as const;
const PROBING_OPERATIONS = [SAVE, PROBE] as const;
type CustodyOperation =
  | (typeof UNARY_OPERATIONS)[number]
  | (typeof PROBING_OPERATIONS)[number];
const OUTCOME_UNKNOWN_OPERATIONS: readonly CustodyOperation[] = [
  'core.integration.modelGateway.credential.clear',
  'core.integration.modelGateway.device.adopt',
  'core.integration.modelGateway.device.update',
  'core.integration.modelGateway.device.clear',
  'core.integration.modelGateway.device.choice.record',
];
const PROBING_RPC_TIMEOUT_MS = 30_000;
const SEAM_DEADLINE_MS = 10_000;
const EVENTS_REOPEN_DELAYS_MS = [2_000, 5_000, 15_000, 30_000, 60_000] as const;
const EVENTS_STABLE_MS = 30_000;

const NOT_SEEDED = MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded;
const ACCOUNT_CHANGED_CODES: ReadonlySet<string> = new Set([
  MODEL_GATEWAY_CUSTODY_ERROR_CODES.accountChanged,
  'core.integration.modelGatewayCredential.accountChanged',
]);
const SEEDED_FAMILIES = ['model-gateway', 'local-model-gateway'] as const;

export const DAEMON_MODEL_GATEWAY_CUSTODY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

export class ModelGatewayCustodyUnavailableError extends CanopyOperationError {
  constructor() {
    super({
      kind: 'unavailable',
      message: 'Background service is unavailable for AI gateway keys.',
      retry: { kind: 'same_request' },
    });
    this.name = 'ModelGatewayCustodyUnavailableError';
  }
}

export class ModelGatewayCustodyRepairError extends CanopyOperationError {
  constructor(cause?: unknown) {
    super(
      {
        kind: 'unavailable',
        code: NOT_SEEDED,
        message:
          "Couldn't load AI gateway keys on this computer. Unlock secure storage if asked, then try again.",
        retry: { kind: 'never' },
      },
      cause,
    );
    this.name = 'ModelGatewayCustodyRepairError';
  }
}

function notOfferedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Background service does not offer AI gateway keys.',
    retry: { kind: 'after_refresh', resource: 'core.runtime.manifest.get' },
  });
}

export interface ModelGatewayCustodyClient {
  readonly query: ElectronDaemonClient['query'];
  readonly instruction: ElectronDaemonClient['instruction'];
  readonly openStream: ElectronDaemonClient['openStream'];
  readonly manifest: Pick<ElectronDaemonClient['manifest'], 'has'>;
  readonly signal?: AbortSignal;
  readonly identity?: Pick<
    ElectronDaemonClient['identity'],
    'runtimeId' | 'daemonEpoch'
  >;
}

interface CallOptions {
  readonly metadata: { readonly deadlineAt: string };
  readonly signal: AbortSignal;
}

export interface ModelGatewayCustodyRoute {
  readonly client?: () => Promise<ModelGatewayCustodyClient>;
  readonly isLatched?: () => boolean;
  readonly credentialRoute?: Pick<typeof daemonCredentialRoute, 'seedFamily'>;
  readonly admission?: () => Promise<boolean>;
}

let defaultRoute: ModelGatewayCustodyRoute = {};

export function setModelGatewayCustodyRouteForTests(
  route: ModelGatewayCustodyRoute | null,
): void {
  defaultRoute = route ?? {};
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
  return platform !== null && DAEMON_MODEL_GATEWAY_CUSTODY_PLATFORMS[platform];
}

function sessionsFor(
  operations: readonly string[],
  clientInstanceId: string,
  extra: {
    readonly rpcTimeoutMs?: number;
    readonly outcomeUnknownOperations?: readonly string[];
  } = {},
): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  return createElectronDaemonRouteSessions<ElectronDaemonClient>({
    operations,
    clientInstanceId,
    grants: [
      CORE_INTEGRATION_MODEL_GATEWAY_CUSTODY_GRANT,
      VAULT_EXECUTION_READ_GRANT,
    ],
    selected,
    unavailable: () => new ModelGatewayCustodyUnavailableError(),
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
    ...extra,
  });
}

let unarySessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
let probingSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;
let eventsSessions: ElectronDaemonRouteSessions<ElectronDaemonClient> | null =
  null;

function routeSessions(
  operation: CustodyOperation | typeof EVENTS,
): ElectronDaemonRouteSessions<ElectronDaemonClient> {
  if (operation === EVENTS) {
    eventsSessions ??= sessionsFor([EVENTS_OFFER], EVENTS_CLIENT_ID);
    return eventsSessions;
  }
  if (operation === SAVE || operation === PROBE) {
    probingSessions ??= sessionsFor(PROBING_OPERATIONS, CLIENT_ID, {
      rpcTimeoutMs: PROBING_RPC_TIMEOUT_MS,
    });
    return probingSessions;
  }
  unarySessions ??= sessionsFor(UNARY_OPERATIONS, CLIENT_ID, {
    outcomeUnknownOperations: OUTCOME_UNKNOWN_OPERATIONS,
  });
  return unarySessions;
}

function errorCode(error: unknown): string | undefined {
  return error instanceof CanopyOperationError ||
    error instanceof CanopyClientError
    ? error.payload.code
    : undefined;
}

function lostAfterDispatch(error: unknown): boolean {
  return (
    error instanceof ModelGatewayCustodyUnavailableError ||
    ((error instanceof CanopyOperationError ||
      error instanceof CanopyClientError) &&
      error.payload.code === undefined &&
      error.payload.retry.kind === 'same_idempotency_key')
  );
}

function daemonInstance(client: ModelGatewayCustodyClient): string | null {
  return client.identity
    ? `${client.identity.runtimeId}\0${client.identity.daemonEpoch}`
    : null;
}

function outcomeUnknownError(cause?: unknown): CanopyOperationError {
  return new CanopyOperationError(
    {
      kind: 'unavailable',
      message: CANOPY_OUTCOME_UNKNOWN_MESSAGE,
      code: CANOPY_OUTCOME_UNKNOWN_CODE,
      retry: { kind: 'never' },
    },
    cause,
  );
}

async function sendOnce<T>(
  operation: CustodyOperation | typeof EVENTS,
  route: ModelGatewayCustodyRoute,
  call: (client: ModelGatewayCustodyClient, options: CallOptions) => Promise<T>,
  onSession: (client: ElectronDaemonClient) => void = () => undefined,
): Promise<T> {
  if (route.client === undefined) {
    if (!selected()) throw new ModelGatewayCustodyUnavailableError();
    try {
      return await routeSessions(operation).run(
        operation === EVENTS ? EVENTS_OFFER : operation,
        (client, options) => {
          onSession(client);
          return call(client, options);
        },
      );
    } catch (error) {
      if (
        error instanceof CanopyOperationError ||
        error instanceof CanopyClientError
      )
        throw error;
      throw new ModelGatewayCustodyUnavailableError();
    }
  }
  const latched =
    route.isLatched ?? ((): boolean => getElectronDaemonHealth().isLatched());
  if (latched()) throw new ModelGatewayCustodyUnavailableError();
  let client: ModelGatewayCustodyClient;
  try {
    client = await route.client();
  } catch (error) {
    if (error instanceof CanopyOperationError) throw error;
    throw new ModelGatewayCustodyUnavailableError();
  }
  if (
    !client.manifest.has(
      'operations',
      operation === EVENTS ? EVENTS_OFFER : operation,
    )
  )
    throw notOfferedError();
  return call(client, {
    metadata: {
      deadlineAt: new Date(Date.now() + SEAM_DEADLINE_MS).toISOString(),
    },
    signal: new AbortController().signal,
  });
}

async function seedBothFamilies(
  route: ModelGatewayCustodyRoute,
): Promise<void> {
  const credentials = route.credentialRoute ?? daemonCredentialRoute;
  for (const family of SEEDED_FAMILIES) await credentials.seedFamily(family);
}

async function awaitAdmission(
  route: ModelGatewayCustodyRoute,
  client: ElectronDaemonClient | null,
): Promise<boolean> {
  if (route.admission) return route.admission().catch(() => false);
  const accounts = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  if (!accounts || !client) return false;
  const identity = await accounts
    .admissionIdentity(client)
    .catch(() => undefined);
  return identity !== undefined;
}

export class ModelGatewayCustodyAccountPendingError extends CanopyOperationError {
  constructor() {
    super({
      kind: 'unavailable',
      message: "Background service hasn't caught up with this account yet.",
      retry: { kind: 'same_request' },
    });
    this.name = 'ModelGatewayCustodyAccountPendingError';
  }
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new DOMException('This operation was aborted', 'AbortError');
}

function untilDispatched<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  dispatched: () => boolean,
): Promise<T> {
  if (!signal) return work;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      if (!dispatched()) reject(abortError(signal));
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
    void work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

async function custodyCall<T>(
  operation: CustodyOperation,
  route: ModelGatewayCustodyRoute,
  call: (client: ModelGatewayCustodyClient, options: CallOptions) => Promise<T>,
  keyed = false,
  accountBehind: (result: T) => boolean = () => false,
  signal?: AbortSignal,
  recheck?: () => Promise<void>,
): Promise<T> {
  let session: ElectronDaemonClient | null = null;
  let admitted = false;
  let confirmed = false;
  let seeded = false;
  let replayed = false;
  let rechecked = false;
  let refused: { readonly error: unknown } | undefined;
  let dispatchedTo: string | null = null;
  for (;;) {
    let dispatched = false;
    const cancel = replayed ? undefined : signal;
    try {
      cancel?.throwIfAborted();
      const result = await untilDispatched(
        sendOnce(
          operation,
          route,
          async (client, options) => {
            if (recheck && !rechecked) {
              rechecked = true;
              try {
                await recheck();
              } catch (error) {
                refused = { error };
                throw error;
              }
            }
            cancel?.throwIfAborted();
            const instance = daemonInstance(client);
            if (replayed && (instance === null || instance !== dispatchedTo))
              throw outcomeUnknownError();
            dispatched = true;
            dispatchedTo = instance;
            return call(client, options);
          },
          (client) => {
            session = client;
          },
        ),
        cancel,
        () => dispatched,
      );
      if (!accountBehind(result)) return result;
      if (admitted) {
        if (confirmed) return result;
        throw new ModelGatewayCustodyAccountPendingError();
      }
      admitted = true;
      confirmed = await awaitAdmission(route, session);
      if (recheck) {
        if (!confirmed) throw new ModelGatewayCustodyAccountPendingError();
        await recheck();
      }
      continue;
    } catch (error) {
      if (refused) throw refused.error;
      if (!dispatched && cancel?.aborted) throw abortError(cancel);
      const code = errorCode(error);
      if (code !== undefined && ACCOUNT_CHANGED_CODES.has(code) && !admitted) {
        admitted = true;
        confirmed = await awaitAdmission(route, session);
        if (recheck) {
          if (!confirmed) throw new ModelGatewayCustodyAccountPendingError();
          await recheck();
        }
        continue;
      }
      if (code === NOT_SEEDED) {
        if (seeded) throw new ModelGatewayCustodyRepairError(error);
        seeded = true;
        await seedBothFamilies(route);
        await recheck?.();
        continue;
      }
      if (replayed && (!dispatched || lostAfterDispatch(error)))
        throw outcomeUnknownError(error);
      if (keyed && dispatched && !replayed && lostAfterDispatch(error)) {
        replayed = true;
        continue;
      }
      throw error;
    }
  }
}

const deviceCache = new Map<string, ModelGatewayDeviceGetResult>();
let deviceGeneration = 0;
const changeListeners = new Set<(event: ModelGatewayCustodyEvent) => void>();
let eventsClose: (() => void) | null = null;
let eventsOpen = false;
let eventsOpening: Promise<void> | null = null;
let reopenTimer: ReturnType<typeof setTimeout> | null = null;
let reopenAttempt = 0;

function forgetDevice(): void {
  deviceGeneration += 1;
  deviceCache.clear();
}

function fanOut(event: ModelGatewayCustodyEvent): void {
  if (event.family !== 'model-gateway') forgetDevice();
  for (const listener of Array.from(changeListeners)) {
    try {
      listener(event);
    } catch {}
  }
}

function scheduleReopen(route: ModelGatewayCustodyRoute): void {
  if (reopenTimer !== null) return;
  const delay = EVENTS_REOPEN_DELAYS_MS[reopenAttempt] ?? 60_000;
  reopenAttempt += 1;
  reopenTimer = setTimeout(() => {
    reopenTimer = null;
    void openEvents(route);
  }, delay);
  reopenTimer.unref?.();
}

function openEvents(route: ModelGatewayCustodyRoute): Promise<void> {
  if (eventsOpen || reopenTimer !== null) return Promise.resolve();
  eventsOpening ??= (async (): Promise<void> => {
    try {
      await sendOnce(EVENTS, route, async (client) => {
        if (!client.manifest.has('streams', EVENTS)) throw notOfferedError();
        const handle = await client.openStream(EVENTS, { cursor: null });
        const attachedAt = Date.now();
        let live = true;
        let stopFrames: (() => void) | null = null;
        const detach = (): void => {
          live = false;
          stopFrames?.();
          client.signal?.removeEventListener('abort', ended);
          handle.close();
        };
        function ended(): void {
          if (!live) return;
          detach();
          eventsOpen = false;
          eventsClose = null;
          if (Date.now() - attachedAt >= EVENTS_STABLE_MS) reopenAttempt = 0;
          scheduleReopen(route);
          fanOut({ family: null });
        }
        eventsOpen = true;
        eventsClose = detach;
        fanOut({ family: null });
        const unsubscribe = handle.onFrame((frame) => {
          if (!live) return;
          if (frame.kind === 'item') fanOut(frame.item);
          else ended();
        });
        if (!live) {
          unsubscribe();
          return;
        }
        stopFrames = unsubscribe;
        client.signal?.addEventListener('abort', ended, { once: true });
        if (client.signal?.aborted) ended();
      });
    } catch {
      scheduleReopen(route);
    } finally {
      eventsOpening = null;
    }
  })();
  return eventsOpening;
}

export function subscribeModelGatewayCustodyChanges(
  listener: (event: ModelGatewayCustodyEvent) => void,
  route: ModelGatewayCustodyRoute = defaultRoute,
): () => void {
  changeListeners.add(listener);
  void openEvents(route);
  return (): void => {
    changeListeners.delete(listener);
  };
}

export type ModelGatewayDeviceHostsEffect = 'removes' | 'stages';

export type ModelGatewayDeviceWrite =
  | {
      readonly phase: 'started';
      readonly effect: ModelGatewayDeviceHostsEffect;
    }
  | {
      readonly phase: 'settled';
      readonly effect: ModelGatewayDeviceHostsEffect | undefined;
      readonly started: boolean;
    };

const deviceWriteListeners = new Set<
  (write: ModelGatewayDeviceWrite) => void
>();

export function subscribeModelGatewayDeviceWrites(
  listener: (write: ModelGatewayDeviceWrite) => void,
): () => void {
  deviceWriteListeners.add(listener);
  return (): void => {
    deviceWriteListeners.delete(listener);
  };
}

function writing<T>(
  start: () => Promise<T>,
  hosts?:
    | ModelGatewayDeviceHostsEffect
    | ((result: T) => ModelGatewayDeviceHostsEffect | undefined),
  starting?: ModelGatewayDeviceHostsEffect,
): Promise<T> {
  const announced =
    starting ?? (typeof hosts === 'function' ? undefined : hosts);
  const notify = (write: ModelGatewayDeviceWrite): void => {
    for (const listener of Array.from(deviceWriteListeners)) {
      try {
        listener(write);
      } catch {}
    }
  };
  const settle = (effect: ModelGatewayDeviceHostsEffect | undefined): void => {
    forgetDevice();
    if (effect === undefined && announced === undefined) return;
    notify({ phase: 'settled', effect, started: announced !== undefined });
  };
  if (announced !== undefined) notify({ phase: 'started', effect: announced });
  return Promise.resolve()
    .then(start)
    .then(
      (result) => {
        settle(typeof hosts === 'function' ? hosts(result) : hosts);
        return result;
      },
      (error: unknown) => {
        settle(hosts === undefined ? undefined : 'removes');
        throw error;
      },
    );
}

export function readModelGatewayCredentialStatusInDaemon(
  params: z.output<typeof ModelGatewayCredentialStatusParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<ModelGatewayCredentialStatusResult> {
  return custodyCall(
    'core.integration.modelGateway.credential.status',
    route,
    (client, options) =>
      client.query(
        'core.integration.modelGateway.credential.status',
        params,
        options,
      ),
  );
}

export function leaseModelGatewayCredentialInDaemon(
  params: z.output<typeof ModelGatewayCredentialLeaseParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
  accountBehind?: (result: ModelGatewayCredentialLeaseResult) => boolean,
): Promise<ModelGatewayCredentialLeaseResult> {
  return custodyCall(
    'core.integration.modelGateway.credential.lease',
    route,
    (client, options) =>
      client.query(
        'core.integration.modelGateway.credential.lease',
        params,
        options,
      ),
    false,
    accountBehind,
  );
}

export function listModelGatewayCredentialGatewayIdsInDaemon(
  params: z.output<typeof ModelGatewayCredentialGatewayIdsParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<z.output<typeof ModelGatewayCredentialGatewayIdsResultSchema>> {
  return custodyCall(
    'core.integration.modelGateway.credential.gatewayIds',
    route,
    (client, options) =>
      client.query(
        'core.integration.modelGateway.credential.gatewayIds',
        params,
        options,
      ),
  );
}

export async function readModelGatewayDeviceInDaemon(
  params: z.output<typeof ModelGatewayDeviceGetParamsSchema> = {},
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<ModelGatewayDeviceGetResult> {
  const key = params.accountId ?? '';
  const cached = eventsOpen ? deviceCache.get(key) : undefined;
  if (cached) return cached;
  const cacheable = eventsOpen;
  void openEvents(route);
  const generation = deviceGeneration;
  const result = await custodyCall(
    'core.integration.modelGateway.device.get',
    route,
    (client, options) =>
      client.query('core.integration.modelGateway.device.get', params, options),
  );
  if (cacheable && eventsOpen && generation === deviceGeneration)
    deviceCache.set(key, result);
  return result;
}

export function saveModelGatewayCredentialInDaemon(
  params: z.input<typeof CoreIntegrationModelGatewayCredentialSaveParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
  signal?: AbortSignal,
): Promise<ModelGatewayCredentialSaveResult> {
  const idempotencyKey = randomUUID();
  return writing(
    () =>
      custodyCall(
        SAVE,
        route,
        (client, options) =>
          client.instruction(SAVE, params, {
            signal: options.signal,
            metadata: { ...options.metadata, idempotencyKey },
          }),
        true,
        undefined,
        signal,
      ),
    (result) =>
      result.action === 'cleared'
        ? 'removes'
        : result.action === 'saved'
          ? 'stages'
          : undefined,
    params.apiKey.trim() ? undefined : 'removes',
  );
}

export function probeModelGatewayCredentialInDaemon(
  params: z.input<typeof ModelGatewayCredentialProbeParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
  signal?: AbortSignal,
): Promise<z.output<typeof ModelGatewayCredentialProbeResultSchema>> {
  signal?.throwIfAborted();
  return custodyCall(PROBE, route, (client, options) =>
    client.instruction(PROBE, params, {
      ...options,
      signal: signal
        ? AbortSignal.any([options.signal, signal])
        : options.signal,
    }),
  );
}

export function clearModelGatewayCredentialInDaemon(
  params: z.input<typeof ModelGatewayCredentialClearParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
  beforeSend?: () => Promise<void>,
): Promise<ModelGatewayCredentialClearResult> {
  const scoped = params.scope !== 'gateway';
  return writing(
    () =>
      custodyCall(
        'core.integration.modelGateway.credential.clear',
        route,
        (client, options) =>
          client.instruction(
            'core.integration.modelGateway.credential.clear',
            params,
            options,
          ),
        false,
        (result) => scoped && result.outcome === 'nothingToClear',
        undefined,
        scoped
          ? (beforeSend ?? ((): Promise<void> => Promise.resolve()))
          : undefined,
      ),
    params.scope === 'gateway' ? 'removes' : undefined,
  );
}

export function claimLegacyModelGatewayCredentialsInDaemon(
  params: z.input<typeof ModelGatewayCredentialClaimLegacyParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<z.output<typeof ModelGatewayCredentialClaimLegacyResultSchema>> {
  return custodyCall(
    'core.integration.modelGateway.credential.claimLegacy',
    route,
    (client, options) =>
      client.instruction(
        'core.integration.modelGateway.credential.claimLegacy',
        params,
        options,
      ),
  );
}

export function rejectModelGatewayCredentialInDaemon(
  params: z.input<typeof ModelGatewayCredentialRejectParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<ModelGatewayCredentialRejectResult> {
  return writing(() =>
    custodyCall(
      'core.integration.modelGateway.credential.reject',
      route,
      (client, options) =>
        client.instruction(
          'core.integration.modelGateway.credential.reject',
          params,
          options,
        ),
    ),
  );
}

export function adoptDeviceModelGatewayCredentialInDaemon(
  params: z.input<typeof ModelGatewayDeviceAdoptParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<ModelGatewayDeviceAdoptResult> {
  return writing(
    () =>
      custodyCall(
        'core.integration.modelGateway.device.adopt',
        route,
        (client, options) =>
          client.instruction(
            'core.integration.modelGateway.device.adopt',
            params,
            options,
          ),
      ),
    'removes',
  );
}

export function updateDeviceModelGatewayInDaemon(
  params: z.input<typeof ModelGatewayDeviceUpdateParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<z.output<typeof ModelGatewayDeviceUpdateResultSchema>> {
  return writing(
    () =>
      custodyCall(
        'core.integration.modelGateway.device.update',
        route,
        (client, options) =>
          client.instruction(
            'core.integration.modelGateway.device.update',
            params,
            options,
          ),
      ),
    'removes',
  );
}

export function clearDeviceModelGatewayInDaemon(
  params: z.input<typeof ModelGatewayDeviceClearParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<z.output<typeof ModelGatewayDeviceClearResultSchema>> {
  return writing(
    () =>
      custodyCall(
        'core.integration.modelGateway.device.clear',
        route,
        (client, options) =>
          client.instruction(
            'core.integration.modelGateway.device.clear',
            params,
            options,
          ),
      ),
    'removes',
  );
}

export function recordDeviceModelGatewayChoiceInDaemon(
  params: z.input<typeof ModelGatewayDeviceChoiceRecordParamsSchema>,
  route: ModelGatewayCustodyRoute = defaultRoute,
): Promise<z.output<typeof ModelGatewayDeviceChoiceRecordResultSchema>> {
  return writing(() =>
    custodyCall(
      'core.integration.modelGateway.device.choice.record',
      route,
      (client, options) =>
        client.instruction(
          'core.integration.modelGateway.device.choice.record',
          params,
          options,
        ),
    ),
  );
}

export function resetModelGatewayCustodyAccessForTests(): void {
  defaultRoute = {};
  eventsClose?.();
  eventsClose = null;
  eventsOpen = false;
  eventsOpening = null;
  if (reopenTimer !== null) clearTimeout(reopenTimer);
  reopenTimer = null;
  reopenAttempt = 0;
  changeListeners.clear();
  forgetDevice();
  unarySessions?.resetForTests();
  probingSessions?.resetForTests();
  eventsSessions?.resetForTests();
}
