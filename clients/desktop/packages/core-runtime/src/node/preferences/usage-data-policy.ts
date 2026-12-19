import {
  CANOPY_NOT_ADMITTED_CODE,
  type ConfigUsageDataPolicyGetParams,
  type ConfigUsageDataPolicyGetResult,
} from '@canopy/protocol/canopy-core';
import type { CanopyOrgEnforcedSettings } from '@canopy/protocol/canopy-server';
import { normalizeOrgEnforcedSettingsWithStatus } from '@canopy/protocol/canopy-server/org-enforced-parsing';
import {
  ORG_PROHIBITABLE_USAGE_DATA_KEYS,
  USAGE_DATA_KEYS,
  type OrgProhibitableUsageDataKey,
  type UsageDataPolicySnapshot,
  type UsageDataPreferences,
} from '@canopy/protocol/usage-data';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { CanopyOperationError } from '../../runtime/errors';
import type { CanopyHandlerContext } from '../../runtime/types';
import {
  hasCloudAccountCredential,
  type CloudAccountAuthority,
} from '../cloud-account/daemon';
import type { DaemonWorkspaceContextStore } from '../workspace/daemon-workspace-context';
import type { DaemonPreferences } from './daemon-document';
import { DESKTOP_PREFERENCES_CODEC } from './domain';

/*
 * `core.config.usageDataPolicy.get` (CAN-9905): computes this computer's
 * effective usage-data privacy policy snapshot from the daemon's own
 * preferences document, CAN-6997 cloud-account custody, workspace context
 * store, and build egress profile.
 *
 * Fail-closed invariants match desktop main's `usage-data-policy.ts`:
 * - Preferences are read strictly read-only via `repository.readAuthority()`
 *   (no recovery writes). Unreadable or recovery-latched preferences disable
 *   all five org-prohibitable flows with
 *   `{ organizationName: null, preferencesUnreadable: true }`, keep
 *   `skillSafetyCheck` at default (`true`), and omit `consentPending`.
 * - Unreadable or degraded cloud-account custody disables all five
 *   org-prohibitable flows with `{ organizationName: null }`.
 * - Empty (`inactive`) custody fails closed unless signed-out reconciliation
 *   positively confirmed no account via `custodySignedOutConfirmed: true` from
 *   the launching desktop peer bound to this daemon instance. Workspace context
 *   alone (`accountId === null`) never unlocks `inactive` custody because
 *   unreadable desktop account startup also adopts `null`.
 * - Before workspace context settles for the exact custody account (epoch 0,
 *   epoch changed mid-read, or accountId mismatch during an account switch),
 *   any organization's prohibition applies conservatively.
 * - While first-run legal consent is pending (and preferences are readable),
 *   every effective flow (including `skillSafetyCheck`) is `false` and
 *   `consentPending: true` is set.
 * - Non-default build profiles (`local-only` / `self-host`) keep
 *   `effective.activeUseSignal` off.
 */

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function normalizeUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!UUID_PATTERN.test(trimmed)) return null;
  return trimmed.toLowerCase();
}

export type UsageDataProhibitions = Record<
  OrgProhibitableUsageDataKey,
  boolean
>;

export interface OrgUsageDataProhibition {
  readonly organizationName: string;
  readonly prohibited: UsageDataProhibitions;
}

export type UsageDataPolicyCloudAccountRead =
  | { readonly kind: 'signed_out' }
  /** Vault is readable with no custody record yet (unprovisioned or fresh signed-out profile). */
  | { readonly kind: 'inactive' }
  | {
      readonly kind: 'ready';
      readonly accountId: string | null;
      readonly enforcedSettings: readonly CanopyOrgEnforcedSettings[];
    }
  | { readonly kind: 'unreadable' };

export interface UsageDataPolicyCloudAccountPort {
  readUsageDataProhibitions(): Promise<UsageDataPolicyCloudAccountRead>;
}

export interface UsageDataPolicyWorkspaceContextRead {
  /** Monotonic account sync epoch (`0` before the first account sync settles). */
  readonly accountEpoch: number;
  /** Account id named by the last `syncAccount`, or `null` when signed out / unsynced. */
  readonly accountId: string | null;
  readonly context: WorkspaceContext;
}

export interface UsageDataPolicyWorkspaceContextPort {
  readWorkspaceContext(): Promise<UsageDataPolicyWorkspaceContextRead>;
}

/** Local-only builds have no Cloud account: always signed out (no org prohibitions). */
export function createSignedOutUsageDataPolicyCloudAccountPort(): UsageDataPolicyCloudAccountPort {
  return {
    readUsageDataProhibitions: () => Promise.resolve({ kind: 'signed_out' }),
  };
}

/** Fail-closed port used when cloud-account custody is unavailable on a Cloud-capable build. */
export function createUnreadableUsageDataPolicyCloudAccountPort(): UsageDataPolicyCloudAccountPort {
  return {
    readUsageDataProhibitions: () => Promise.resolve({ kind: 'unreadable' }),
  };
}

/**
 * Credential-free adapter over CAN-6997 `CloudAccountAuthority`.
 * Never reads or exposes `apiKey` or any secret material.
 *
 * Reads the persisted cloud account directly from authority so last-known
 * organization prohibitions continue to apply even while a session is expired
 * (matching `loadStoredUsageDataProhibitionByOrganization`). An explicitly
 * cleared custody record resolves to `{ kind: 'signed_out' }`; an absent
 * unprovisioned record resolves to `{ kind: 'inactive' }` so the caller's
 * signed-out reconciliation can distinguish fresh signed-out profiles from
 * unreconciled startup; unavailable or structurally degraded enforcement fails
 * closed as `{ kind: 'unreadable' }`.
 */
export function createCloudAccountUsageDataPolicyPort(services: {
  readonly authority: CloudAccountAuthority;
}): UsageDataPolicyCloudAccountPort {
  return {
    async readUsageDataProhibitions(): Promise<UsageDataPolicyCloudAccountRead> {
      let read: Awaited<ReturnType<CloudAccountAuthority['read']>>;
      try {
        read = await services.authority.read();
      } catch {
        return { kind: 'unreadable' };
      }
      if (read.kind === 'inactive') {
        return { kind: 'inactive' };
      }
      if (read.kind !== 'ok') {
        return { kind: 'unreadable' };
      }
      if (!hasCloudAccountCredential(read.record)) {
        return { kind: 'signed_out' };
      }
      const rawEnforcedSettings = read.record.entry.enforcedSettings;
      const normalized =
        rawEnforcedSettings !== undefined
          ? normalizeOrgEnforcedSettingsWithStatus(rawEnforcedSettings)
          : null;
      if (
        read.policyUnavailable === true ||
        read.record.entry.telemetryEnforcementUnavailable === true ||
        normalized?.telemetryEnforcementUnavailable === true
      ) {
        return { kind: 'unreadable' };
      }
      const trimmedAccountId = read.record.accountId?.trim() ?? '';
      return {
        kind: 'ready',
        accountId: trimmedAccountId.length > 0 ? trimmedAccountId : null,
        enforcedSettings: read.record.enforcedSettings,
      };
    },
  };
}

/** Adapts the daemon's `DaemonWorkspaceContextStore` to the usage-data policy port. */
export function createWorkspaceContextUsageDataPolicyPort(
  store: Pick<DaemonWorkspaceContextStore, 'get' | 'accountId'>,
): UsageDataPolicyWorkspaceContextPort {
  return {
    async readWorkspaceContext(): Promise<UsageDataPolicyWorkspaceContextRead> {
      const snapshot = await store.get();
      const rawAccountId = store.accountId();
      const trimmedAccountId = rawAccountId?.trim() ?? '';
      return {
        accountEpoch: snapshot.accountEpoch,
        accountId: trimmedAccountId.length > 0 ? trimmedAccountId : null,
        context: snapshot.context,
      };
    },
  };
}

function defaultUsageDataPreferences(): UsageDataPreferences {
  return {
    productAnalytics: true,
    sessionReplay: true,
    errorReports: true,
    activeUseSignal: true,
    featureFlagIdentity: true,
    skillSafetyCheck: true,
  };
}

function emptyUsageDataProhibitions(): UsageDataProhibitions {
  return {
    productAnalytics: false,
    sessionReplay: false,
    errorReports: false,
    activeUseSignal: false,
    featureFlagIdentity: false,
  };
}

function resolveUsageDataProhibitionsByOrg(
  enforcedSettings: readonly CanopyOrgEnforcedSettings[],
): ReadonlyMap<string, OrgUsageDataProhibition> {
  const byOrg = new Map<string, OrgUsageDataProhibition>();
  for (const org of enforcedSettings) {
    const organizationId = normalizeUuid(org.organizationId);
    if (!organizationId) continue;
    for (const policy of org.policies) {
      if (policy.kind !== 'usage-data') continue;
      const existing = byOrg.get(organizationId);
      const prohibited = existing
        ? { ...existing.prohibited }
        : emptyUsageDataProhibitions();
      for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
        if (policy.prohibited[key] === true) prohibited[key] = true;
      }
      byOrg.set(organizationId, {
        organizationName: org.organizationName,
        prohibited,
      });
    }
  }
  return byOrg;
}

type PreferencesState = UsageDataPreferences | 'unreadable';
type ProhibitionsState =
  | ReadonlyMap<string, OrgUsageDataProhibition>
  | 'unreadable';

function resolveProhibitedBy(
  preferences: PreferencesState,
  prohibitions: ProhibitionsState,
  context: WorkspaceContext | null,
): UsageDataPolicySnapshot['prohibitedBy'] {
  const prohibitedBy: UsageDataPolicySnapshot['prohibitedBy'] = {};
  if (preferences === 'unreadable') {
    for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
      prohibitedBy[key] = {
        organizationName: null,
        preferencesUnreadable: true,
      };
    }
    return prohibitedBy;
  }
  if (prohibitions === 'unreadable') {
    for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
      prohibitedBy[key] = { organizationName: null };
    }
    return prohibitedBy;
  }
  if (context === null) {
    for (const entry of prohibitions.values()) {
      for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
        if (entry.prohibited[key] && !prohibitedBy[key]) {
          prohibitedBy[key] = { organizationName: entry.organizationName };
        }
      }
    }
    return prohibitedBy;
  }
  if (context.kind === 'personal') return prohibitedBy;
  const organizationId = normalizeUuid(context.organizationId);
  const entry = organizationId ? prohibitions.get(organizationId) : undefined;
  if (!entry) return prohibitedBy;
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    if (entry.prohibited[key]) {
      prohibitedBy[key] = { organizationName: entry.organizationName };
    }
  }
  return prohibitedBy;
}

export function buildUsageDataPolicySnapshot(input: {
  readonly preferences: PreferencesState;
  readonly consentAccepted: boolean;
  readonly prohibitions: ProhibitionsState;
  /** `null` while workspace context has not settled for this account (conservative startup). */
  readonly context: WorkspaceContext | null;
  readonly activeUseSignalAllowed: boolean;
}): UsageDataPolicySnapshot {
  const prohibitedBy = resolveProhibitedBy(
    input.preferences,
    input.prohibitions,
    input.context,
  );
  const stored =
    input.preferences === 'unreadable'
      ? defaultUsageDataPreferences()
      : { ...input.preferences };
  const effective: UsageDataPreferences = { ...stored };
  for (const key of ORG_PROHIBITABLE_USAGE_DATA_KEYS) {
    if (prohibitedBy[key]) effective[key] = false;
  }
  if (!input.activeUseSignalAllowed) {
    effective.activeUseSignal = false;
  }
  const consentPending =
    input.preferences !== 'unreadable' && !input.consentAccepted;
  if (consentPending) {
    for (const key of USAGE_DATA_KEYS) effective[key] = false;
  }
  return {
    preferences: { ...stored },
    effective,
    prohibitedBy,
    ...(consentPending ? { consentPending: true as const } : {}),
  };
}

export interface CoreConfigUsageDataPolicyHandlersOptions {
  readonly preferences: DaemonPreferences;
  readonly cloudAccount: UsageDataPolicyCloudAccountPort;
  readonly workspaceContext?: UsageDataPolicyWorkspaceContextPort;
  /** True only for default builds; false for `local-only` and `self-host` profiles. */
  readonly activeUseSignalAllowed: boolean;
  readonly isStopped?: () => boolean;
}

export interface CoreConfigUsageDataPolicyHandlers {
  readonly queries: {
    'core.config.usageDataPolicy.get': (
      params: ConfigUsageDataPolicyGetParams,
      context: CanopyHandlerContext,
    ) => Promise<ConfigUsageDataPolicyGetResult>;
  };
}

function serviceStoppingError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    code: CANOPY_NOT_ADMITTED_CODE,
    message: 'This service is stopping and no longer reads usage-data policy.',
    retry: { kind: 'never' },
  });
}

async function readPreferencesAndConsent(
  preferences: DaemonPreferences,
): Promise<{
  readonly preferences: PreferencesState;
  readonly consentAccepted: boolean;
}> {
  let authorityRead: Awaited<
    ReturnType<DaemonPreferences['repository']['readAuthority']>
  >;
  try {
    authorityRead = await preferences.repository.readAuthority();
  } catch {
    return { preferences: 'unreadable', consentAccepted: false };
  }
  if (
    authorityRead.authority === 'unreadable' ||
    preferences.repository.peekLoadError() !== null ||
    preferences.repository.isRecoveryLatched()
  ) {
    return { preferences: 'unreadable', consentAccepted: false };
  }
  const normalized = DESKTOP_PREFERENCES_CODEC.normalize(
    authorityRead.preferences,
    'runtime',
  );
  const accepted =
    typeof normalized.legalConsentAcceptedAt === 'string' &&
    normalized.legalConsentAcceptedAt.trim().length > 0;
  return {
    preferences: normalized.usageData,
    consentAccepted: accepted,
  };
}

async function readAccountSafe(
  cloudAccount: UsageDataPolicyCloudAccountPort,
): Promise<UsageDataPolicyCloudAccountRead> {
  try {
    return await cloudAccount.readUsageDataProhibitions();
  } catch {
    return { kind: 'unreadable' };
  }
}

async function readWorkspaceContextSafe(
  workspaceContext: UsageDataPolicyWorkspaceContextPort | undefined,
): Promise<UsageDataPolicyWorkspaceContextRead | null> {
  if (!workspaceContext) return null;
  try {
    return await workspaceContext.readWorkspaceContext();
  } catch {
    return null;
  }
}

function isStableContext(
  before: UsageDataPolicyWorkspaceContextRead | null,
  after: UsageDataPolicyWorkspaceContextRead | null,
): after is UsageDataPolicyWorkspaceContextRead {
  return (
    before !== null &&
    after !== null &&
    after.accountEpoch > 0 &&
    before.accountEpoch === after.accountEpoch &&
    before.accountId === after.accountId
  );
}

export function createCoreConfigUsageDataPolicyHandlers(
  options: CoreConfigUsageDataPolicyHandlersOptions,
): CoreConfigUsageDataPolicyHandlers {
  return {
    queries: {
      'core.config.usageDataPolicy.get': async (params) => {
        if (options.isStopped?.()) {
          throw serviceStoppingError();
        }
        const contextBefore = await readWorkspaceContextSafe(
          options.workspaceContext,
        );
        const [prefState, account] = await Promise.all([
          readPreferencesAndConsent(options.preferences),
          readAccountSafe(options.cloudAccount),
        ]);
        const contextAfter = await readWorkspaceContextSafe(
          options.workspaceContext,
        );
        if (options.isStopped?.()) {
          throw serviceStoppingError();
        }

        const stable = isStableContext(contextBefore, contextAfter);
        let prohibitions: ProhibitionsState;
        let selectedContext: WorkspaceContext | null = null;
        if (account.kind === 'signed_out') {
          prohibitions = new Map();
        } else if (account.kind === 'inactive') {
          prohibitions =
            params.custodySignedOutConfirmed === true
              ? new Map()
              : 'unreadable';
        } else if (account.kind === 'ready') {
          prohibitions = resolveUsageDataProhibitionsByOrg(
            account.enforcedSettings,
          );
          // Only apply a settled context when the workspace context epoch stayed
          // stable across the custody read and matches the exact custody account.
          if (
            stable &&
            account.accountId !== null &&
            contextAfter.accountId === account.accountId
          ) {
            selectedContext = contextAfter.context;
          }
        } else {
          prohibitions = 'unreadable';
        }

        return buildUsageDataPolicySnapshot({
          preferences: prefState.preferences,
          consentAccepted: prefState.consentAccepted,
          prohibitions,
          context: selectedContext,
          activeUseSignalAllowed: options.activeUseSignalAllowed,
        });
      },
    },
  };
}
