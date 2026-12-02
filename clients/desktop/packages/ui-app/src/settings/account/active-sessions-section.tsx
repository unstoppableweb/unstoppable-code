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

/** The key source of a desktop app's sign-in: one per signed-in computer. */
export const DESKTOP_SESSION_SOURCE = 'OAUTH_DESKTOP';

type SessionPlatform = 'mac' | 'windows' | 'linux' | 'unknown';

/**
 * A desktop sign-in is named `{app} ({computer name})`. The computer's name
 * is what tells two sessions apart, so it is the row's title.
 */
export function sessionComputerName(keyName: string): string {
  const match = /\(([^()]+)\)\s*$/.exec(keyName);
  return match?.[1]?.trim() || keyName;
}

/**
 * The computer's system, read from its name. The server does not record the
 * system, so this is a guess from the names each one gives a computer by
 * default; anything else shows the plain computer icon.
 */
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
    // A solid square that fills its box: one step down, so it carries the
    // same weight as the other marks, which are drawn about 13px tall.
    return <WindowsPlatformIcon size="sm" className="shrink-0" />;
  if (platform === 'linux')
    return <LinuxPlatformIcon size="md" className="shrink-0" />;
  return <LaptopIcon size="md" className="shrink-0" />;
}

function plural(count: number, unit: string): string {
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/**
 * The row's one line: when the computer last used the account, in everyday
 * words ("Last active 2 hours ago", "Last active yesterday"), and the date
 * once it is more than a month back.
 */
export function sessionLastActive(
  lastUsedAt: string | null,
  now: number = Date.now(),
): string {
  if (!lastUsedAt) return 'Not used yet';
  const then = new Date(lastUsedAt).getTime();
  // A zero timestamp is "never", not New Year's Day 1970.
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

/**
 * The Account page's Active sessions section: one row per computer signed in
 * to the account through the desktop app, with Terminate for each. Hidden
 * until there is a session to show.
 *
 * A list that could not be read is not an account with no sessions: the
 * section then shows under its title, with the failure and Try again in the
 * list's place. Nothing else on the page lists these sessions.
 */
export function ActiveSessionsSection(): JSX.Element | null {
  const client = useSettingsClient();
  const errorCopy = useSettingsErrorCopy('active-sessions-section');
  const { blockClassName } = useSettingsPrivacy();
  const [sessions, setSessions] = useState<UserApiKeyListItem[]>([]);
  const [pendingId, setPendingId] = useState<string | null>(null);
  const [endingId, setEndingId] = useState<string | null>(null);
  const [error, setError] = useState<SettingsFailure | null>(null);
  // The last read of the list failed: the rows are not known.
  const [loadError, setLoadError] = useState<SettingsFailure | null>(null);
  const [retrying, setRetrying] = useState(false);
  const labelId = useId();
  // Counts the reads: only the newest one's answer is used.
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
      // A page kept alive hidden reads again when it shows, so a read still
      // out is dropped: that newer read answers for it, and ends a retry.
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
      // A read that started before the session ended may still list it, and
      // would put it back. Reading again makes every earlier read stale.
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
                    // Named "Terminate <computer>" from its own text and the
                    // blocked name: session replay records an `aria-label`
                    // as written, and a blocked element keeps no attributes.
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
