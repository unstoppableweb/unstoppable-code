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
  readonly accountEpoch: number;
  readonly accountId: string | null;
  readonly context: WorkspaceContext;
}

export interface UsageDataPolicyWorkspaceContextPort {
  readWorkspaceContext(): Promise<UsageDataPolicyWorkspaceContextRead>;
}

export function createSignedOutUsageDataPolicyCloudAccountPort(): UsageDataPolicyCloudAccountPort {
  return {
    readUsageDataProhibitions: () => Promise.resolve({ kind: 'signed_out' }),
  };
}

export function createInactiveUsageDataPolicyCloudAccountPort(): UsageDataPolicyCloudAccountPort {
  return {
    readUsageDataProhibitions: () => Promise.resolve({ kind: 'inactive' }),
  };
}

export function createUnreadableUsageDataPolicyCloudAccountPort(): UsageDataPolicyCloudAccountPort {
  return {
    readUsageDataProhibitions: () => Promise.resolve({ kind: 'unreadable' }),
  };
}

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

export interface UsageDataPolicySources {
  readonly preferences: DaemonPreferences;
  readonly cloudAccount: UsageDataPolicyCloudAccountPort;
  readonly workspaceContext?: UsageDataPolicyWorkspaceContextPort;
  readonly activeUseSignalAllowed: boolean;
}

export interface CoreConfigUsageDataPolicyHandlersOptions extends UsageDataPolicySources {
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

function signedInAccountPending(
  workspaceContext: UsageDataPolicyWorkspaceContextPort | undefined,
  before: UsageDataPolicyWorkspaceContextRead | null,
  after: UsageDataPolicyWorkspaceContextRead | null,
): boolean {
  if (!workspaceContext) return false;
  if (before === null || after === null) return true;
  return before.accountId !== null || after.accountId !== null;
}

export async function readUsageDataPolicySnapshot(
  options: UsageDataPolicySources,
): Promise<UsageDataPolicySnapshot> {
  const contextBefore = await readWorkspaceContextSafe(
    options.workspaceContext,
  );
  const [prefState, account] = await Promise.all([
    readPreferencesAndConsent(options.preferences),
    readAccountSafe(options.cloudAccount),
  ]);
  const contextAfter = await readWorkspaceContextSafe(options.workspaceContext);

  const stable = isStableContext(contextBefore, contextAfter);
  let prohibitions: ProhibitionsState;
  let selectedContext: WorkspaceContext | null = null;
  if (account.kind === 'signed_out') {
    prohibitions = new Map();
  } else if (account.kind === 'inactive') {
    prohibitions = signedInAccountPending(
      options.workspaceContext,
      contextBefore,
      contextAfter,
    )
      ? 'unreadable'
      : new Map();
  } else if (account.kind === 'ready') {
    prohibitions = resolveUsageDataProhibitionsByOrg(account.enforcedSettings);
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
}

export function createCoreConfigUsageDataPolicyHandlers(
  options: CoreConfigUsageDataPolicyHandlersOptions,
): CoreConfigUsageDataPolicyHandlers {
  return {
    queries: {
      'core.config.usageDataPolicy.get': async () => {
        if (options.isStopped?.()) {
          throw serviceStoppingError();
        }
        const snapshot = await readUsageDataPolicySnapshot(options);
        if (options.isStopped?.()) {
          throw serviceStoppingError();
        }
        return snapshot;
      },
    },
  };
}
