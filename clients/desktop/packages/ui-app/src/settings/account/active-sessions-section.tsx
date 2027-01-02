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
  Button,
  ErrorBanner,
  ErrorState,
  SettingsListItemRow,
  SettingsMarkLabel,
  SettingsRowsGroup,
  SettingsRowsSection,
} from '@canopy/ui-shared/components';
import {
  ApplePlatformIcon,
  LaptopIcon,
  LinuxPlatformIcon,
  WindowsPlatformIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { formatDate } from '@canopy/ui-shared/lib';
import type { UserApiKeyListItem } from '@canopy/protocol/settings/account';
import { useSettingsClient, useSettingsPrivacy } from '../host';
import { useSettingsErrorCopy } from '../errors';
import type { SettingsFailure } from '../errors';
import { withPrivacyClass } from './privacy-class';

export const DESKTOP_SESSION_SOURCE = 'OAUTH_DESKTOP';

type SessionPlatform = 'mac' | 'windows' | 'linux' | 'unknown';

export function sessionComputerName(keyName: string): string {
  const match = /\(([^()]+)\)\s*$/.exec(keyName);
  return match?.[1]?.trim() || keyName;
}

export function sessionPlatform(computerName: string): SessionPlatform {
  const name = computerName.toLowerCase();
  if (/mac|imac|\.local$/.test(name)) return 'mac';
  if (/^(desktop|laptop|win)-|windows/.test(name)) return 'windows';
  if (/linux|ubuntu|debian|fedora|arch/.test(name)) return 'linux';
  return 'unknown';
}

function sessionMark(platform: SessionPlatform): JSX.Element {
  if (platform === 'mac')
    return <ApplePlatformIcon size="md" className="shrink-0" />;
  if (platform === 'windows')
    return <WindowsPlatformIcon size="sm" className="shrink-0" />;
  if (platform === 'linux')
    return <LinuxPlatformIcon size="md" className="shrink-0" />;
  return <LaptopIcon size="md" className="shrink-0" />;
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

export function sessionLastActive(
  lastUsedAt: string | null,
  now: number = Date.now(),
): string {
  if (!lastUsedAt) return 'Not used yet';
  const then = new Date(lastUsedAt).getTime();
  if (then <= 0) return 'Not used yet';
  const minutes = Math.floor((now - then) / 60_000);
  if (!Number.isFinite(then) || minutes < 1) return 'Active now';
  if (minutes < 60) return `Last active ${plural(minutes, 'minute')}`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `Last active ${plural(hours, 'hour')}`;
  const days = Math.floor(hours / 24);
  if (days === 1) return 'Last active yesterday';
  if (days < 7) return `Last active ${plural(days, 'day')}`;
  if (days < 31) return `Last active ${plural(Math.floor(days / 7), 'week')}`;
  return `Last active ${formatDate(lastUsedAt)}`;
}

export function ActiveSessionsSection(): JSX.Element | null {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('active-sessions-section');
  const { blockClassName } = useSettingsPrivacy();
  const [sessions, setSessions] = useState<UserApiKeyListItem[]>([]);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [endingId, setEndingId] = useState<string | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [retrying, setRetrying] = useState(false);
  const labelId = useId();
  const readRef = useRef(0);

  const load = useCallback(async (): Promise<void> => {
    const read = ++readRef.current;
    try {
      const keys = await client.read('account.apiKeys.list', {});
      if (read !== readRef.current) return;
      setSessions(keys.filter((key) => key.source === DESKTOP_SESSION_SOURCE));
      setLoadError(null);
    } catch (err: unknown) {
      if (read !== readRef.current) return;
      setLoadError(errorCopy.loadFailure(err));
    } finally {
      if (read === readRef.current) setRetrying(false);
    }
  }, [client, errorCopy]);

  useEffect(() => {
    const timeoutId = window.setTimeout(() => {
      void load();
    }, 0);
    return (): void => {
      window.clearTimeout(timeoutId);
      readRef.current += 1;
    };
  }, [load]);

  const retry = (): void => {
    setRetrying(true);
    void load();
  };

  const end = async (id: string): Promise<void> => {
    try {
      setEndingId(id);
      setError(null);
      await client.write('account.apiKeys.revoke', { apiKeyId: id });
      setSessions((prev) => prev.filter((session) => session.id !== id));
      setPendingId(null);
      void load();
    } catch (err: unknown) {
      setError(
        errorCopy.actionFailure(err, { action: 'terminate the session' }),
      );
    } finally {
      setEndingId(null);
    }
  };

  if (loadError !== null) {
    return (
      <SettingsRowsSection
        title="Active sessions"
        dataTestId="account-sessions-section"
      >
        <ErrorState
          space="panel"
          testId="account-sessions-load-error"
          retryTestId="account-sessions-retry"
          message={loadError.copy}
          details={loadError.details}
          retrying={retrying}
          onRetry={retry}
        />
      </SettingsRowsSection>
    );
  }
  if (sessions.length === 0) return null;
  return (
    <SettingsRowsSection
      title="Active sessions"
      dataTestId="account-sessions-section"
    >
      <SettingsRowsGroup dataTestId="account-sessions-rows">
        {sessions.map((session, index) => {
          const computer = sessionComputerName(session.name);
          const actionId = `${labelId}-${index}-action`;
          const computerId = `${labelId}-${index}-computer`;
          const pending = pendingId === session.id;
          const ending = endingId === session.id;
          return (
            <SettingsListItemRow
              key={session.id}
              label={
                <SettingsMarkLabel
                  mark={sessionMark(sessionPlatform(computer))}
                  title={
                    <span
                      id={computerId}
                      className={withPrivacyClass(
                        'block truncate',
                        blockClassName,
                      )}
                      title={computer}
                    >
                      {computer}
                    </span>
                  }
                  subtitle={sessionLastActive(session.lastUsedAt)}
                />
              }
              dataTestId={`account-session-${session.id}`}
              control={
                pending ? (
                  <>
                    <Button
                      size="compact"
                      variant="destructive"
                      onClick={() => void end(session.id)}
                      loading={ending}
                      loadingLabel="Terminating…"
                      loadingSpinnerOnly
                    >
                      Terminate
                    </Button>
                    <Button
                      size="compact"
                      onClick={() => setPendingId(null)}
                      disabled={ending}
                    >
                      Cancel
                    </Button>
                  </>
                ) : (
                  <Button
                    size="compact"
                    variant="ghost"
                    onClick={() => setPendingId(session.id)}
                    aria-labelledby={`${actionId} ${computerId}`}
                    data-testid={`account-session-end-${session.id}`}
                  >
                    <span id={actionId}>Terminate</span>
                  </Button>
                )
              }
            />
          );
        })}
      </SettingsRowsGroup>
      {error !== null ? (
        <ErrorBanner
          errorSource="active-sessions-section"
          className=""
          error={error.copy}
          details={error.details}
        />
      ) : null}
    </SettingsRowsSection>
  );
}
