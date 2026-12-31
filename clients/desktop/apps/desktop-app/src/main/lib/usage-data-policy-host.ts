import type { UsageDataPreferences } from '@canopy/desktop-shared/types';
import {
  ownsHostUsageData,
  readHostAuthority,
  restrictionsOf,
  subscribeHostAuthority,
  usageDataTargetOf,
  type HostUsageDataTarget,
} from './preference-host-authority';
import {
  arePreferencesUnconfirmed,
  readPreferencesFile,
} from './preferences-store';
import {
  loadStoredUsageDataProhibitionByOrganization,
  recordTelemetryEnforcementReadFailure,
} from './telemetry-enforcement-state';
import {
  denyStoredUsageData,
  getUsageDataPolicy,
  initializeUsageDataPolicy,
  PENDING_USAGE_DATA_CONSENT,
  usageDataConsentStateOf,
  withdrawStoredUsageDataConsent,
  type UsageDataConsentState,
  type UsageDataPolicy,
  type UsageDataPreferencesState,
  type UsageDataProhibitionState,
} from './usage-data-policy';
import type { WorkspaceContextService } from './workspace-context-service';

export const USAGE_DATA_PREFERENCES_RETRY_MS = 5_000;

type StoredUsageDataState =
  | {
      readonly usageData: UsageDataPreferences;
      readonly consent: UsageDataConsentState;
    }
  | 'unreadable';

async function readUsageDataPreferencesState(): Promise<StoredUsageDataState> {
  const stored = await readPreferencesFile();
  if (ownsHostUsageData()) {
    const authority = readHostAuthority();
    return authority?.kind === 'confirmed'
      ? usageDataTargetOf(authority)
      : 'unreadable';
  }
  return arePreferencesUnconfirmed()
    ? 'unreadable'
    : { usageData: stored.usageData, consent: usageDataConsentStateOf(stored) };
}

const sameTarget = (a: HostUsageDataTarget, b: HostUsageDataTarget): boolean =>
  a.consent.accepted === b.consent.accepted &&
  a.consent.analyticsDeclinedAtOnboarding ===
    b.consent.analyticsDeclinedAtOnboarding &&
  Object.keys(a.usageData).length === Object.keys(b.usageData).length &&
  Object.entries(a.usageData).every(
    ([key, value]) => Reflect.get(b.usageData, key) === value,
  );

let followed: {
  applied: HostUsageDataTarget | null;
  reconcile: () => void;
} | null = null;

export function followHostAuthority(applied: StoredUsageDataState): void {
  const seed = applied === 'unreadable' ? null : applied;
  if (followed !== null) {
    followed.applied = seed;
    followed.reconcile();
    return;
  }
  const state = {
    applied: seed,
    reconcile: (): void => {
      const authority = readHostAuthority();
      if (authority === null) return;
      if (authority.kind === 'unconfirmed') {
        const { revokedFlows, consentWithdrawn } = restrictionsOf(authority);
        if (revokedFlows.length > 0) denyStoredUsageData(revokedFlows);
        if (consentWithdrawn) withdrawStoredUsageDataConsent();
        const { applied: held } = state;
        if (
          held !== null &&
          (revokedFlows.some((key) => held.usageData[key]) ||
            (held.consent.accepted && getUsageDataPolicy().isConsentPending()))
        )
          state.applied = null;
        return;
      }
      const target = usageDataTargetOf(authority);
      if (state.applied !== null && sameTarget(state.applied, target)) return;
      state.applied = target;
      getUsageDataPolicy().setStored(target.usageData, target.consent);
    },
  };
  followed = state;
  subscribeHostAuthority(() => state.reconcile());
  state.reconcile();
}

function preferencesOf(state: StoredUsageDataState): UsageDataPreferencesState {
  return state === 'unreadable' ? 'unreadable' : state.usageData;
}

function consentOf(state: StoredUsageDataState): UsageDataConsentState {
  return state === 'unreadable' ? PENDING_USAGE_DATA_CONSENT : state.consent;
}

function retryRejectedPreferencesRead(): void {
  const timer = setTimeout((): void => {
    void readUsageDataPreferencesState().then(
      (state): void => {
        const policy = getUsageDataPolicy();
        const stillUnreadable =
          policy.getUsageDataPolicySnapshot().prohibitedBy.productAnalytics
            ?.preferencesUnreadable === true;
        if (stillUnreadable && state !== 'unreadable') {
          policy.setStored(state.usageData, state.consent);
        }
      },
      (): void => undefined,
    );
  }, USAGE_DATA_PREFERENCES_RETRY_MS);
  timer.unref?.();
}

export async function initializeStartupUsageDataPolicy(): Promise<void> {
  const [preferences, prohibitions] = await Promise.all([
    readUsageDataPreferencesState().catch((): StoredUsageDataState => {
      retryRejectedPreferencesRead();
      return 'unreadable';
    }),
    loadStoredUsageDataProhibitionByOrganization().catch(
      (error: unknown): UsageDataProhibitionState => {
        recordTelemetryEnforcementReadFailure(
          'usage-data-policy-startup',
          error,
        );
        return 'unreadable';
      },
    ),
  ]);
  initializeUsageDataPolicy(
    preferencesOf(preferences),
    consentOf(preferences),
    prohibitions,
  );
  followHostAuthority(preferences);
}

export function attachUsageDataPolicyToWorkspaceContext(
  service: Pick<
    WorkspaceContextService,
    'initialize' | 'getState' | 'subscribe'
  >,
): void {
  const policy = getUsageDataPolicy();
  void service.initialize().then(
    (): void => {
      service.subscribe((state): void => {
        policy.setWorkspaceContext(state.context);
      });
      policy.setWorkspaceContext(service.getState().context);
    },
    (): void => {
      policy.settleWithoutContext();
    },
  );
}

export function installPostHogMainLifecycle(
  policy: Pick<
    UsageDataPolicy,
    'whenSettled' | 'getEffectiveUsageDataPolicy' | 'subscribe'
  >,
  suspend: () => Promise<void>,
  start: () => void,
): void {
  let active = false;
  const sync = (effective: UsageDataPreferences): void => {
    const wanted = effective.productAnalytics || effective.errorReports;
    if (wanted === active) return;
    active = wanted;
    if (wanted) start();
    else void suspend();
  };
  void policy.whenSettled().then((): void => {
    sync(policy.getEffectiveUsageDataPolicy());
    policy.subscribe((snapshot): void => sync(snapshot.effective));
  });
}

export function installUsageDataPolicyFeatureFlagRefresh(
  refreshContext: () => Promise<unknown>,
  getBuiltIdentity: () => boolean | null,
): () => void {
  const policy = getUsageDataPolicy();
  const stale = (): boolean => {
    const built = getBuiltIdentity();
    return (
      built !== null &&
      built !== policy.getEffectiveUsageDataPolicy().featureFlagIdentity
    );
  };
  let reconciling = false;
  const reconcile = async (): Promise<void> => {
    if (reconciling) return;
    reconciling = true;
    try {
      for (let attempt = 0; attempt < 3 && stale(); attempt++) {
        await refreshContext().catch(() => undefined);
      }
    } finally {
      reconciling = false;
    }
  };
  const unsubscribe = policy.subscribe((): void => void reconcile());
  void reconcile();
  return unsubscribe;
}
