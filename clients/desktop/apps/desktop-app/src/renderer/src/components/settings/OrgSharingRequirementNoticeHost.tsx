import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { OrgSharingRequirementNotice } from '@canopy/ui-shared/components';
import { isConclusiveAccountRead } from '@canopy/desktop-shared/lib/canopy-cloud-account-read';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  CanopyCloudAccountPublicState,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { useCanopyCloudAccountState } from '@/hooks/useCanopyCloudAccountState';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import { useTelemetrySharingAvailable } from '@/lib/cloud-account';
import { useNavigationStore } from '@/stores/navigationStore';
import {
  decideOrgSharingNotice,
  isSignedInMemberAccount,
  type OrgSharingNoticeDecision,
  type OrgSharingNoticePreferences,
  type OrgSharingRequirement,
} from './orgSharingNotice';

const WAIT: OrgSharingNoticeDecision = { kind: 'wait' };
const ERROR_SOURCE = 'org-sharing-notice';

function pickNoticePreferences(
  preferences: PreferencesData,
): OrgSharingNoticePreferences {
  return {
    telemetrySharing: preferences.telemetrySharing,
    orgSharingNoticesSeen: preferences.orgSharingNoticesSeen,
    dataChoicesConfirmedAt: preferences.dataChoicesConfirmedAt,
  };
}

function useNoticePreferences(): readonly [
  OrgSharingNoticePreferences | null,
  (next: OrgSharingNoticePreferences) => void,
] {
  const [preferences, setPreferences] =
    useState<OrgSharingNoticePreferences | null>(null);
  const sequenceRef = useRef(0);

  const apply = useCallback((next: OrgSharingNoticePreferences): void => {
    sequenceRef.current += 1;
    setPreferences(next);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const load = (): void => {
      const sequence = ++sequenceRef.current;
      void window.api
        .loadPreferences()
        .then((loaded) => {
          if (cancelled || sequence !== sequenceRef.current) return;
          if (loaded.__error) return;
          setPreferences(pickNoticePreferences(loaded));
        })
        .catch((error: unknown) => {
          reportClientAppError(error, { source: ERROR_SOURCE });
        });
    };
    load();
    const unsubscribeChanged = window.api.onPreferencesChanged(load);
    const unsubscribeSynced = window.api.onPreferencesSynced((saved) => {
      if (cancelled) return;
      sequenceRef.current += 1;
      setPreferences(pickNoticePreferences(saved));
    });
    return (): void => {
      cancelled = true;
      unsubscribeChanged();
      unsubscribeSynced();
    };
  }, []);

  return [preferences, apply] as const;
}

interface EnforcementRefresh {
  readonly settled: boolean;
  readonly account: CanopyCloudAccountPublicState | null;
}

function useEnforcementRefresh(
  account: CanopyCloudAccountPublicState | null,
): EnforcementRefresh {
  const signedIn = isSignedInMemberAccount(account);
  const startedRef = useRef(false);
  const [result, setResult] = useState<{
    readonly basis: CanopyCloudAccountPublicState | null;
    readonly account: CanopyCloudAccountPublicState | null;
  } | null>(null);
  const accountRef = useRef(account);
  useEffect(() => {
    accountRef.current = account;
  }, [account]);

  useEffect(() => {
    if (!signedIn || startedRef.current) return;
    startedRef.current = true;
    void window.api
      .refreshCanopyCloudEnforcedSettings()
      .then((next) => {
        setResult({
          basis: accountRef.current,
          account: isConclusiveAccountRead(next) ? next : null,
        });
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: ERROR_SOURCE });
        setResult({ basis: accountRef.current, account: null });
      });
  }, [signedIn]);

  if (!signedIn) return { settled: true, account };
  if (result === null) return { settled: false, account };
  return {
    settled: true,
    account:
      result.account !== null && result.basis === account
        ? result.account
        : account,
  };
}

export function OrgSharingRequirementNoticeHost(): JSX.Element | null {
  const available = useTelemetrySharingAvailable();
  if (!available) return null;
  return <OrgSharingRequirementNoticeController />;
}

function OrgSharingRequirementNoticeController(): JSX.Element | null {
  const { account: readAccount } = useCanopyCloudAccountState();
  const refresh = useEnforcementRefresh(readAccount);
  const [preferences, applyPreferences] = useNoticePreferences();
  const decision = useMemo(
    () =>
      refresh.settled
        ? decideOrgSharingNotice(refresh.account, preferences)
        : WAIT,
    [refresh.settled, refresh.account, preferences],
  );
  const optInPending = useNavigationStore(
    (state) => state.pendingPrivacyOptIn !== undefined,
  );
  const [active, setActive] = useState<OrgSharingRequirement | null>(null);
  const seedingRef = useRef(false);

  const seed = decision.kind === 'seed' ? decision.seen : null;
  useEffect(() => {
    if (seed === null || seedingRef.current) return;
    seedingRef.current = true;
    void window.api
      .savePreferences({ orgSharingNoticesSeen: seed })
      .then((saved) => {
        applyPreferences(pickNoticePreferences(saved));
      })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: ERROR_SOURCE });
      });
  }, [seed, applyPreferences]);

  const candidate = decision.kind === 'show' ? decision.requirement : null;
  useEffect(() => {
    if (active !== null || candidate === null || optInPending) return;
    const navigation = useNavigationStore.getState();
    if (navigation.pendingPrivacyOptIn !== undefined) return;
    navigation.setOrgSharingNoticeOpen(true);
    setActive(candidate);
  }, [active, candidate, optInPending]);

  useEffect(
    () => (): void => {
      useNavigationStore.getState().setOrgSharingNoticeOpen(false);
    },
    [],
  );

  const dismiss = useCallback((): void => {
    if (active === null) return;
    const entry = { [active.organizationId]: active.signature };
    setActive(null);
    if (preferences !== null) {
      applyPreferences({
        ...preferences,
        orgSharingNoticesSeen: {
          ...preferences.orgSharingNoticesSeen,
          ...entry,
        },
      });
    }
    useNavigationStore.getState().setOrgSharingNoticeOpen(false);
    void window.api
      .savePreferences({ orgSharingNoticesSeen: entry })
      .catch((error: unknown) => {
        reportClientAppError(error, { source: ERROR_SOURCE });
      });
  }, [active, preferences, applyPreferences]);

  useCurrentUiStateReporter(
    'orgSharingNotice',
    active === null
      ? null
      : {
          open: true,
          organizationId: active.organizationId,
          requiredScopes: [...active.requiredScopes],
          queued: decision.kind === 'show' ? decision.remaining : 0,
        },
  );

  if (active === null) return null;
  return (
    <OrgSharingRequirementNotice
      organizationName={active.organizationName}
      requiredScopes={active.requiredScopes}
      onDismiss={dismiss}
    />
  );
}
