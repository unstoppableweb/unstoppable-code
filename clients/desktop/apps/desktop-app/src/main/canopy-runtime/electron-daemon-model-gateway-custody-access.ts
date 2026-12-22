import { randomUUID } from 'node:crypto';
import type { z } from 'zod';
import { CanopyClientError } from '@canopy/core-client';
import { hostPlatformOperatingSystem } from '@canopy/core-platform';
import {
  CanopyOperationError,
  type PlatformOperatingSystem,
} from '@canopy/core-runtime';
import {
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
import { MODEL_GATEWAY_OWNED_CUSTODY } from '../lib/model-gateway-owned-custody';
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

/*
 * CAN-10598 (G-2b): Electron main's access to core-daemon's AI gateway key
 * custody (`core.integration.modelGateway.*` and the keyed save). Inert
 * while `MODEL_GATEWAY_OWNED_CUSTODY` is off: every call refuses before it
 * sends. G-2c moves main's callers onto it.
 *
 * Unary calls ride the shared session and the change events the shared
 * events session, both through `createElectronDaemonRouteSessions` (bounded
 * acquisition, owner handover, lease recovery). The daemon owns its
 * fallbacks: nothing here reads or writes main's gateway files, and an
 * unreachable daemon is the typed `ModelGatewayCustodyUnavailableError`.
 *
 * Each typed refusal retries once, never a retry of a retry:
 * - `accountChanged`: wait for the cloud-account admission to settle, then
 *   send again. Admission is only a wait: `expectedAccountId` stays what the
 *   caller read from main's own account store.
 * - `notSeeded`: seed both families (the code names neither), then send
 *   again; a second answer is `ModelGatewayCustodyRepairError`.
 * - a save dispatched and then lost: send again with the same idempotency
 *   key, which joins or replays the daemon's answer.
 */

const CLIENT_ID = 'electron-main:model-gateway-custody';
const EVENTS_CLIENT_ID = 'electron-main:model-gateway-custody-events';
const EVENTS = 'core.integration.modelGateway.events';
/** Any custody operation stands for the stream: the module serves all or none. */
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
/** These send a key to the gateway: a 10 s probe, plus the custody's queue. */
const PROBING_OPERATIONS = [SAVE, PROBE] as const;
type CustodyOperation =
  | (typeof UNARY_OPERATIONS)[number]
  | (typeof PROBING_OPERATIONS)[number];
/**
 * Their replay could undo a later write, so the contract declares
 * outcome-unknown: a reply lost after dispatch is that, never resent.
 */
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
/** As `daemon-watch-route`'s: only a stream up this long resets the backoff. */
const EVENTS_STABLE_MS = 30_000;

const NOT_SEEDED = MODEL_GATEWAY_CUSTODY_ERROR_CODES.notSeeded;
const ACCOUNT_CHANGED_CODES: ReadonlySet<string> = new Set([
  MODEL_GATEWAY_CUSTODY_ERROR_CODES.accountChanged,
  // The keyed save's own code (CAN-8794).
  'core.integration.modelGatewayCredential.accountChanged',
]);
const SEEDED_FAMILIES = ['model-gateway', 'local-model-gateway'] as const;

/** Where core-daemon holds the AI gateway keys once the custody is on. */
export const DAEMON_MODEL_GATEWAY_CUSTODY_PLATFORMS: Readonly<
  Record<PlatformOperatingSystem, boolean>
> = { darwin: true, linux: true, win32: true };

/** No custody call reached the daemon's handler: an outage, a latch, a deadline. */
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

/**
 * The daemon still answered `notSeeded` after main seeded both families, so
 * main's legacy file can't be seeded now (locked secure storage, a newer
 * writer's file). It keeps the content-free code and is never resent here;
 * the person's next call seeds again, so unlocking storage repairs it.
 */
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

/** The custody is off: nothing is sent while main keeps its own stores. */
function notOwnedError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Background service does not hold AI gateway keys yet.',
    retry: { kind: 'never' },
  });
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
  /** Aborts when the session ends, and the events stream with it. */
  readonly signal?: AbortSignal;
}

interface CallOptions {
  readonly metadata: { readonly deadlineAt: string };
  readonly signal: AbortSignal;
}

/** Test seams; production uses main's shared route sessions. */
export interface ModelGatewayCustodyRoute {
  readonly client?: () => Promise<ModelGatewayCustodyClient>;
  readonly isLatched?: () => boolean;
  /** Defaults to `MODEL_GATEWAY_OWNED_CUSTODY`. */
  readonly ownedCustody?: boolean;
  /** Where both families are seeded from; defaults to main's credential route. */
  readonly credentialRoute?: Pick<typeof daemonCredentialRoute, 'seedFamily'>;
  /** Waits for the cloud-account admission; defaults to the account route's. */
  readonly admission?: () => Promise<void>;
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
    MODEL_GATEWAY_OWNED_CUSTODY &&
    platform !== null &&
    DAEMON_MODEL_GATEWAY_CUSTODY_PLATFORMS[platform]
  );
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
    // The daemon grants both to main's proven peer only.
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

/**
 * A keyed save lost after dispatch: the route's outage error, or the
 * client's own "abandoned, retry with the same key" answer.
 */
function lostAfterDispatch(error: unknown): boolean {
  return (
    error instanceof ModelGatewayCustodyUnavailableError ||
    ((error instanceof CanopyOperationError ||
      error instanceof CanopyClientError) &&
      error.payload.code === undefined &&
      error.payload.retry.kind === 'same_idempotency_key')
  );
}

/**
 * One send on the test seam or the route session, never retried here.
 * `onSession` receives the route session's client, for the admission wait.
 */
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
      // Daemon refusals keep their typed payload; anything else (host
      // setup, transport) is fixed text.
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
    // Host setup errors can carry native paths; callers get fixed text.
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
  // Each never throws; a family the daemon already holds answers at once.
  for (const family of SEEDED_FAMILIES) await credentials.seedFamily(family);
}

async function awaitAdmission(
  route: ModelGatewayCustodyRoute,
  client: ElectronDaemonClient | null,
): Promise<void> {
  if (route.admission) {
    await route.admission().catch(() => undefined);
    return;
  }
  const accounts = getDaemonDomainRoute<CloudAccountDaemonRoute>(
    DAEMON_DOMAIN_IDS.cloudAccount,
  );
  // Bounded by the account route's own admission timeout.
  if (accounts && client)
    await accounts.admissionIdentity(client).catch(() => undefined);
}

/**
 * One custody call with the typed retries above. `keyed` marks the save,
 * the one call resent after a lost reply, under the key `call` sends.
 */
async function custodyCall<T>(
  operation: CustodyOperation,
  route: ModelGatewayCustodyRoute,
  call: (client: ModelGatewayCustodyClient, options: CallOptions) => Promise<T>,
  keyed = false,
): Promise<T> {
  if (!(route.ownedCustody ?? MODEL_GATEWAY_OWNED_CUSTODY))
    throw notOwnedError();
  let session: ElectronDaemonClient | null = null;
  let admitted = false;
  let seeded = false;
  let replayed = false;
  for (;;) {
    let dispatched = false;
    try {
      return await sendOnce(
        operation,
        route,
        (client, options) => {
          dispatched = true;
          return call(client, options);
        },
        (client) => {
          session = client;
        },
      );
    } catch (error) {
      const code = errorCode(error);
      if (code !== undefined && ACCOUNT_CHANGED_CODES.has(code) && !admitted) {
        admitted = true;
        await awaitAdmission(route, session);
        continue;
      }
      if (code === NOT_SEEDED) {
        if (seeded) throw new ModelGatewayCustodyRepairError(error);
        seeded = true;
        await seedBothFamilies(route);
        continue;
      }
      if (keyed && dispatched && !replayed && lostAfterDispatch(error)) {
        replayed = true;
        continue;
      }
      throw error;
    }
  }
}

// ---------------------------------------------------------------------------
// The change events, their fan-out and the device cache.

/** Device reads answered while the events stream is open, by account. */
const deviceCache = new Map<string, ModelGatewayDeviceGetResult>();
/** Bumped on every device change, so a read that raced one isn't cached. */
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

/**
 * Every change reaches every listener (key rows, banners), and one
 * listener's throw stops no other. A device change, or an unknown one,
 * drops the device cache first.
 */
function fanOut(event: ModelGatewayCustodyEvent): void {
  if (event.family !== 'model-gateway') forgetDevice();
  for (const listener of Array.from(changeListeners)) {
    try {
      listener(event);
    } catch {
      // A listener never breaks the stream.
    }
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

/**
 * Opens the change events once; a failed open or an end reopens on a
 * backoff. While that reopen is pending, nothing (a read, a listener's
 * re-read) opens sooner.
 */
function openEvents(route: ModelGatewayCustodyRoute): Promise<void> {
  if (eventsOpen || reopenTimer !== null) return Promise.resolve();
  eventsOpening ??= (async (): Promise<void> => {
    try {
      if (!(route.ownedCustody ?? MODEL_GATEWAY_OWNED_CUSTODY)) return;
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
          // A stream the daemon accepts and ends at once keeps backing off.
          if (Date.now() - attachedAt >= EVENTS_STABLE_MS) reopenAttempt = 0;
          // Before the fan-out, so a listener's re-read waits for the backoff.
          scheduleReopen(route);
          // What changed while unsubscribed is unknown: everyone re-reads.
          fanOut({ family: null });
        }
        eventsOpen = true;
        eventsClose = detach;
        // Anything may have changed before this (re)attach: everyone re-reads.
        fanOut({ family: null });
        const unsubscribe = handle.onFrame((frame) => {
          if (!live) return;
          if (frame.kind === 'item') fanOut(frame.item);
          else ended();
        });
        // Subscribing drains buffered frames synchronously, an end included.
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

/**
 * Runs `listener` for each family a custody write committed to (`null`: any
 * may have changed, as each time the stream attaches or ends), so key rows
 * and banners re-read. Opens the events stream on first use; returns the
 * unsubscribe.
 */
export function subscribeModelGatewayCustodyChanges(
  listener: (event: ModelGatewayCustodyEvent) => void,
  route: ModelGatewayCustodyRoute = {},
): () => void {
  changeListeners.add(listener);
  void openEvents(route);
  return (): void => {
    changeListeners.delete(listener);
  };
}

/** A write may change what a device read answers, before its event lands. */
function writing<T>(work: Promise<T>): Promise<T> {
  return work.finally(forgetDevice);
}

// ---------------------------------------------------------------------------
// The custody calls. Census senders: every operation is dispatched below.

export function readModelGatewayCredentialStatusInDaemon(
  params: z.output<typeof ModelGatewayCredentialStatusParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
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

/** The key for a send: memory only, never logged, cached or relayed. */
export function leaseModelGatewayCredentialInDaemon(
  params: z.output<typeof ModelGatewayCredentialLeaseParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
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
  );
}

export function listModelGatewayCredentialGatewayIdsInDaemon(
  params: z.output<typeof ModelGatewayCredentialGatewayIdsParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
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

/**
 * The device gateway. While the change events are open, a read is cached
 * per account until a device change, a custody write or the stream's end.
 */
export async function readModelGatewayDeviceInDaemon(
  params: z.output<typeof ModelGatewayDeviceGetParamsSchema> = {},
  route: ModelGatewayCustodyRoute = {},
): Promise<ModelGatewayDeviceGetResult> {
  const key = params.accountId ?? '';
  const cached = eventsOpen ? deviceCache.get(key) : undefined;
  if (cached) return cached;
  // Cached only when the stream was open before the read was sent and saw
  // no device change since: a read sent before it opened may miss one.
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

/**
 * The keyed save (CAN-8794's result). One idempotency key for the save and
 * each resend, so a reply lost after dispatch replays the daemon's answer.
 */
export function saveModelGatewayCredentialInDaemon(
  params: z.input<typeof CoreIntegrationModelGatewayCredentialSaveParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
): Promise<ModelGatewayCredentialSaveResult> {
  const idempotencyKey = randomUUID();
  return writing(
    custodyCall(
      SAVE,
      route,
      (client, options) =>
        client.instruction(SAVE, params, {
          signal: options.signal,
          metadata: { ...options.metadata, idempotencyKey },
        }),
      true,
    ),
  );
}

/**
 * The Settings re-probe; stores nothing. `signal` abandons it, and the
 * client then cancels the daemon's probe before it sends the key.
 */
export function probeModelGatewayCredentialInDaemon(
  params: z.input<typeof ModelGatewayCredentialProbeParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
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
  route: ModelGatewayCustodyRoute = {},
): Promise<ModelGatewayCredentialClearResult> {
  return writing(
    custodyCall(
      'core.integration.modelGateway.credential.clear',
      route,
      (client, options) =>
        client.instruction(
          'core.integration.modelGateway.credential.clear',
          params,
          options,
        ),
    ),
  );
}

export function claimLegacyModelGatewayCredentialsInDaemon(
  params: z.input<typeof ModelGatewayCredentialClaimLegacyParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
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

/** A gateway 401 for the leased key; only that key version is marked. */
export function rejectModelGatewayCredentialInDaemon(
  params: z.input<typeof ModelGatewayCredentialRejectParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
): Promise<ModelGatewayCredentialRejectResult> {
  return writing(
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
  route: ModelGatewayCustodyRoute = {},
): Promise<ModelGatewayDeviceAdoptResult> {
  return writing(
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
  );
}

export function updateDeviceModelGatewayInDaemon(
  params: z.input<typeof ModelGatewayDeviceUpdateParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
): Promise<z.output<typeof ModelGatewayDeviceUpdateResultSchema>> {
  return writing(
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
  );
}

export function clearDeviceModelGatewayInDaemon(
  params: z.input<typeof ModelGatewayDeviceClearParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
): Promise<z.output<typeof ModelGatewayDeviceClearResultSchema>> {
  return writing(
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
  );
}

export function recordDeviceModelGatewayChoiceInDaemon(
  params: z.input<typeof ModelGatewayDeviceChoiceRecordParamsSchema>,
  route: ModelGatewayCustodyRoute = {},
): Promise<z.output<typeof ModelGatewayDeviceChoiceRecordResultSchema>> {
  return writing(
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
