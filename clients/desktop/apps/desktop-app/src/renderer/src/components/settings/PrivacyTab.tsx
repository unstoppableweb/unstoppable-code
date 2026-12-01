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

/**
 * Persistent Settings → Privacy surface. Lets the user review the telemetry
 * data disclosure and change the per-data-type sharing visibility at any time.
 * Follows the load → optimistic-set → save → rollback pattern.
 *
 * Scopes the SELECTED organization enforces are locked: they display at the
 * enforced value (`Organization` when required, `Off` when prohibited), their
 * selector is disabled, and a tooltip names the org. Locks are display only
 * and follow the workspace context: in Personal nothing is locked, and the
 * saved preference always holds the member's own choice (CAN-3459). Main
 * enforces each org's policy per item against the org that owns the work, and
 * broadcasts `preferencesChanged` when enforcement changes, which this tab
 * subscribes to so the locks update live after sign-in or re-probe. On mount it
 * also kicks off an on-demand server re-probe so the locks are current the
 * moment the user opens the tab, rather than up to one re-probe interval stale.
 *
 * The page is one box (Settings redesign, 2026-11-23): the row that lists
 * everything leaving this computer, the usage data switches (main resolves
 * their org prohibitions, see `UsageDataSection`), and Share activity, which
 * sets every kind of synced activity at once or, under Custom, each kind.
 *
 * With hosted account settings available, the cloud account row lives on the
 * hosted Account page and the personal-catalog choice on Public profile, so
 * this tab keeps only the box. Without them (the legacy layout) both still
 * show above it.
 */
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
  // Try again uploads what is waiting now. Main answers once the attempt has
  // finished and publishes the new status itself, so the row follows it: the
  // failure stays if the upload failed again, and goes if it went through.
  // While the attempt runs the row keeps the failure it was retrying, with
  // the button busy, so nothing in it moves.
  const [retriedProblem, setRetriedProblem] = useState<CloudSyncProblem | null>(
    null,
  );
  const retrySync = useCallback((problem: CloudSyncProblem): void => {
    setRetriedProblem(problem);
    void window.api.telemetrySync
      .syncNow()
      .catch((error: unknown) => {
        // The call itself did not run (a paired computer on an older
        // release refuses it): the row keeps its failure and Try again.
        reportClientAppError(error);
      })
      .finally(() => setRetriedProblem(null));
  }, []);

  // Merged into the sync status line below. `TelemetrySyncStatus` is network
  // truth only: main defers a credential-less flush WITHOUT recording an upload
  // error, so `lastSyncedAt` keeps reporting the last success while the queue
  // grows. Tracked separately from the org-lock account read above so a
  // sign-in/sign-out re-read can't disturb the enforced-scope locks.
  const cloudCredentialUsable = useCanopyCloudCredentialUsable();
  const hostedSettingsAvailable = useHostedSettingsAvailable();
  const cloudAccountAvailable = useCloudAccountAvailable();
  const telemetrySharingAvailable = useTelemetrySharingAvailable();

  useEffect(() => {
    sharingRef.current = sharing;
  }, [sharing]);

  // Derive the selectable scopes from an account snapshot and keep the account
  // so the lock map can follow the selected context. A null account is the
  // unlinked/unreadable fallback (off/private, nothing locked).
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
  // The sync status only means something while some activity is shared: by
  // the person's own choice, or because an organization requires it. The
  // second leaves the person's choices off while uploads keep running, and
  // the sync service is what reports it.
  const sharingOn =
    Object.values(sharing).some((scope) => scope !== 'off') ||
    syncStatus?.sharingActive === true;
  const scopeDescriptions = useMemo(
    () =>
      resolveTelemetryScopeDescriptions(workspaceContext, contextOrganizations),
    [workspaceContext, contextOrganizations],
  );

  // Each loader returns a cancel function. Calling it before the in-flight
  // request resolves drops that response, so a superseded or post-unmount load
  // can't overwrite newer state out of order.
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
        // Unlinked or unreadable account — reset to the off/private fallback so
        // a transient failure after a successful load can't leave stale locks.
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

  // Re-render locked/forced values when the main process applies org-enforced
  // settings (e.g. after sign-in or a periodic re-probe). Cancel any prior
  // in-flight reload before starting a new one so the latest result wins.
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

  // On mount, re-probe the account against the server so org-enforced locks
  // reflect the latest state without waiting for the periodic background
  // re-probe. Apply the returned account directly: enforcement that only
  // updates the lock map (a scope already at `organization`) doesn't change a
  // pref value and so won't broadcast `preferencesChanged`, meaning the
  // subscription above isn't enough on its own. Offline/signed-out resolves to
  // the cached state, so the cached locks from loadAccount() stay put.
  useEffect(() => {
    let cancelled = false;
    void window.api
      .refreshCanopyCloudEnforcedSettings()
      .then((next) => {
        if (!cancelled) {
          applyAccountLocks(next);
        }
      })
      .catch(() => {
        // Keep the cached locks already shown by loadAccount().
      });
    return (): void => {
      cancelled = true;
    };
  }, [applyAccountLocks]);

  const handleChange = useCallback(
    (next: TelemetrySharingPreferences): void => {
      const previous = sharingRef.current;
      setSharing(next);
      void window.api.savePreferences({ telemetrySharing: next }).catch(() => {
        // Roll back the optimistic update if persistence failed.
        setSharing(previous);
      });
    },
    [],
  );

  // A local-only build sends no usage data and syncs no activity, so there is
  // nothing to choose here. The line names what a person would otherwise look
  // for, in the words of the Settings Version row.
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

  // A sync that is not getting through is the Share activity row's subtitle.
  const syncProblem =
    retriedProblem ??
    (sharingOn ? cloudSyncProblem(syncStatus, cloudCredentialUsable) : null);
  // Its fix sits beside the control. A failed upload that main discarded has
  // none, so its message stands alone.
  let syncProblemAction: JSX.Element | undefined;
  if (syncProblem?.fix === 'sign-in') {
    syncProblemAction = (
      <Button
        size="compact"
        variant="secondary"
        onClick={() => openCloudAccountSettings()}
        data-testid="settings-cloud-sync-status-sign-in"
      >
        Sign in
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
      {/* No hosted account to sync with in a local-only build. */}
      {!hostedSettingsAvailable && cloudAccountAvailable && (
        <SettingsSection title="Cloud sync">
          <SettingsGroup>
            <CanopyCloudAccountSection />
          </SettingsGroup>
        </SettingsSection>
      )}

      {/* Its own section, and nothing while its flag is off. */}
      {!hostedSettingsAvailable && <PersonalCatalogSettings />}

      {/* One box: everything that leaves this computer, the flows the
          product works without, and Share activity (the sync status sits
          under its subtitle). */}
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
