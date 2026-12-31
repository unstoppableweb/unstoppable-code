import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';
import type { readCanopyCloudAccountWithStatus } from './canopy-cloud-account-store';
import { getSecretStoragePolicy } from './secure-storage-policy';
import { gatewayUrlFingerprint } from './model-gateway-stale-key-cleanup';

export class GatewayCredentialStorageUnavailableError extends Error {
  constructor(readonly secureStorageFailure?: SecureStorageFailure) {
    super('Secure storage unavailable');
    this.name = 'GatewayCredentialStorageUnavailableError';
  }
}

export class GatewayCredentialAuthorizationUnavailableError extends Error {
  constructor() {
    super('AI gateway authorization is unavailable');
  }
}

export class GatewayCredentialAccountChangedError extends Error {
  constructor(message: 'Gateway account changed') {
    super(message);
  }
}

type GatewayAccountEntry = NonNullable<
  Extract<
    Awaited<ReturnType<typeof readCanopyCloudAccountWithStatus>>,
    { status: 'ok' }
  >['entry']
>;

export type GatewayOwnerFields = Pick<
  GatewayAccountEntry,
  | 'account'
  | 'personalOrganizationId'
  | 'personalModelGateway'
  | 'personalModelGateways'
  | 'enforcedSettings'
  | 'organizationModelGatewayConfigs'
>;

interface OwnerGatewayPolicy {
  gatewayId?: string;
  baseUrl: string;
}

function ownerGatewayPolicies(
  entry: GatewayOwnerFields | null,
  organizationId: string,
): OwnerGatewayPolicy[] {
  if (!entry) return [];
  if (entry.personalOrganizationId === organizationId) {
    if (entry.personalModelGateways?.length) return entry.personalModelGateways;
    return entry.personalModelGateway ? [entry.personalModelGateway] : [];
  }
  return (
    entry.enforcedSettings
      ?.filter((org) => org.organizationId === organizationId)
      .flatMap((org) =>
        org.policies.flatMap((policy) =>
          policy.kind === 'model-gateway' ? [policy] : [],
        ),
      ) ?? []
  );
}

export function defaultModelGatewayId(
  entry: GatewayOwnerFields | null,
  organizationId: string,
): string | undefined {
  const config = entry?.organizationModelGatewayConfigs?.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  return (
    config?.gateways?.[0]?.gatewayId ??
    ownerGatewayPolicies(entry, organizationId)[0]?.gatewayId
  );
}

function defaultModelGatewayFingerprint(
  entry: GatewayOwnerFields | null,
  organizationId: string,
): string | undefined {
  const config = entry?.organizationModelGatewayConfigs?.find(
    (candidate) => candidate.organizationId === organizationId,
  );
  const listed = config?.gateways?.[0]?.baseUrlFingerprint;
  if (listed) return listed;
  const policy = ownerGatewayPolicies(entry, organizationId)[0];
  return policy
    ? (gatewayUrlFingerprint(policy.baseUrl) ?? undefined)
    : undefined;
}

export function legacyClaimDefaults(entry: GatewayOwnerFields | null): {
  organizationId: string;
  gatewayId: string;
  baseUrlFingerprint: string;
}[] {
  if (!entry) return [];
  const organizationIds = new Set<string>([
    ...(entry.personalOrganizationId ? [entry.personalOrganizationId] : []),
    ...(entry.organizationModelGatewayConfigs ?? []).map(
      (config) => config.organizationId,
    ),
    ...(entry.enforcedSettings ?? []).map((org) => org.organizationId),
  ]);
  return [...organizationIds].flatMap((organizationId) => {
    const gatewayId = defaultModelGatewayId(entry, organizationId);
    const baseUrlFingerprint = defaultModelGatewayFingerprint(
      entry,
      organizationId,
    );
    return gatewayId && baseUrlFingerprint
      ? [{ organizationId, gatewayId, baseUrlFingerprint }]
      : [];
  });
}

export function isModelGatewayCredentialStorageAvailable(): boolean {
  return getSecretStoragePolicy().isWriteAvailable();
}
