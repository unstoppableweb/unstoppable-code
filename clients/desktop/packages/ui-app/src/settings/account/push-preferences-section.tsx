'use client';

import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type JSX,
} from 'react';
import {
  SettingsRowFailureActions,
  SettingsRowFailureText,
  type SettingsRowFailure,
  SettingsMarkLabel,
  SettingsRowsRow,
  ToggleSwitch,
} from '@canopy/ui-shared/components';
import { Smartphone } from '@canopy/ui-shared/icons/AppIcons';
import { useSettingsClient } from '../host';
import { settingsRowFailureCopy, useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';

const PUSH_PREFERENCES_ERROR_SCOPE = 'settings.account.push-preferences';

const LABEL = 'On your phone';

function readPushEnabled(value: unknown): boolean | null {
  if (typeof value !== 'object' || value === null) return null;
  const record: Record<string, unknown> = { ...value };
  return typeof record.pushEnabled === 'boolean' ? record.pushEnabled : null;
}

export function PushNotificationsRow(): JSX.Element {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy(PUSH_PREFERENCES_ERROR_SCOPE);
  const switchId = useId();
  const [pushEnabled, setPushEnabled] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [loadAttempt, setLoadAttempt] = useState(0);
  const mounted = useRef(true);
  const savesRef = useRef(0);

  useEffect(() => {
    mounted.current = true;
    return (): void => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    let active = true;
    const saves = savesRef.current;
    const current = (): boolean => active && saves === savesRef.current;
    const load = async (): Promise<void> => {
      try {
        const body = await client.read('account.notifications.push.read', {});
        const value = readPushEnabled(body);
        if (!current()) return;
        if (value === null) {
          throw new Error('Invalid push notification preferences response');
        }
        setPushEnabled(value);
        setLoadError(null);
      } catch (caught: unknown) {
        if (current()) setLoadError(errorCopy.loadFailure(caught));
      } finally {
        if (active) setLoading(false);
      }
    };
    void load();
    return (): void => {
      active = false;
    };
  }, [client, errorCopy, loadAttempt]);

  const retryLoad = useCallback((): void => {
    setLoadError(null);
    setLoading(true);
    setLoadAttempt((attempt) => attempt + 1);
  }, []);

  const handleToggle = useCallback(
    async (next: boolean): Promise<void> => {
      const previous = pushEnabled;
      setPushEnabled(next);
      setSaving(true);
      setError(null);
      try {
        const body = await client.write('account.notifications.push.update', {
          pushEnabled: next,
        });
        const value = readPushEnabled(body);
        savesRef.current += 1;
        if (!mounted.current) return;
        setPushEnabled(value ?? next);
      } catch (caught: unknown) {
        if (!mounted.current) return;
        setPushEnabled(previous);
        setError(
          errorCopy.actionFailure(caught, {
            action: 'save notification settings',
          }),
        );
      } finally {
        setSaving(false);
      }
    },
    [client, errorCopy, pushEnabled],
  );

  const failed = loadError ?? error;
  const failure: SettingsRowFailure | null =
    failed === null
      ? null
      : {
          message: settingsRowFailureCopy(failed.copy),
          errorSource:
            loadError === null
              ? 'push-preferences-section'
              : 'push-preferences-section-load',
          details: failed.details,
          onRetry: loadError === null ? undefined : retryLoad,
        };
  return (
    <SettingsRowsRow
      label={
        <SettingsMarkLabel
          mark={<Smartphone size="md" />}
          title={LABEL}
          subtitle={
            failure === null ? (
              'On devices where you are signed in.'
            ) : (
              <SettingsRowFailureText failure={failure} />
            )
          }
        />
      }
      htmlFor={loadError === null ? switchId : undefined}
      dataTestId="account-push-preferences"
      control={
        <>
          {failure === null ? null : (
            <SettingsRowFailureActions failure={failure} />
          )}
          {loadError === null ? (
            <ToggleSwitch
              id={switchId}
              checked={pushEnabled && !loading}
              busy={loading}
              disabled={loading || saving}
              label={LABEL}
              dataTestId="account-push-toggle"
              onChange={(next) => void handleToggle(next)}
            />
          ) : null}
        </>
      }
    />
  );
}

export const PushPreferencesSection = PushNotificationsRow;
