import { PersonalCatalogSettings } from './PersonalCatalogSettings';
import {
  type JSX,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import type {
  CanopyCloudAccountPublicState,
  TelemetrySharingPreferences,
  TelemetrySharingVisibility,
} from '@canopy/desktop-shared/types';
import { useCanopyCloudCredentialUsable } from '@/hooks/useCanopyCloudConnected';
import { useTelemetrySyncStatus } from '@/hooks/useTelemetrySyncStatus';
import {
  useWorkspaceContext,
  useWorkspaceContextStore,
} from '@/stores/workspaceContextStore';
import {
  useCloudAccountAvailable,
  useTelemetrySharingAvailable,
} from '@/lib/cloud-account';
import { CanopyCloudAccountSection } from './CanopyCloudAccountSection';
import { openCloudAccountSettings } from '@/lib/navigation/settings-destinations';
import { Button, EmptyState } from '@canopy/ui-shared/components';
import { PrivacyIcon } from '@canopy/ui-shared/icons/AppIcons';
import {
  TRY_AGAIN_LABEL,
  TRYING_AGAIN_LABEL,
} from '@canopy/ui-shared/primitives/useRetry';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import {
  CloudSyncStatus,
  cloudSyncProblem,
  type CloudSyncProblem,
} from './CloudSyncStatus';
import { TelemetrySharingControls } from './TelemetrySharingControls';
import { SettingsGroup, SettingsPage, SettingsSection } from './SettingsLayout';
import {
  DEFAULT_TELEMETRY_SHARING,
  resolveAvailableTelemetryScopes,
  resolveTelemetryScopeDescriptions,
} from './telemetry-sharing';
import { resolveTelemetryLocks } from './telemetryLocks';
import { useHostedSettingsAvailable } from './hosted/hosted-settings-availability';
import { UsageDataSection } from './UsageDataSection';

const UNLINKED_SCOPES: TelemetrySharingVisibility[] =
  resolveAvailableTelemetryScopes(null);

export function PrivacyTab(): JSX.Element {
  const [sharing, setSharing] = useState<TelemetrySharingPreferences>(
    DEFAULT_TELEMETRY_SHARING,
  );
  const [availableScopes, setAvailableScopes] =
    useState<TelemetrySharingVisibility[]>(UNLINKED_SCOPES);
  const [account, setAccount] = useState<CanopyCloudAccountPublicState | null>(
    null,
  );
  const workspaceContext = useWorkspaceContext();
  const contextOrganizations = useWorkspaceContextStore(
    (store) => store.state.organizations,
  );
  const [loaded, setLoaded] = useState(false);
  const sharingRef = useRef<TelemetrySharingPreferences>(sharing);
  const syncStatus = useTelemetrySyncStatus();
  const [retriedProblem, setRetriedProblem] = useState<CloudSyncProblem | null>(
    null,
  );
  const retrySync = useCallback((problem: CloudSyncProblem): void => {
    setRetriedProblem(problem);
    void window.api.telemetrySync
      .syncNow()
      .catch((error: unknown) => {
        reportClientAppError(error);
      })
      .finally(() => setRetriedProblem(null));
  }, []);

  const cloudCredentialUsable = useCanopyCloudCredentialUsable();
  const hostedSettingsAvailable = useHostedSettingsAvailable();
  const cloudAccountAvailable = useCloudAccountAvailable();
  const telemetrySharingAvailable = useTelemetrySharingAvailable();

  useEffect(() => {
    sharingRef.current = sharing;
  }, [sharing]);

  const applyAccountLocks = useCallback(
    (next: CanopyCloudAccountPublicState | null): void => {
      setAvailableScopes(resolveAvailableTelemetryScopes(next));
      setAccount(next);
    },
    [],
  );
  const { locked, lockTooltip, blockedTooltip, organizationName } = useMemo(
    () => resolveTelemetryLocks(account, workspaceContext),
    [account, workspaceContext],
  );
  const sharingOn =
    Object.values(sharing).some((scope) => scope !== 'off') ||
    syncStatus?.sharingActive === true;
  const scopeDescriptions = useMemo(
    () =>
      resolveTelemetryScopeDescriptions(workspaceContext, contextOrganizations),
    [workspaceContext, contextOrganizations],
  );

  const loadAccount = useCallback((): (() => void) => {
    let cancelled = false;
    void window.api
      .loadCanopyCloudAccount()
      .then((next) => {
        if (!cancelled) {
          applyAccountLocks(next);
        }
      })
      .catch(() => {
        if (!cancelled) {
          applyAccountLocks(null);
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, [applyAccountLocks]);

  const loadSharing = useCallback((): (() => void) => {
    let cancelled = false;
    void window.api.loadPreferences().then((prefs) => {
      if (cancelled) {
        return;
      }
      setSharing(prefs.telemetrySharing);
      setLoaded(true);
    });
    return (): void => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const cancelSharing = loadSharing();
    const cancelAccount = loadAccount();
    return (): void => {
      cancelSharing();
      cancelAccount();
    };
  }, [loadSharing, loadAccount]);

  useEffect(() => {
    let cancelSharing: (() => void) | undefined;
    let cancelAccount: (() => void) | undefined;
    const unsubscribe = window.api.onPreferencesChanged(() => {
      cancelSharing?.();
      cancelAccount?.();
      cancelSharing = loadSharing();
      cancelAccount = loadAccount();
    });
    return (): void => {
      cancelSharing?.();
      cancelAccount?.();
      unsubscribe();
    };
  }, [loadSharing, loadAccount]);

  useEffect(() => {
    let cancelled = false;
    void window.api
      .refreshCanopyCloudEnforcedSettings()
      .then((next) => {
        if (!cancelled) {
          applyAccountLocks(next);
        }
      })
      .catch(() => {});
    return (): void => {
      cancelled = true;
    };
  }, [applyAccountLocks]);

  const handleChange = useCallback(
    (next: TelemetrySharingPreferences): void => {
      const previous = sharingRef.current;
      setSharing(next);
      void window.api.savePreferences({ telemetrySharing: next }).catch(() => {
        setSharing(previous);
      });
    },
    [],
  );

  if (!telemetrySharingAvailable) {
    return (
      <SettingsPage title="Privacy" dataTestId="settings-tab-privacy">
        <EmptyState
          testId="settings-privacy-local-only"
          art={PrivacyIcon}
          title="Usage data, error reports, and activity sharing are off in this build."
          titleWeight="normal"
        />
      </SettingsPage>
    );
  }

  const syncProblem =
    retriedProblem ??
    (sharingOn ? cloudSyncProblem(syncStatus, cloudCredentialUsable) : null);
  let syncProblemAction: JSX.Element | undefined;
  if (syncProblem?.fix === 'sign-in') {
    syncProblemAction = (
      <Button
        size="compact"
        variant="secondary"
        onClick={() => openCloudAccountSettings()}
        data-testid="settings-cloud-sync-status-sign-in"
      >
        Log in
      </Button>
    );
  } else if (syncProblem?.fix === 'try-again') {
    syncProblemAction = (
      <Button
        size="compact"
        variant="secondary"
        onClick={() => retrySync(syncProblem)}
        loading={retriedProblem !== null}
        loadingLabel={TRYING_AGAIN_LABEL}
        data-testid="settings-cloud-sync-status-try-again"
      >
        {TRY_AGAIN_LABEL}
      </Button>
    );
  }

  return (
    <SettingsPage title="Privacy" dataTestId="settings-tab-privacy">
      {!hostedSettingsAvailable && cloudAccountAvailable && (
        <SettingsSection title="Cloud sync">
          <SettingsGroup>
            <CanopyCloudAccountSection />
          </SettingsGroup>
        </SettingsSection>
      )}

      {!hostedSettingsAvailable && <PersonalCatalogSettings />}

      <UsageDataSection>
        <TelemetrySharingControls
          value={sharing}
          rawValue={sharing}
          onChange={handleChange}
          availableScopes={availableScopes}
          disabled={!loaded}
          locked={locked}
          lockTooltip={lockTooltip}
          blockedTooltip={blockedTooltip}
          lockOrganizationName={organizationName}
          scopeDescriptions={scopeDescriptions}
          status={
            syncStatus && sharingOn && retriedProblem === null ? (
              <CloudSyncStatus
                status={syncStatus}
                cloudConnected={cloudCredentialUsable}
              />
            ) : undefined
          }
          problem={
            syncProblem === null
              ? undefined
              : { message: syncProblem.message, action: syncProblemAction }
          }
        />
      </UsageDataSection>
    </SettingsPage>
  );
}
