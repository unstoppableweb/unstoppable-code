import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isManagedDelegationOffered } from '@canopy/core-runtime/storage';
import { useRemoteControlStore } from '@/stores/remoteControlStore';
import { type JSX, useEffect, useState } from 'react';
import type { PreferencesLoadResult } from '@canopy/desktop-shared/types';
import { ManagedDelegationSettings } from './ManagedDelegationSettings';
import { DesktopLabsSettingsSection } from './hosted/DesktopLabsSettingsSection';
import { OneWindowRow } from './OneWindowSection';
import { RendererCodeCacheRow } from './RendererCodeCacheSection';
import { SettingsLoading, SettingsPage } from './SettingsLayout';
import { holdsStoredPreferences } from './stored-preference-reads';

const PAGE_TITLE = 'Labs';

export function ExperimentsTab(): JSX.Element {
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
  const [delegationRead, setDelegationRead] = useState(0);

  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((prefs) => {
        if (cancelled) {
          return;
        }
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
            {localWindow && <OneWindowRow />}
            <RendererCodeCacheRow />
          </>
        }
      />

      <ManagedDelegationSettings
        available={isManagedDelegationOffered()}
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
