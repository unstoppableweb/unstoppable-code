import { createHash } from 'node:crypto';
import {
  CLOUD_ACCOUNT_ENTRY_MAX_BYTES,
  CloudAccountEntryJsonSchema,
} from '@canopy/protocol/canopy-core';
export { CLOUD_ACCOUNT_ENTRY_MAX_BYTES } from '@canopy/protocol/canopy-core';
import type {
  CanopyOrgBillingState,
  CanopyOrgEnforcedSettings,
} from '@canopy/protocol/canopy-server';
import { normalizeOrgBillingStates } from '@canopy/protocol/canopy-server/org-billing-state-parsing';
import {
  cloudModelPolicySnapshotUnavailable,
  normalizeOrgEnforcedSettingsWithStatus,
} from '@canopy/protocol/canopy-server/org-enforced-parsing';
import {
  readOrganizationLossState,
  type OrganizationLossState,
  type StoredOrganizationLossRecord,
} from './organization-loss';

export { cloudModelPolicySnapshotUnavailable } from '@canopy/protocol/canopy-server/org-enforced-parsing';

export type CloudAccountEntryJson = Readonly<Record<string, unknown>>;

export type CloudAccountAuthMode = 'oauth' | 'api_key' | 'guest';
export type CloudAccountCredentialSource = 'oauth_desktop' | 'manual' | 'guest';

export interface CloudAccountRecord {
  readonly entry: CloudAccountEntryJson;
  readonly apiKey: string;
  readonly authMode: CloudAccountAuthMode;
  readonly credentialSource: CloudAccountCredentialSource;
  readonly serverApiKeyId: string | null;
  readonly accountId: string | null;
  readonly organizationAccessLossState: OrganizationLossState<StoredOrganizationLossRecord> | null;
  readonly personalOrganizationId: string | null;
  readonly organizationIds: readonly string[];
  readonly enforcedSettings: readonly CanopyOrgEnforcedSettings[];
  readonly modelPolicyEnforcementUnavailable: boolean;
  readonly modelGatewayEnforcementUnavailable: boolean;
  readonly orgBillingStates: readonly CanopyOrgBillingState[];
  readonly createdAt: string;
  readonly updatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

function trimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function credentialSourceOf(value: unknown): CloudAccountCredentialSource {
  return value === 'oauth_desktop' || value === 'guest' ? value : 'manual';
}

function authModeOf(
  value: unknown,
  source: CloudAccountCredentialSource,
): CloudAccountAuthMode {
  if (source === 'oauth_desktop') return 'oauth';
  return value === 'oauth' || value === 'guest' ? value : 'api_key';
}

export function cloudAccountIdOf(account: unknown): string | null {
  return isRecord(account) &&
    typeof account.id === 'string' &&
    typeof account.name === 'string' &&
    typeof account.email === 'string' &&
    (account.role === 'VIEWER' ||
      account.role === 'DEVELOPER' ||
      account.role === 'ADMIN')
    ? trimmed(account.id)
    : null;
}

export function readCloudAccountRecord(
  value: unknown,
): CloudAccountRecord | null {
  if (!isRecord(value)) return null;
  let json: string;
  try {
    json = JSON.stringify(value);
  } catch {
    return null;
  }
  if (Buffer.byteLength(json, 'utf8') > CLOUD_ACCOUNT_ENTRY_MAX_BYTES)
    return null;
  const entry: unknown = JSON.parse(json);
  if (!CloudAccountEntryJsonSchema.safeParse(entry).success) return null;
  if (
    !isRecord(entry) ||
    typeof entry.apiKey !== 'string' ||
    typeof entry.createdAt !== 'string' ||
    typeof entry.updatedAt !== 'string'
  )
    return null;
  const credentialSource = credentialSourceOf(entry.credentialSource);
  const organizations = Array.isArray(entry.organizations)
    ? entry.organizations.flatMap((organization: unknown) => {
        const id = isRecord(organization) ? trimmed(organization.id) : null;
        return id ? [id.toLowerCase()] : [];
      })
    : [];
  const enforcement = normalizeOrgEnforcedSettingsWithStatus(
    entry.enforcedSettings,
  );
  const accountId = cloudAccountIdOf(entry.account);
  const loss = readOrganizationLossState(
    entry.organizationAccessLossState,
    accountId,
  );
  if (loss.kind === 'malformed') return null;
  return deepFreeze({
    entry,
    apiKey: entry.apiKey,
    authMode: authModeOf(entry.authMode, credentialSource),
    credentialSource,
    serverApiKeyId: trimmed(entry.serverApiKeyId),
    accountId,
    organizationAccessLossState: loss.state ?? null,
    personalOrganizationId: trimmed(entry.personalOrganizationId),
    organizationIds: [...new Set(organizations)],
    enforcedSettings: enforcement.settings,
    modelPolicyEnforcementUnavailable:
      entry.modelPolicyEnforcementUnavailable === true ||
      entry.telemetryEnforcementUnavailable === true ||
      cloudModelPolicySnapshotUnavailable(entry.enforcedSettings),
    modelGatewayEnforcementUnavailable:
      entry.modelGatewayEnforcementUnavailable === true ||
      enforcement.modelGatewayEnforcementUnavailable,
    orgBillingStates: normalizeOrgBillingStates(entry.orgBillingStates),
    createdAt: entry.createdAt,
    updatedAt: entry.updatedAt,
  });
}

export const CLOUD_ACCOUNT_DAEMON_ISSUER = {
  field: 'issuedBy',
  value: 'core-daemon',
} as const;

export function withoutCloudAccountDaemonIssuer(
  entry: CloudAccountEntryJson,
): CloudAccountEntryJson {
  const { field } = CLOUD_ACCOUNT_DAEMON_ISSUER;
  if (!(field in entry)) return entry;
  return Object.fromEntries(
    Object.entries(entry).filter(([name]) => name !== field),
  );
}

export function isDaemonIssuedCloudAccount(
  record: CloudAccountRecord,
): boolean {
  return (
    record.credentialSource === 'oauth_desktop' &&
    record.entry[CLOUD_ACCOUNT_DAEMON_ISSUER.field] ===
      CLOUD_ACCOUNT_DAEMON_ISSUER.value
  );
}

export function isGuestCloudAccount(record: CloudAccountRecord): boolean {
  return record.credentialSource === 'guest' || record.authMode === 'guest';
}

export function hasCloudAccountCredential(
  record: CloudAccountRecord | null,
): record is CloudAccountRecord {
  return record !== null && record.apiKey.trim().length > 0;
}

export function hasCloudAccountIdentityChanged(
  previous: CloudAccountRecord | null,
  next: CloudAccountRecord,
): boolean {
  if (!previous) return true;
  if (previous.accountId && next.accountId)
    return previous.accountId !== next.accountId;
  return previous.apiKey !== next.apiKey;
}

export function swapsCloudAccount(
  held: CloudAccountRecord | null,
  apiKey: string,
  account: unknown,
): boolean {
  if (!hasCloudAccountCredential(held) || isGuestCloudAccount(held))
    return false;
  const next = cloudAccountIdOf(account);
  if (held.accountId && next) return held.accountId !== next;
  return held.apiKey.trim() !== apiKey.trim();
}

export function swapsUnidentifiedCloudAccount(
  held: CloudAccountRecord | null,
  apiKey: string | null,
): boolean {
  return (
    held?.accountId === null && swapsCloudAccount(held, apiKey ?? '', undefined)
  );
}

export function cloudAccountRouteIdentity(record: CloudAccountRecord): string {
  return (
    record.accountId ??
    record.serverApiKeyId ??
    createHash('sha256').update(record.apiKey.trim()).digest('hex')
  );
}

export function matchesCloudAccountTransition(
  current: CloudAccountRecord | null,
  expected: CloudAccountRecord | null,
): boolean {
  if (current === null || expected === null) return current === expected;
  return (
    current.apiKey === expected.apiKey &&
    current.authMode === expected.authMode &&
    current.credentialSource === expected.credentialSource &&
    current.serverApiKeyId === expected.serverApiKeyId &&
    current.createdAt === expected.createdAt &&
    current.updatedAt === expected.updatedAt
  );
}

export function cloudAccountDiffersBeyondUpdatedAt(
  next: CloudAccountRecord,
  previous: CloudAccountRecord | null,
): boolean {
  if (!previous) return true;
  const comparable = (record: CloudAccountRecord): string =>
    JSON.stringify({
      ...record.entry,
      updatedAt: '',
      organizationAccessLossState: undefined,
    });
  return comparable(next) !== comparable(previous);
}
