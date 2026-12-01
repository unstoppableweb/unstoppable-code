import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { type JSX, useEffect, useState } from 'react';
import type { PreferencesLoadResult } from '@canopy/desktop-shared/types';
import { ManagedDelegationSettings } from './ManagedDelegationSettings';
import { DesktopLabsSettingsSection } from './hosted/DesktopLabsSettingsSection';
import { isDesktopSharedSidebarEnabled } from '@/components/sidebar/desktop-shared-sidebar-flag';
import { ActivityCardSettingsRow } from './ActivityCardSettingsRow';
import { OneWindowRow } from './OneWindowSection';
import { RendererCodeCacheRow } from './RendererCodeCacheSection';
import { SettingsLoading, SettingsPage } from './SettingsLayout';
import { holdsStoredPreferences } from './stored-preference-reads';

const PAGE_TITLE = 'Labs';

/**
 * Settings › Labs (redesign 2026-11-23): experiments only. Each lives here
 * until it ships, then becomes a normal setting or goes away.
 *
 * Experiments: the account's Labs experiments main lists, then the activity
 * card (a Labs choice that used to sit under Appearance; the sidebar style
 * is back there as a dropdown), the account proxy opt-in, one window for all computers (only
 * in a window that shows this computer) and faster window opening (device
 * preferences). Managed delegation follows, with its limits shown only while
 * it is on. Providers still in Labs are not here: Settings, Providers lists
 * every provider, with the Labs badge on those.
 */
export function ExperimentsTab(): JSX.Element {
  // The one-window switch belongs to the computer in front of the person,
  // so a window that shows another computer leaves it out.
  const [sharedSidebarEnabled] = useState(isDesktopSharedSidebarEnabled);
  const localWindow = useRemoteControlStore(
    (store) => store.context.mode === 'local',
  );
  const [delegationPreferences, setDelegationPreferences] = useState<
    Pick<
      PreferencesLoadResult,
      | 'managedDelegationMode'
      | 'managedDelegationMaxConcurrent'
      | 'managedDelegationMaxDepth'
      | 'managedDelegationLifetimeLimit'
      | 'managedDelegationModelPolicy'
      | '__managedDelegationRevocationIncomplete'
    >
  >({});
  const [loaded, setLoaded] = useState(false);
  // Counts the reads below: the delegation section takes each new one.
  const [delegationRead, setDelegationRead] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((prefs) => {
        if (cancelled) {
          return;
        }
        // Stand-ins are no answer: the delegation section would take a
        // made-up mode and model policy as stored, and the policy is saved
        // whole. It keeps what it has (off, with no policy row, when nothing
        // was read).
        if (!holdsStoredPreferences(prefs)) {
          setLoaded(true);
          return;
        }
        setDelegationPreferences({
          managedDelegationMode: prefs.managedDelegationMode,
          managedDelegationMaxConcurrent: prefs.managedDelegationMaxConcurrent,
          managedDelegationMaxDepth: prefs.managedDelegationMaxDepth,
          managedDelegationLifetimeLimit: prefs.managedDelegationLifetimeLimit,
          managedDelegationModelPolicy: prefs.managedDelegationModelPolicy,
          __managedDelegationRevocationIncomplete:
            prefs.__managedDelegationRevocationIncomplete,
        });
        setDelegationRead((read) => read + 1);
        setLoaded(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) {
          setLoaded(true);
        }
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  if (!loaded) {
    return (
      <SettingsPage title={PAGE_TITLE} dataTestId="settings-tab-experiments">
        <SettingsLoading />
      </SettingsPage>
    );
  }

  return (
    <SettingsPage title={PAGE_TITLE} dataTestId="settings-tab-experiments">
      <DesktopLabsSettingsSection
        trailingRows={
          <>
            <ActivityCardSettingsRow />
            {localWindow && sharedSidebarEnabled && <OneWindowRow />}
            <RendererCodeCacheRow />
          </>
        }
      />

      <ManagedDelegationSettings
        initialLifetimeLimit={
          delegationPreferences.managedDelegationLifetimeLimit
        }
        initialMaxDepth={delegationPreferences.managedDelegationMaxDepth}
        initialMaxConcurrent={
          delegationPreferences.managedDelegationMaxConcurrent
        }
        initialMode={delegationPreferences.managedDelegationMode ?? 'off'}
        initialModelPolicy={delegationPreferences.managedDelegationModelPolicy}
        initialRevocationIncomplete={
          delegationPreferences.__managedDelegationRevocationIncomplete
        }
        initialRead={delegationRead}
      />
    </SettingsPage>
  );
}
