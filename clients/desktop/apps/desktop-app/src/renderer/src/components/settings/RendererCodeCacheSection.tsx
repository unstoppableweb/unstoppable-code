import {
  type JSX,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import {
  ErrorBanner,
  Notice,
  NoticeButton,
  SettingsMarkLabel,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { RocketLaunchIcon } from '@canopy/ui-shared/icons/AppIcons';
import { brandText } from '@/lib/brand';
import { SettingsRow } from './SettingsLayout';

const SAVE_ERROR_MESSAGE = 'Could not save this setting. Try again.';
const LABEL = 'Keep app code ready';
const TOGGLE_ID = 'settings-renderer-code-cache-toggle';
const FELL_BACK_MESSAGE =
  "This was turned off because windows couldn't open this way.";
const SWITCH_BACK_FAILED_MESSAGE =
  "This is still on because saved window state couldn't be moved back. Turn it off to try again.";

/**
 * Settings › Labs › Keep app code ready, a row in the Experiments box.
 *
 * The switch persists `PreferencesData.rendererCodeCacheSchemeEnabled`.
 * The change applies at the next launch: main then moves the app's saved
 * window state to the new way of loading before any window opens. When the
 * saved value differs from what this launch runs with, the row offers the
 * app's existing restart. If a launch could not open its windows this way,
 * main turns the setting back off and the row says so. If a launch could not
 * move the saved state back after the setting was turned off, main turns it
 * back on (it stays on until the user turns it off again) and the row says
 * that instead. The save is optimistic and rolls back to the last persisted
 * value if it fails.
 */
export function RendererCodeCacheRow(): JSX.Element {
  const [enabled, setEnabled] = useState(false);
  const [active, setActive] = useState(false);
  const [fellBack, setFellBack] = useState(false);
  const [switchBackFailed, setSwitchBackFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [restartUnavailable, setRestartUnavailable] = useState(false);
  const enabledRef = useRef(enabled);
  const descriptionId = useId();

  useEffect(() => {
    let cancelled = false;
    void window.api
      .loadPreferences()
      .then((prefs) => {
        if (cancelled) return;
        const next = prefs.rendererCodeCacheSchemeEnabled === true;
        setEnabled(next);
        enabledRef.current = next;
        setActive(prefs.__rendererCodeCacheSchemeActive === true);
        setFellBack(prefs.__rendererCodeCacheSchemeFellBack === true);
        setSwitchBackFailed(
          prefs.__rendererCodeCacheSchemeSwitchBackFailed === true,
        );
        setLoaded(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        if (!cancelled) setLoaded(true);
      });
    return (): void => {
      cancelled = true;
    };
  }, []);

  const handleToggle = useCallback((next: boolean): void => {
    const previous = enabledRef.current;
    setEnabled(next);
    enabledRef.current = next;
    setSaving(true);
    setSaveError(null);
    setRestartUnavailable(false);
    void window.api
      .savePreferences({ rendererCodeCacheSchemeEnabled: next })
      .then((prefs) => {
        const committed = prefs.rendererCodeCacheSchemeEnabled === true;
        setEnabled(committed);
        enabledRef.current = committed;
      })
      .catch((error: unknown) => {
        setEnabled(previous);
        enabledRef.current = previous;
        if (toAppError(resolveClientAppError(error)))
          setSaveError(SAVE_ERROR_MESSAGE);
      })
      .finally(() => {
        setSaving(false);
      });
  }, []);

  const handleRestart = useCallback((): void => {
    void window.api
      .restartApp()
      .then((scheduled) => {
        if (!scheduled) setRestartUnavailable(true);
      })
      .catch((error: unknown) => {
        reportClientAppError(error);
        setRestartUnavailable(true);
      });
  }, []);

  const restartNeeded = loaded && enabled !== active;

  return (
    <SettingsRow
      label={
        <SettingsMarkLabel
          mark={<RocketLaunchIcon size="md" className="shrink-0" />}
          title={LABEL}
          subtitle={
            <span id={descriptionId}>
              Windows open sooner after the first launch.
            </span>
          }
        />
      }
      htmlFor={TOGGLE_ID}
      dataTestId="settings-renderer-code-cache"
      control={
        <ToggleSwitch
          id={TOGGLE_ID}
          checked={enabled}
          disabled={!loaded || saving}
          label={LABEL}
          describedBy={descriptionId}
          onChange={handleToggle}
          dataTestId="renderer-code-cache-toggle"
        />
      }
    >
      {saveError && (
        <div data-testid="renderer-code-cache-error">
          <ErrorBanner
            errorSource="renderer-code-cache-section-save"
            className=""
            error={saveError}
          />
        </div>
      )}
      {fellBack && !enabled && (
        <Notice intent="attention" data-testid="renderer-code-cache-fell-back">
          {FELL_BACK_MESSAGE}
        </Notice>
      )}
      {switchBackFailed && enabled && (
        <Notice
          intent="attention"
          data-testid="renderer-code-cache-switch-back-failed"
        >
          {SWITCH_BACK_FAILED_MESSAGE}
        </Notice>
      )}
      {restartNeeded && (
        <Notice
          intent="neutral"
          data-testid="renderer-code-cache-restart"
          actions={
            restartUnavailable ? undefined : (
              <NoticeButton
                variant="primary"
                onClick={handleRestart}
                data-testid="renderer-code-cache-restart-button"
              >
                Restart
              </NoticeButton>
            )
          }
        >
          {restartUnavailable
            ? `Quit and reopen ${brandText.appName} to apply this change.`
            : `Restart ${brandText.appName} to apply this change.`}
        </Notice>
      )}
    </SettingsRow>
  );
}
