import { type JSX, useEffect, useState } from 'react';
import {
  EmptyState,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { LayoutWindowIcon } from '@canopy/ui-shared/icons/AppIcons';
import type {
  DetectedApp,
  PreferencesData,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';
import {
  SettingsGroup,
  SettingsLoading,
  SettingsRow,
  SettingsSection,
} from './SettingsLayout';
import { useStoredPreference } from './stored-preference-reads';

const SECTION_TITLE = 'Open in';

function selectDisabledOpenApps(preferences: PreferencesData): string[] {
  return preferences.disabledOpenApps;
}

const CATEGORY_LABELS: Record<string, string> = {
  'file-manager': 'File manager',
  editor: 'Editor',
  terminal: 'Terminal',
  'git-gui': 'Git GUI',
};

/**
 * Settings › Files › Open in: a switch for each app found on this computer,
 * deciding whether it shows in the "Open in" menu. The list shows the cached
 * detection at once, then looks again for apps installed since, so there is
 * no Refresh button.
 */
export function OpenInAppsSection(): JSX.Element {
  const [apps, setApps] = useState<DetectedApp[] | null>(null);
  // Each switch saves the whole list of apps that are off, so the list is
  // only ever the one the host has stored: a switch made on an empty stand-in
  // would turn every other app back on.
  const disabled = useStoredPreference(
    selectDisabledOpenApps,
    'settings-open-in-apps-load',
  );
  const disabledApps = disabled.value;

  useEffect(() => {
    let cancelled = false;
    void window.api
      .detectApps()
      .then((detected) => {
        if (!cancelled) setApps(detected);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setApps([]);
      })
      .finally(() => {
        // Opening the list is the refresh: new installs show up here.
        void window.api
          .refreshDetectedApps()
          .then((detected) => {
            if (!cancelled) setApps(detected);
          })
          .catch((error: unknown) => {
            // The list keeps the detection it already shows.
            reportClientAppError(error);
          });
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  const toggleApp = (appId: string): void => {
    const stored = disabled.current();
    if (stored === null) return;
    const next = stored.includes(appId)
      ? stored.filter((id) => id !== appId)
      : [...stored, appId];
    // A save that fails puts the switch back on what is stored.
    void disabled.save(next, { disabledOpenApps: next });
  };

  return (
    <SettingsSection
      title={SECTION_TITLE}
      description='Which apps appear in the "Open in" menu.'
      dataTestId="settings-tab-applications"
    >
      {disabled.loadFailure !== null ? (
        // The list could not be read: one row says so, in place of switches
        // that would show every app as on.
        <SettingsGroup>
          <SettingsRow
            label={SECTION_TITLE}
            description={
              <SettingsRowFailureText failure={disabled.loadFailure} />
            }
            control={
              <SettingsRowFailureActions failure={disabled.loadFailure} />
            }
            dataTestId="settings-files-open-load-failed"
          />
        </SettingsGroup>
      ) : apps === null || disabledApps === null ? (
        <SettingsLoading rows={3} />
      ) : apps.length === 0 ? (
        <EmptyState
          testId="settings-applications-empty"
          art={LayoutWindowIcon}
          title={pt(uiText.applications.empty)}
          titleWeight="normal"
        />
      ) : (
        <SettingsGroup>
          {apps.map((appItem) => {
            const switchId = `settings-application-${appItem.id}`;
            return (
              <SettingsRow
                key={appItem.id}
                htmlFor={switchId}
                dataTestId={`settings-files-open-${appItem.id}`}
                label={
                  <SettingsMarkLabel
                    mark={
                      appItem.icon ? (
                        <img
                          src={appItem.icon}
                          alt=""
                          className="size-4 shrink-0"
                          draggable={false}
                        />
                      ) : null
                    }
                    title={appItem.name}
                    subtitle={
                      CATEGORY_LABELS[appItem.category] ?? appItem.category
                    }
                  />
                }
                control={
                  <ToggleSwitch
                    id={switchId}
                    checked={!disabledApps.includes(appItem.id)}
                    label={appItem.name}
                    dataTestId={`settings-files-open-toggle-${appItem.id}`}
                    onChange={() => toggleApp(appItem.id)}
                  />
                }
              />
            );
          })}
        </SettingsGroup>
      )}
    </SettingsSection>
  );
}
