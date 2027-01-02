import {
  CORE_CONFIG_TELEMETRY_SHARING_OPT_IN_SCOPES,
  CORE_CONFIG_TELEMETRY_SHARING_SCOPES,
  type CoreConfigTelemetrySharingEnableParams,
  type CoreConfigTelemetrySharingEnableResult,
  type CoreConfigTelemetrySharingRefusal,
  type CoreConfigTelemetrySharingScopeKey,
} from '@canopy/protocol/canopy-core';
import type { CanopyOrgEnforcedSettings } from '@canopy/protocol/canopy-server';
import { normalizeOrgEnforcedSettingsWithStatus } from '@canopy/protocol/canopy-server/org-enforced-parsing';
import type {
  DataSharingOptInHistoryEntry,
  TelemetrySharingPreferences,
} from '@canopy/protocol/preferences';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  hasCloudAccountCredential,
  type CloudAccountAuthority,
  type CloudAccountRequestPort,
  type CloudAccountRequestRefusal,
} from '../cloud-account/daemon';
import { StorageWriteRefusedError } from '../../storage';
import { StorageRowOwnerError } from '../../storage/owner-records';
import type {
  DaemonPreferences,
  DaemonStoredPreferences,
} from './daemon-document';
import { DEFAULT_PREFERENCES, DESKTOP_PREFERENCES_CODEC } from './domain';
import type { DomainPreferencesData } from './domain-preferences';
import { PreferencesRecoveryRequiredError } from './errors';

export type TelemetrySharingAccountUnavailableReason =
  | 'inactive'
  | 'no_cloud'
  | 'signed_out'
  | 'session_expired'
  | 'rejected'
  | 'account_mismatch'
  | 'invalid_request'
  | 'unavailable'
  | 'stale'
  | 'source_failed';

export type TelemetrySharingAccountPolicyRead =
  | {
      readonly kind: 'ready';
      readonly accountId: string;
      readonly credentialGeneration: number;
      readonly organizationIds: readonly string[];
      readonly enforcedSettingsPresent: boolean;
      readonly telemetryEnforcementUnavailable: boolean;
      readonly enforcedSettings: readonly CanopyOrgEnforcedSettings[];
    }
  | {
      readonly kind: 'unavailable';
      readonly reason: TelemetrySharingAccountUnavailableReason;
    };

function mapRequestRefusalReason(
  reason: CloudAccountRequestRefusal['reason'],
): TelemetrySharingAccountUnavailableReason {
  switch (reason) {
    case 'inactive':
      return 'inactive';
    case 'no_cloud':
      return 'no_cloud';
    case 'signed_out':
      return 'signed_out';
    case 'session_expired':
      return 'session_expired';
    case 'rejected':
      return 'rejected';
    case 'account_mismatch':
      return 'account_mismatch';
    case 'stale':
      return 'stale';
    case 'invalid_request':
    case 'audience':
    case 'path':
      return 'invalid_request';
    case 'source_failed':
      return 'source_failed';
    case 'unavailable':
    case 'revoked':
    case 'unreachable':
    case 'invalid_response':
      return 'unavailable';
    default: {
      const exhaustive: never = reason;
      void exhaustive;
      return 'unavailable';
    }
  }
}

export interface TelemetrySharingCloudAccountPort {
  readAccountPolicy(options?: {
    readonly expectedCredentialGeneration?: number;
    readonly expectedAccountId?: string;
  }): Promise<TelemetrySharingAccountPolicyRead>;
}

export function createInactiveTelemetrySharingCloudAccountPort(): TelemetrySharingCloudAccountPort {
  return {
    readAccountPolicy: () =>
      Promise.resolve({ kind: 'unavailable', reason: 'inactive' }),
  };
}

export function createCloudAccountTelemetrySharingPort(services: {
  readonly authority: CloudAccountAuthority;
  readonly requests: CloudAccountRequestPort;
}): TelemetrySharingCloudAccountPort {
  return {
    async readAccountPolicy(
      options,
    ): Promise<TelemetrySharingAccountPolicyRead> {
      let identity: Awaited<ReturnType<CloudAccountRequestPort['current']>>;
      try {
        identity = await services.requests.current();
      } catch {
        return { kind: 'unavailable', reason: 'source_failed' };
      }
      if (identity.kind !== 'ready') {
        return {
          kind: 'unavailable',
          reason: mapRequestRefusalReason(identity.reason),
        };
      }
      const expected = options?.expectedCredentialGeneration;
      if (
        expected !== undefined &&
        identity.credentialGeneration !== expected
      ) {
        return { kind: 'unavailable', reason: 'stale' };
      }
      const expectedAccountId = options?.expectedAccountId?.trim();
      if (
        options?.expectedAccountId !== undefined &&
        (!expectedAccountId || identity.accountId !== expectedAccountId)
      ) {
        return { kind: 'unavailable', reason: 'account_mismatch' };
      }
      let read: Awaited<ReturnType<CloudAccountAuthority['read']>>;
      try {
        read = await services.authority.read();
      } catch {
        return { kind: 'unavailable', reason: 'source_failed' };
      }
      if (read.kind !== 'ok') {
        return {
          kind: 'unavailable',
          reason: read.kind === 'inactive' ? 'inactive' : 'unavailable',
        };
      }
      if (read.credentialGeneration !== identity.credentialGeneration) {
        return { kind: 'unavailable', reason: 'stale' };
      }
      if (read.sessionExpired) {
        return { kind: 'unavailable', reason: 'session_expired' };
      }
      if (
        read.provenance?.credential === 'rejected' ||
        read.provenance?.credential === 'forbidden'
      ) {
        return { kind: 'unavailable', reason: 'rejected' };
      }
      if (!hasCloudAccountCredential(read.record) || !read.record.accountId) {
        return { kind: 'unavailable', reason: 'signed_out' };
      }
      if (
        options?.expectedAccountId !== undefined &&
        (!expectedAccountId || read.record.accountId !== expectedAccountId)
      ) {
        return { kind: 'unavailable', reason: 'account_mismatch' };
      }
      const rawEnforcedSettings = read.record.entry.enforcedSettings;
      const enforcedSettingsPresent = rawEnforcedSettings !== undefined;
      const normalizedEnforcement = enforcedSettingsPresent
        ? normalizeOrgEnforcedSettingsWithStatus(rawEnforcedSettings)
        : null;
      return {
        kind: 'ready',
        accountId: read.record.accountId,
        credentialGeneration: read.credentialGeneration,
        organizationIds: read.record.organizationIds,
        enforcedSettingsPresent,
        telemetryEnforcementUnavailable:
          read.record.entry.telemetryEnforcementUnavailable === true ||
          normalizedEnforcement?.telemetryEnforcementUnavailable === true,
        enforcedSettings: read.record.enforcedSettings,
      };
    },
  };
}

export interface CoreConfigTelemetrySharingHandlersOptions {
  readonly preferences: DaemonPreferences;
  readonly cloudAccount: TelemetrySharingCloudAccountPort;
  readonly admitWrite?: () => void;
  readonly onCommitted?: (change: {
    readonly previous: DaemonStoredPreferences;
    readonly next: DaemonStoredPreferences;
  }) => void;
  readonly now?: () => Date;
}

export interface CoreConfigTelemetrySharingHandlers {
  readonly instructions: {
    'core.config.telemetrySharing.enable': (
      params: CoreConfigTelemetrySharingEnableParams,
      context: CanopyHandlerContext,
    ) => Promise<CoreConfigTelemetrySharingEnableResult>;
  };
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!UUID_PATTERN.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

interface ResolvedProhibitedScopes {
  metadata: boolean;
  plans: boolean;
  summaries: boolean;
  transcripts: boolean;
}

function resolveProhibitedScopesForOrganization(
  enforcedSettings: readonly CanopyOrgEnforcedSettings[],
  organizationId: string,
): ResolvedProhibitedScopes {
  const prohibited: ResolvedProhibitedScopes = {
    metadata: false,
    plans: false,
    summaries: false,
    transcripts: false,
  };
  for (const org of enforcedSettings) {
    if (normalizeUuid(org.organizationId) !== organizationId) continue;
    for (const policy of org.policies) {
      if (policy.kind !== 'telemetry-sync') continue;
      for (const scope of CORE_CONFIG_TELEMETRY_SHARING_SCOPES) {
        if (policy.prohibitedScopes?.[scope] === true) {
          prohibited[scope] = true;
        }
      }
    }
  }
  return prohibited;
}

class TelemetrySharingRefusalError extends Error {
  constructor(readonly reason: CoreConfigTelemetrySharingRefusal) {
    super(reason);
  }
}

function typedPreferences(
  record: DaemonStoredPreferences,
): DomainPreferencesData {
  return {
    ...DEFAULT_PREFERENCES,
    ...DESKTOP_PREFERENCES_CODEC.normalize(record, 'persisted'),
  };
}

function isPreferencesUnavailableError(error: unknown): boolean {
  if (error instanceof PreferencesRecoveryRequiredError) return true;
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 'PREFERENCES_RECOVERY_REQUIRED'
  );
}

function isSaveUnavailableError(error: unknown): boolean {
  return (
    error instanceof StorageWriteRefusedError ||
    error instanceof StorageRowOwnerError
  );
}

export function createCoreConfigTelemetrySharingHandlers(
  options: CoreConfigTelemetrySharingHandlersOptions,
): CoreConfigTelemetrySharingHandlers {
  const now = options.now ?? ((): Date => new Date());
  const { repository } = options.preferences;

  async function requireAuthority(
    organizationId: string | null,
    pin: {
      readonly expectedCredentialGeneration?: number;
      readonly expectedAccountId: string;
    },
  ): Promise<{
    readonly accountId: string;
    readonly credentialGeneration: number;
    readonly prohibited: ResolvedProhibitedScopes | null;
  }> {
    let snapshot: TelemetrySharingAccountPolicyRead;
    try {
      snapshot = await options.cloudAccount.readAccountPolicy(pin);
    } catch {
      throw new TelemetrySharingRefusalError('account-unavailable');
    }
    if (
      snapshot.kind !== 'ready' ||
      snapshot.accountId !== pin.expectedAccountId
    ) {
      throw new TelemetrySharingRefusalError('account-unavailable');
    }
    if (organizationId === null) {
      return {
        accountId: snapshot.accountId,
        credentialGeneration: snapshot.credentialGeneration,
        prohibited: null,
      };
    }
    const isMember = snapshot.organizationIds.some(
      (id) => normalizeUuid(id) === organizationId,
    );
    if (!isMember) {
      throw new TelemetrySharingRefusalError('not-member');
    }
    if (
      !snapshot.enforcedSettingsPresent ||
      snapshot.telemetryEnforcementUnavailable
    ) {
      throw new TelemetrySharingRefusalError('enforcement-unavailable');
    }
    return {
      accountId: snapshot.accountId,
      credentialGeneration: snapshot.credentialGeneration,
      prohibited: resolveProhibitedScopesForOrganization(
        snapshot.enforcedSettings,
        organizationId,
      ),
    };
  }

  return {
    instructions: {
      'core.config.telemetrySharing.enable': async (
        params,
      ): Promise<CoreConfigTelemetrySharingEnableResult> => {
        const feature = params.feature;
        const personal = params.organizationId === null;
        if (personal && feature !== 'shared-projects') {
          return { status: 'refused', reason: 'invalid-request' };
        }
        const organizationId = personal
          ? null
          : normalizeUuid(params.organizationId);
        if (!personal && !organizationId) {
          return { status: 'refused', reason: 'invalid-request' };
        }
        const expectedAccountId = params.expectedAccountId.trim();
        if (!expectedAccountId) {
          return { status: 'refused', reason: 'account-unavailable' };
        }

        const changedScopes: CoreConfigTelemetrySharingScopeKey[] = [];
        const skippedScopes: CoreConfigTelemetrySharingScopeKey[] = [];
        let committedChange: {
          readonly previous: DaemonStoredPreferences;
          readonly next: DaemonStoredPreferences;
        } | null = null;

        try {
          const initial = await requireAuthority(organizationId, {
            expectedAccountId,
          });
          if (initial.prohibited?.metadata) {
            return { status: 'refused', reason: 'organization-prohibited' };
          }
          const read = await repository.readAuthority();
          if (read.authority === 'unreadable') {
            return { status: 'refused', reason: 'preferences-unavailable' };
          }
          options.admitWrite?.();

          const change = await repository.update(async (latest) => {
            changedScopes.length = 0;
            skippedScopes.length = 0;
            if (repository.peekLoadError() !== null) {
              throw new TelemetrySharingRefusalError('preferences-unavailable');
            }
            const verified = await requireAuthority(organizationId, {
              expectedCredentialGeneration: initial.credentialGeneration,
              expectedAccountId,
            });
            if (verified.prohibited?.metadata) {
              throw new TelemetrySharingRefusalError('organization-prohibited');
            }
            const current = typedPreferences(latest);
            const previousSharing: TelemetrySharingPreferences = {
              ...current.telemetrySharing,
            };
            const nextSharing: TelemetrySharingPreferences = {
              ...previousSharing,
            };
            for (const scope of CORE_CONFIG_TELEMETRY_SHARING_OPT_IN_SCOPES[
              feature
            ]) {
              if (verified.prohibited === null) {
                if (nextSharing[scope] === 'off') {
                  changedScopes.push(scope);
                  nextSharing[scope] = 'private';
                }
              } else if (verified.prohibited[scope]) {
                skippedScopes.push(scope);
              } else {
                if (nextSharing[scope] !== 'organization') {
                  changedScopes.push(scope);
                }
                nextSharing[scope] = 'organization';
              }
            }
            if (changedScopes.length === 0) {
              return null;
            }
            const nextHistory: DataSharingOptInHistoryEntry[] = [
              ...(current.dataSharingOptInHistory ?? []),
              {
                enabledAt: now().toISOString(),
                sharing: previousSharing,
              },
            ];
            return options.preferences.codec.merge(
              latest,
              {
                telemetrySharing: nextSharing,
                dataSharingOptInHistory: nextHistory,
              },
              {
                loadError: repository.peekLoadError(),
                migrationTimestamp: () => repository.migrationTimestamp(),
              },
            );
          });

          if (changedScopes.length > 0) {
            committedChange = {
              previous: change.previous,
              next: change.next,
            };
          }
        } catch (error) {
          if (error instanceof TelemetrySharingRefusalError) {
            return { status: 'refused', reason: error.reason };
          }
          if (isPreferencesUnavailableError(error)) {
            return { status: 'refused', reason: 'preferences-unavailable' };
          }
          if (isSaveUnavailableError(error)) {
            return { status: 'refused', reason: 'save-failed' };
          }
          return { status: 'refused', reason: 'save-failed' };
        }

        if (committedChange !== null) {
          options.onCommitted?.(committedChange);
        }
        return {
          status: 'saved',
          changedScopes,
          skippedScopes,
        };
      },
    },
  };
}
