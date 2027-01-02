import { createHash } from 'node:crypto';
import { CanopyClientError } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import {
  MODEL_GATEWAY_CUSTODY_ERROR_CODES,
  MODEL_GATEWAY_OUTSIDE_ACCOUNT_POLICY_CODE,
  ModelGatewayCredentialStatusParamsSchema,
  ModelGatewayDevicePatchSchema,
  type ModelGatewayCredentialLeaseResult,
} from '@canopy/protocol/canopy-core';
import { normalizeUuid } from '@canopy/protocol/workspace-owner';
import {
  modelGatewayLeaseAdmits,
  modelGatewayLeaseSelection,
  resolveModelGatewayCredentialOwner,
  type ModelGatewayOwnerFields,
} from '@canopy/core-runtime/node/vault';
import { accountUsesDeviceModelGateway } from '@canopy/desktop-shared/lib/org-model-gateway';
import {
  readCanopyCloudAccountWithStatus,
  type CanopyCloudAccountEntry,
} from '../lib/canopy-cloud-account-store';
import {
  LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
  LocalModelGatewayError,
} from '../lib/local-model-gateway-store';
import { getSecureStorageFailure } from '../lib/secure-storage-policy';
import {
  GatewayCredentialAccountChangedError,
  GatewayCredentialAuthorizationUnavailableError,
  GatewayCredentialStorageUnavailableError,
} from '../lib/model-gateway-credential-store';
import {
  ModelGatewayCustodyAccountPendingError,
  leaseModelGatewayCredentialInDaemon,
  readModelGatewayCredentialStatusInDaemon,
  readModelGatewayDeviceInDaemon,
  rejectModelGatewayCredentialInDaemon,
  subscribeModelGatewayCustodyChanges,
  subscribeModelGatewayDeviceWrites,
  updateDeviceModelGatewayInDaemon,
} from './electron-daemon-model-gateway-custody-access';

export type ModelGatewayRejectionIdentity = Extract<
  ModelGatewayCredentialLeaseResult,
  { status: 'available' }
>['rejection'];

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

export async function withLegacyGatewayErrors<T>(
  call: () => Promise<T>,
): Promise<T> {
  try {
    return await call();
  } catch (error) {
    throw legacyModelGatewayCustodyError(error);
  }
}

export async function modelGatewayCustodyAccount(
  organizationId: string,
): Promise<{ expectedAccountId: string | null }> {
  const { expectedAccountId } = await readCustodyAccount(organizationId);
  return { expectedAccountId };
}

async function readCustodyAccount(organizationId: string): Promise<{
  expectedAccountId: string | null;
  entry: CanopyCloudAccountEntry | null;
}> {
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
  return {
    expectedAccountId: read.entry?.account?.id.trim() || null,
    entry: read.entry,
  };
}

async function modelGatewayCustodyReadAccount(
  organizationId: string,
): Promise<Awaited<ReturnType<typeof readCustodyAccount>> | null> {
  try {
    return await readCustodyAccount(organizationId);
  } catch (error) {
    if (error instanceof GatewayCredentialAuthorizationUnavailableError)
      return null;
    throw error;
  }
}

function leaseOwnerFields(
  entry: CanopyCloudAccountEntry | null,
): ModelGatewayOwnerFields | null {
  if (!entry) return null;
  return {
    accountId: entry.account?.id ?? null,
    capabilities: entry.capabilities,
    personalOrganizationId: entry.personalOrganizationId ?? null,
    organizations: entry.organizations ?? [],
    enforcedSettings: entry.enforcedSettings ?? [],
    ...(entry.personalModelGateway && {
      personalModelGateway: entry.personalModelGateway,
    }),
    ...(entry.personalModelGateways && {
      personalModelGateways: entry.personalModelGateways,
    }),
    ...(entry.personalModelGatewayConfig && {
      personalModelGatewayConfig: entry.personalModelGatewayConfig,
    }),
    ...(entry.organizationModelGatewayConfigs && {
      organizationModelGatewayConfigs: entry.organizationModelGatewayConfigs,
    }),
  };
}

export async function authorizeModelGatewayCustodySave(
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): Promise<{ authorizedAccountId: string; expectedAccountId: string | null }> {
  const { entry, expectedAccountId } = await readCustodyAccount(organizationId);
  const normalized = normalizeUuid(organizationId);
  const named =
    normalized !== null &&
    (normalizeUuid(entry?.personalOrganizationId) === normalized ||
      (entry?.organizations ?? []).some(
        (organization) => normalizeUuid(organization.id) === normalized,
      ));
  if (
    !named &&
    accountUsesDeviceModelGateway(entry) &&
    (await isModelGatewayDeviceOrganizationId(organizationId))
  )
    return {
      authorizedAccountId: LOCAL_MODEL_GATEWAY_ACCOUNT_ID,
      expectedAccountId,
    };
  const owner = resolveModelGatewayCredentialOwner(
    leaseOwnerFields(entry),
    organizationId,
    baseUrl,
    gatewayId,
  );
  if (!owner) throw new GatewayCredentialAuthorizationUnavailableError();
  return { authorizedAccountId: owner.accountId, expectedAccountId };
}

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

export async function readModelGatewayCustodyStatus(
  organizationId: string,
  baseUrl?: string,
  gatewayId?: string,
): ReturnType<typeof readModelGatewayCredentialStatusInDaemon> {
  const account = await modelGatewayCustodyReadAccount(organizationId);
  if (
    !account ||
    !ModelGatewayCredentialStatusParamsSchema.shape.organizationId.safeParse(
      organizationId,
    ).success
  )
    return {
      hasKey: false,
      maskedSuffix: null,
      baseUrlAtSave: '',
      keyForOtherUrl: false,
    };
  return withLegacyGatewayErrors(() =>
    readModelGatewayCredentialStatusInDaemon({
      expectedAccountId: account.expectedAccountId,
      organizationId,
      ...(gatewayId !== undefined && { gatewayId }),
      ...(baseUrl !== undefined && { baseUrl: baseUrl.trim() }),
    }),
  );
}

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

export async function leaseModelGatewayCredential(
  organizationId: string,
  baseUrl: string,
  gatewayId?: string,
): Promise<LeasedModelGatewayCredential | null> {
  const account = await modelGatewayCustodyReadAccount(organizationId);
  if (!account) return null;
  const request = {
    organizationId,
    ...(gatewayId !== undefined && { gatewayId }),
  };
  let lease: ModelGatewayCredentialLeaseResult;
  try {
    lease = await withLegacyGatewayErrors(() =>
      leaseModelGatewayCredentialInDaemon(
        { expectedAccountId: account.expectedAccountId, ...request, baseUrl },
        undefined,
        (result) =>
          result.status === 'missing' &&
          modelGatewayLeaseSelection(
            leaseOwnerFields(account.entry),
            request,
          ) !== null,
      ),
    );
  } catch (error) {
    if (error instanceof ModelGatewayCustodyAccountPendingError) return null;
    throw error;
  }
  if (lease.status !== 'available') return null;
  const current = await modelGatewayCustodyReadAccount(organizationId);
  if (
    current?.expectedAccountId !== account.expectedAccountId ||
    !modelGatewayLeaseAdmits(
      leaseOwnerFields(account.entry),
      request,
      lease.rejection,
    ) ||
    !modelGatewayLeaseAdmits(
      leaseOwnerFields(current.entry),
      request,
      lease.rejection,
    )
  )
    return null;
  return {
    token: lease.value,
    credentialVersion: lease.credentialVersion,
    rejection: lease.rejection,
  };
}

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

export function createModelGatewayLeaseLedger(limit = 8): {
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

let deviceHosts: readonly string[] = [];
let deviceConfiguredHost: string | null = null;

function hostOf(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).hostname;
  } catch {
    return null;
  }
}
let deviceHostsWatch: (() => void) | null = null;
let deviceWritesWatch: (() => void) | null = null;
let deviceHostsGeneration = 0;
let deviceHostsStale = false;
let deviceHostsRereads = 0;
let deviceHostsWrites = 0;
let deviceHostsRereadAt = 0;
const DEVICE_HOSTS_REREAD_MS = 5_000;

export async function readModelGatewayDeviceSnapshot(
  accountId?: string,
): ReturnType<typeof readModelGatewayDeviceInDaemon> {
  const generation = deviceHostsGeneration;
  const device = await withLegacyGatewayErrors(() =>
    readModelGatewayDeviceInDaemon(
      accountId === undefined ? {} : { accountId },
    ),
  );
  if (generation === deviceHostsGeneration && deviceHostsWrites === 0) {
    deviceHosts = device.endpointHosts;
    deviceConfiguredHost = hostOf(device.gateway?.baseUrl);
    deviceHostsStale = false;
  }
  return device;
}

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
    deviceHostsRereads = Math.max(0, deviceHostsRereads - 1);
  }
}

function watchDeviceHosts(): void {
  deviceHostsWatch ??= subscribeModelGatewayCustodyChanges((event) => {
    if (event.family === 'model-gateway') return;
    deviceHostsGeneration += 1;
    deviceHosts = [];
    void rereadDeviceHosts();
  });
  deviceWritesWatch ??= subscribeModelGatewayDeviceWrites((write) => {
    deviceHostsGeneration += 1;
    if (write.phase === 'started') deviceHostsWrites += 1;
    else if (write.started)
      deviceHostsWrites = Math.max(0, deviceHostsWrites - 1);
    if (write.effect !== undefined)
      deviceHosts =
        write.effect === 'removes'
          ? []
          : deviceHosts.filter((host) => host === deviceConfiguredHost);
    if (write.phase === 'settled') void rereadDeviceHosts();
  });
}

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

export async function primeModelGatewayDeviceHosts(): Promise<void> {
  watchDeviceHosts();
  await rereadDeviceHosts();
}

export async function isModelGatewayDeviceOrganizationId(
  organizationId: string | null | undefined,
): Promise<boolean> {
  const normalized = normalizeUuid(organizationId);
  return (
    normalized !== null &&
    normalized === (await readModelGatewayDeviceSnapshot()).organizationId
  );
}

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
      } catch {}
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

function trimDeviceDisplayName(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null) return raw;
  const displayName: unknown = Reflect.get(raw, 'displayName');
  return typeof displayName === 'string'
    ? { ...raw, displayName: displayName.trim() }
    : raw;
}

export async function updateModelGatewayDevice(
  raw: unknown,
): Promise<
  Awaited<ReturnType<typeof updateDeviceModelGatewayInDaemon>>['gateway']
> {
  const patch = ModelGatewayDevicePatchSchema.safeParse(
    trimDeviceDisplayName(raw),
  );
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
  deviceWritesWatch?.();
  deviceWritesWatch = null;
  deviceHosts = [];
  deviceConfiguredHost = null;
  deviceHostsGeneration += 1;
  deviceHostsStale = false;
  deviceHostsRereads = 0;
  deviceHostsWrites = 0;
  deviceHostsRereadAt = 0;
}
