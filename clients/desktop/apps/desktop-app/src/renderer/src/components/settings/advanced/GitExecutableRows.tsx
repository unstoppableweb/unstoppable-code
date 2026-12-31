import { type JSX, useEffect, useState } from 'react';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import type { GitExecutableStatus } from '@canopy/desktop-shared/types';
import { Button, Stack } from '@canopy/ui-shared/components';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { brandText } from '@/lib/brand';
import {
  GIT_LINUX_INSTALL_URL,
  LinuxGitInstallInstructions,
} from '../../startup/LinuxGitInstallInstructions';
import { SettingsRow } from '../SettingsLayout';

function formatGitExecutableVersion(version: string | null): string {
  if (!version) {
    return 'Git detected';
  }
  const normalizedVersion = version.replace(/^git version\s+/i, '').trim();
  return normalizedVersion ? `Git ${normalizedVersion}` : 'Git detected';
}

function isGitExecutablePlatform(): boolean {
  return (
    window.platform === 'win32' ||
    window.platform === 'darwin' ||
    window.platform === 'linux'
  );
}

/**
 * Settings › Advanced › Diagnostics › Git executable: the Git the app runs,
 * with its version, and Redetect and Browse to change it. Main validates the
 * executable; this only shows the {@link GitExecutableStatus} it returns, the
 * same status and recheck startup uses. On Linux without Git, a second row
 * shows how to install it.
 *
 * A validated executable picker, not a general PATH editor.
 */
export function GitExecutableRows(): JSX.Element | null {
  const supported = isGitExecutablePlatform();
  const executableName =
    window.platform === 'win32' ? 'git.exe' : 'Git executable';
  const [status, setStatus] = useState<GitExecutableStatus | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [failure, setFailure] = useState<InlineFailure | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!supported) return undefined;
    let cancelled = false;
    void window.api
      .getGitExecutableStatus()
      .then((next: GitExecutableStatus) => {
        if (!cancelled) setStatus(next);
      })
      .catch((error: unknown) => {
        // Non-fatal: the row shows the "not detected" state.
        reportClientAppError(error);
      });
    return (): void => {
      cancelled = true;
    };
  }, [supported]);

  async function redetect(): Promise<void> {
    setBusy(true);
    setMessage(null);
    setFailure(null);
    try {
      const next = await window.api.redetectGitExecutable();
      setStatus(next);
      setMessage(
        next.ready && next.path
          ? `Git was detected at ${next.path}.`
          : 'No valid Git installation was detected.',
      );
    } catch (error: unknown) {
      const appError = toAppError(resolveClientAppError(error));
      if (appError)
        setFailure(inlineFailure(appError, "Couldn't check for Git."));
    } finally {
      setBusy(false);
    }
  }

  async function browse(): Promise<void> {
    setBusy(true);
    setMessage(null);
    setFailure(null);
    try {
      const next = await window.api.browseGitExecutable();
      setStatus(next);
      if (next.ready && next.path) {
        setMessage(`Git was detected at ${next.path}.`);
      } else {
        setMessage(
          next.error
            ? `Select a valid ${executableName} file. ${next.error}`
            : `Select a valid ${executableName} file.`,
        );
      }
    } catch (error: unknown) {
      const appError = toAppError(resolveClientAppError(error));
      if (appError)
        setFailure(
          inlineFailure(
            appError,
            `Couldn't use the selected ${executableName}.`,
          ),
        );
    } finally {
      setBusy(false);
    }
  }

  if (!supported) return null;

  const currentPath = status?.path ?? null;
  let statusLine: string | null = null;
  let statusIsError = false;
  if (status) {
    if (status.ready) {
      statusLine = formatGitExecutableVersion(status.version);
    } else if (status.error) {
      statusLine = status.error;
      statusIsError = true;
    }
  }

  return (
    <>
      <SettingsRow
        label="Git executable"
        description={
          <span
            className="break-all font-mono"
            data-testid="settings-git-executable-path"
          >
            {currentPath ?? 'No Git executable detected'}
          </span>
        }
        dataTestId="settings-git-executable-section"
        control={
          <>
            <Button
              size="compact"
              variant="secondary"
              onClick={() => void redetect()}
              disabled={busy}
              data-testid="settings-git-executable-redetect"
            >
              Redetect
            </Button>
            <Button
              size="compact"
              variant="secondary"
              onClick={() => void browse()}
              disabled={busy}
              data-testid="settings-git-executable-browse"
            >
              Browse
            </Button>
          </>
        }
      >
        {statusLine || message ? (
          <Stack gap="tight">
            {statusLine && (
              <p
                className={`text-xs ${statusIsError ? 'fg-warning' : 'fg-secondary'}`}
                data-testid="settings-git-executable-status"
              >
                {statusLine}
              </p>
            )}
            {message && (
              <p
                className="text-xs fg-secondary"
                data-testid="settings-git-executable-message"
              >
                {message}
              </p>
            )}
          </Stack>
        ) : null}
        <DesktopErrorBanner
          errorSource="settings-git-executable-error"
          className=""
          error={failure?.error}
          {...(failure?.details === undefined
            ? {}
            : { details: failure.details })}
          blockMessageFromReplay
          testId="settings-git-executable-error"
        />
      </SettingsRow>
      {window.platform === 'linux' && status && !status.ready && (
        <SettingsRow
          label="Install Git"
          description="Install Git in your terminal, then check again."
        >
          <LinuxGitInstallInstructions
            brandName={brandText.appName}
            recheckLabel="Redetect"
            onOpenInstructions={(): void => {
              void window.api.browser.openExternal({
                url: GIT_LINUX_INSTALL_URL,
              });
            }}
          />
        </SettingsRow>
      )}
    </>
  );
}
