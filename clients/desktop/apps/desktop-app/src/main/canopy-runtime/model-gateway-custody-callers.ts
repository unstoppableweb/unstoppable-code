import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import {
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
  ModelGatewayDevicePatchSchema,
  type ModelGatewayCredentialLeaseResult,
} from '@canopy/protocol/canopy-core';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import { readCanopyCloudAccountWithStatus } from '../lib/canopy-cloud-account-store';
import { LocalModelGatewayError } from '../lib/local-model-gateway-store';
import { getSecureStorageFailure } from '../lib/secure-storage-policy';
import {
  GatewayCredentialAccountChangedError,
  GatewayCredentialAuthorizationUnavailableError,
  GatewayCredentialStorageUnavailableError,
} from '../lib/model-gateway-credential-store';
import {
  leaseModelGatewayCredentialInDaemon,
  readModelGatewayCredentialStatusInDaemon,
  readModelGatewayDeviceInDaemon,
  rejectModelGatewayCredentialInDaemon,
  subscribeModelGatewayCustodyChanges,
  updateDeviceModelGatewayInDaemon,
} from './electron-daemon-model-gateway-custody-access';

/*
 * CAN-10598 (G-2c): what main's gateway key callers share once they reach
 * the daemon's custody (`MODEL_GATEWAY_OWNED_CUSTODY` on): the account they
 * act for, the custody's refusals as main's own error classes (so each
 * caller's existing mapping holds), and the reads every reader needs. Inert
 * while the const is off: no caller reaches it.
 */

export type ModelGatewayRejectionIdentity = Extract<
  ModelGatewayCredentialLeaseResult,
  { status: 'available' }
>['rejection'];

/** The daemon's storage refusal, as main's secure-storage classification reads it. */
const CUSTODY_STORAGE_FAILURE: SecureStorageFailure = {
  version: 1,
  code: 'SECURE_STORAGE_READ_UNAVAILABLE',
  operation: 'read',
  state: 'unknown',
  backend: null,
  retryable: true,
};

const C = MODEL_GATEWAY_CUSTODY_ERROR_CODES;
const STORAGE_CODES: ReadonlySet<string> = new Set([
  C.storageUnavailable,
  'core.integration.modelGatewayCredential.storageUnavailable',
]);
const ACCOUNT_CHANGED_CODES: ReadonlySet<string> = new Set([
  C.accountChanged,
  'core.integration.modelGatewayCredential.accountChanged',
]);

export function modelGatewayCustodyErrorCode(
  error: unknown,
): string | undefined {
  return error instanceof CanopyOperationError ||
    error instanceof CanopyClientError
    ? error.payload.code
    : undefined;
}

/**
 * Main's legacy error for a custody refusal: storage, policy and account
 * changes become the store's classes; anything else (an outage, `notServed`,
 * the repair error, outcome-unknown) stays the typed error it is.
 */
export function legacyModelGatewayCustodyError(error: unknown): unknown {
  const code = modelGatewayCustodyErrorCode(error);
  if (code === undefined) return error;
  if (STORAGE_CODES.has(code))
    return new GatewayCredentialStorageUnavailableError(
      CUSTODY_STORAGE_FAILURE,
    );
  if (code === MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE)
    return new GatewayCredentialAuthorizationUnavailableError();
  if (ACCOUNT_CHANGED_CODES.has(code))
    return new GatewayCredentialAccountChangedError('Gateway account changed');
  return error;
}

/** Runs a custody call and rethrows its refusal as main's legacy error. */
export async function withLegacyGatewayErrors<T>(
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw legacyModelGatewayCustodyError(error);
  }
}

/**
 * The account main acts for, from its own account store (never admission):
 * its id, or null signed out. Unreadable, nothing is sent: the daemon skips
 * its account fence without one, so it would act for its cached owner. The
 * error is the legacy store's for `organizationId`, so each caller's mapping
 * holds: unavailable storage, the device gateway refused (as legacy's device
 * target refuses it), or the read's own error.
 */
export async function modelGatewayCustodyAccount(
  organizationId: string,
): Promise<{ expectedAccountId: string | null }> {
  const read = await readCanopyCloudAccountWithStatus();
  if (read.status !== 'ok') {
    const failure =
      read.status === 'unavailable'
        ? read.secureStorageFailure
        : getSecureStorageFailure(read.error);
    if (failure) throw new GatewayCredentialStorageUnavailableError(failure);
    if (await isModelGatewayDeviceOrganizationId(organizationId))
      throw new GatewayCredentialAuthorizationUnavailableError();
    throw read.error;
  }
  return { expectedAccountId: read.entry?.account?.id.trim() || null };
}

/** A read's account, or null where legacy refuses the device gateway: no key. */
async function modelGatewayCustodyReadAccount(
  organizationId: string,
): Promise<{ expectedAccountId: string | null } | null> {
  try {
    return await modelGatewayCustodyAccount(organizationId);
  } catch (error) {
    if (error instanceof GatewayCredentialAuthorizationUnavailableError)
      return null;
    throw error;
  }
}

/** Main's connection observation hash: never the key, a one-way hash of it. */
export function modelGatewayConnectionFingerprint(
  baseUrl: string,
  apiKey: string,
): string | null {
  return apiKey
    ? createHash('sha256')
        .update(JSON.stringify([baseUrl, apiKey]))
        .digest('hex')
    : null;
}

/** The key's status: never the key. A refusal is main's legacy error. */
export async function readModelGatewayCustodyStatus(
  organizationId: string,
  baseUrl?: string,
  gatewayId?: string,
): ReturnType<typeof readModelGatewayCredentialStatusInDaemon> {
  const account = await modelGatewayCustodyReadAccount(organizationId);
  if (!account)
    return {
      hasKey: false,
      maskedSuffix: null,
      baseUrlAtSave: '',
      keyForOtherUrl: false,
    };
  return withLegacyGatewayErrors(() =>
    readModelGatewayCredentialStatusInDaemon({
      ...account,
      organizationId,
      ...(gatewayId !== undefined && { gatewayId }),
      ...(baseUrl !== undefined && { baseUrl }),
    }),
  );
}

/**
 * `hasUsableModelGatewayCredential` over the custody: a non-blank key saved
 * for `baseUrl`, or for the URL the account routes the gateway at.
 */
export async function hasUsableModelGatewayCredentialInCustody(
  organizationId: string,
  baseUrl?: string,
  gatewayId?: string,
): Promise<boolean> {
  return (
    await readModelGatewayCustodyStatus(organizationId, baseUrl, gatewayId)
  ).hasKey;
}

export interface LeasedModelGatewayCredential {
  readonly token: string;
  readonly credentialVersion: string;
  readonly rejection: ModelGatewayRejectionIdentity;
}

/**
 * One request's key (q-10 a): leased for each send, held in memory only, and
 * never cached here. Null when the custody holds no usable key for this URL.
 */
export async function leaseModelGatewayCredential(
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): Promise<LeasedModelGatewayCredential | null> {
  const account = await modelGatewayCustodyReadAccount(organizationId);
  if (!account) return null;
  const lease = await withLegacyGatewayErrors(() =>
    leaseModelGatewayCredentialInDaemon({
      ...account,
      organizationId,
      ...(gatewayId !== undefined && { gatewayId }),
      baseUrl,
    }),
  );
  if (lease.status !== 'available') return null;
  // Main's account moves before the daemon's catches up: a key leased for
  // the account main has since left (switched or signed out) is dropped.
  const current = await modelGatewayCustodyReadAccount(organizationId);
  if (current?.expectedAccountId !== account.expectedAccountId) return null;
  return {
    token: lease.value,
    credentialVersion: lease.credentialVersion,
    rejection: lease.rejection,
  };
}

/**
 * Records a gateway 401 against the exact key a lease handed out. True when
 * the custody marked it, so key rows and banners re-read.
 */
export async function rejectLeasedModelGatewayCredential(
  rejection: ModelGatewayRejectionIdentity,
  status: number,
): Promise<boolean> {
  const result = await rejectModelGatewayCredentialInDaemon({
    rejection,
    status,
  });
  return result.outcome === 'recorded';
}

/**
 * The rejection identities of recent leases, each under a reference the
 * request carries as its credential version and hands back with its 401, so
 * the 401 rejects the key that request sent and nothing else. The reference
 * digests the whole identity: two gateways' keys saved at the same time
 * (imported keys keep their times) never share one. Bounded: the oldest is
 * forgotten first.
 */
export function createModelGatewayLeaseLedger(limit = 8): {
  /** The lease's reference, its rejection identity remembered under it. */
  remember(lease: LeasedModelGatewayCredential): string;
  identityFor(
    organizationId: string,
    reference: string | undefined,
  ): ModelGatewayRejectionIdentity | undefined;
} {
  const identities = new Map<string, ModelGatewayRejectionIdentity>();
  return {
    remember({ rejection }) {
      const reference = `lease:${createHash('sha256')
        .update(
          JSON.stringify([
            rejection.accountId,
            rejection.organizationId.toLowerCase(),
            rejection.gatewayId,
            rejection.endpoint,
            rejection.credentialVersion,
          ]),
        )
        .digest('hex')
        .slice(0, 32)}`;
      identities.delete(reference);
      identities.set(reference, rejection);
      for (const oldest of identities.keys()) {
        if (identities.size <= limit) break;
        identities.delete(oldest);
      }
      return reference;
    },
    identityFor: (organizationId, reference) => {
      const identity =
        reference === undefined ? undefined : identities.get(reference);
      return identity?.organizationId.toLowerCase() ===
        organizationId.toLowerCase()
        ? identity
        : undefined;
    },
  };
}

/** The device gateway's hosts from the custody's last device read (egress). */
let deviceHosts: readonly string[] = [];
let deviceHostsWatch: (() => void) | null = null;
/** Bumped by each device change reported: a read begun before it fills nothing. */
let deviceHostsGeneration = 0;
/** No read since the last reported change succeeded: a lookup reads again. */
let deviceHostsStale = false;
/** Re-reads in flight: a change's re-read may overlap a lookup's. */
let deviceHostsRereads = 0;
let deviceHostsRereadAt = 0;
/** 5 s: a lookup re-reads at most this often while the daemon can't answer. */
const DEVICE_HOSTS_REREAD_MS = 5_000;

/**
 * The device gateway as the custody holds it; each read refreshes the host
 * cache the egress guard answers from, unless a device change was reported
 * after it began. A refusal is main's legacy error.
 */
export async function readModelGatewayDeviceSnapshot(
  accountId?: string,
): ReturnType<typeof readModelGatewayDeviceInDaemon> {
  const generation = deviceHostsGeneration;
  const device = await withLegacyGatewayErrors(() =>
    readModelGatewayDeviceInDaemon(
      accountId === undefined ? {} : { accountId },
    ),
  );
  if (generation === deviceHostsGeneration) {
    deviceHosts = device.endpointHosts;
    deviceHostsStale = false;
  }
  return device;
}

/**
 * Re-reads the device hosts. While it reads, the hosts before it stay
 * allowed, as legacy's in-memory store never refused a configured host; a
 * failed re-read clears them, so a host a change removed never stays allowed
 * on a read that couldn't say.
 */
async function rereadDeviceHosts(): Promise<void> {
  const generation = deviceHostsGeneration;
  deviceHostsRereads += 1;
  deviceHostsRereadAt = Date.now();
  try {
    await readModelGatewayDeviceSnapshot();
  } catch {
    if (generation === deviceHostsGeneration) {
      deviceHosts = [];
      deviceHostsStale = true;
    }
  } finally {
    // Never below none: a test reset may have zeroed it mid-read.
    deviceHostsRereads = Math.max(0, deviceHostsRereads - 1);
  }
}

/** Re-reads the device hosts after every device change the custody announces. */
function watchDeviceHosts(): void {
  deviceHostsWatch ??= subscribeModelGatewayCustodyChanges((event) => {
    if (event.family === 'model-gateway') return;
    deviceHostsGeneration += 1;
    void rereadDeviceHosts();
  });
}

/**
 * The egress guard's synchronous device host source: the last device read.
 * After a failed re-read it answers none and starts another, at most every
 * 5 seconds; an unreadable read no change preceded keeps the hosts before it.
 */
export function getCachedModelGatewayDeviceHosts(): string[] {
  watchDeviceHosts();
  if (
    deviceHostsStale &&
    deviceHostsRereads === 0 &&
    Date.now() - deviceHostsRereadAt >= DEVICE_HOSTS_REREAD_MS
  )
    void rereadDeviceHosts();
  return [...deviceHosts];
}

/**
 * Fills the egress guard's device hosts at startup, watching first: a change
 * after this read must not wait for the guard's first lookup to be seen.
 */
export async function primeModelGatewayDeviceHosts(): Promise<void> {
  watchDeviceHosts();
  await rereadDeviceHosts();
}

/** `isLocalModelGatewayOrganizationId` over the custody's device read. */
export async function isModelGatewayDeviceOrganizationId(
  organizationId: string | null | undefined,
): Promise<boolean> {
  const normalized = normalizeUuid(organizationId);
  return (
    normalized !== null &&
    normalized === (await readModelGatewayDeviceSnapshot()).organizationId
  );
}

/**
 * Whether a gateway route's organization is the device gateway's. An
 * unreadable device family never stops a route the signed-in account names
 * (its Personal organization or a membership): that one is hosted.
 */
export async function isModelGatewayDeviceRoute(
  organizationId: string | null | undefined,
): Promise<boolean> {
  try {
    return await isModelGatewayDeviceOrganizationId(organizationId);
  } catch (error) {
    const normalized = normalizeUuid(organizationId);
    const read = await readCanopyCloudAccountWithStatus().catch(() => null);
    const entry = read?.status === 'ok' ? read.entry : null;
    if (
      normalized !== null &&
      (normalizeUuid(entry?.personalOrganizationId) === normalized ||
        (entry?.organizations ?? []).some(
          (organization) => normalizeUuid(organization.id) === normalized,
        ))
    )
      return false;
    throw error;
  }
}

type DeviceGateway = Awaited<
  ReturnType<typeof readModelGatewayDeviceInDaemon>
>['gateway'];

/**
 * `subscribeLocalModelGatewayChanges` over the custody: the device gateway
 * re-read after each change the custody announces (or may have missed). An
 * unreadable re-read reports none, as a removed gateway, so a route bound to
 * it ends instead of outliving a change it can't see.
 */
export function subscribeModelGatewayDeviceChanges(
  listener: (gateway: DeviceGateway) => void,
): () => void {
  let live = true;
  const unsubscribe = subscribeModelGatewayCustodyChanges((event) => {
    if (event.family === 'model-gateway') return;
    void readModelGatewayDeviceSnapshot().then(
      (device) => {
        if (live) listener(device.gateway);
      },
      () => {
        if (live) listener(null);
      },
    );
  });
  return (): void => {
    live = false;
    unsubscribe();
  };
}

/**
 * Each organization whose key rows and banners a custody change may affect,
 * for every change the custody announces or may have missed (an attach or
 * an end): a write whose reply was lost included, which no success path
 * reports. The events name only a family: an account change is each
 * organization main's account names, a device change the device gateway's.
 * A burst coalesces: one pass reads at a time, and the events during it run
 * one more pass, so the reads stay bounded however many writes land.
 * `afterAccountPass` runs at the end of each pass an account change began,
 * inside it, so it coalesces with the reads.
 */
export function subscribeModelGatewayCustodyKeyChanges(
  publish: (organizationId: string) => void,
  afterAccountPass?: () => Promise<void>,
): () => void {
  let live = true;
  let running = false;
  const pending = { account: false, device: false };
  const publishPass = async (
    account: boolean,
    device: boolean,
  ): Promise<void> => {
    const organizations = new Set<string>();
    if (account) {
      const read = await readCanopyCloudAccountWithStatus().catch(() => null);
      const entry = read?.status === 'ok' ? read.entry : null;
      for (const id of [
        entry?.personalOrganizationId,
        ...(entry?.organizationModelGatewayConfigs ?? []).map(
          (config) => config.organizationId,
        ),
        ...(entry?.enforcedSettings ?? []).map((org) => org.organizationId),
      ])
        if (id) organizations.add(id);
    }
    if (device) {
      const read = await readModelGatewayDeviceSnapshot().catch(() => null);
      if (read) organizations.add(read.organizationId);
    }
    if (!live) return;
    for (const organizationId of organizations) {
      try {
        publish(organizationId);
      } catch {
        // One failed push stops no other organization's refresh.
      }
    }
    if (account) await afterAccountPass?.().catch(() => undefined);
  };
  const pass = async (): Promise<void> => {
    running = true;
    try {
      while (live && (pending.account || pending.device)) {
        const { account, device } = pending;
        pending.account = false;
        pending.device = false;
        await publishPass(account, device);
      }
    } finally {
      running = false;
    }
  };
  const unsubscribe = subscribeModelGatewayCustodyChanges((event) => {
    if (event.family !== 'local-model-gateway') pending.account = true;
    if (event.family !== 'model-gateway') pending.device = true;
    if (!running) void pass();
  });
  return (): void => {
    live = false;
    unsubscribe();
  };
}

/**
 * `updateLocalModelGateway` over the custody: the wire patch, validated
 * here as the legacy update validates it, and the custody's config
 * refusals as main's `LocalModelGatewayError`. The custody can't tell a
 * stale scope from a stale revision; both reload the same way.
 */
export async function updateModelGatewayDevice(
  raw: unknown,
): Promise<
  Awaited<ReturnType<typeof updateDeviceModelGatewayInDaemon>>['gateway']
> {
  const patch = ModelGatewayDevicePatchSchema.safeParse(raw);
  if (!patch.success) throw new LocalModelGatewayError('invalid');
  try {
    return (await updateDeviceModelGatewayInDaemon({ patch: patch.data }))
      .gateway;
  } catch (error) {
    const code = modelGatewayCustodyErrorCode(error);
    if (code === C.invalidConfig) throw new LocalModelGatewayError('invalid');
    if (code === C.staleConfig)
      throw new LocalModelGatewayError('stale_revision');
    throw legacyModelGatewayCustodyError(error);
  }
}

export function resetModelGatewayCustodyCallersForTests(): void {
  deviceHostsWatch?.();
  deviceHostsWatch = null;
  deviceHosts = [];
  deviceHostsGeneration += 1;
  deviceHostsStale = false;
  deviceHostsRereads = 0;
  deviceHostsRereadAt = 0;
}
