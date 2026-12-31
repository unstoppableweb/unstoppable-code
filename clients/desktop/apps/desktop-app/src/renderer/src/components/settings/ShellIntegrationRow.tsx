import { type JSX, useCallback, useEffect, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import type { CliPathStatus } from '@canopy/desktop-shared/types';
import { isCliPathManagementPlatform } from '@canopy/desktop-shared/platform-capabilities';
import { Button, StatusLabel } from '@canopy/ui-shared/components';
import { pt } from '@/lib/platform-text';
import { uiText } from '@/lib/ui-text';
import { SettingsRow } from './SettingsLayout';

const STATUS_CHECK_FAILED = 'Failed to check CLI integration status.';

function getShellIntegrationSummary(status: CliPathStatus | null): string {
  if (!status) {
    return pt(uiText.shellIntegration.checking);
  }

  switch (status.state) {
    case 'unsupported':
      return status.reason === 'dev'
        ? uiText.shellIntegration.unsupportedDev
        : pt(uiText.shellIntegration.unsupportedPlatform);
    case 'missing':
      return pt(uiText.shellIntegration.missing);
    case 'outdated':
      return uiText.shellIntegration.outdated;
    case 'installed':
    case 'correct-symlink':
      return pt(uiText.shellIntegration.installed);
    case 'foreign-symlink':
      return pt(uiText.shellIntegration.foreignSymlink);
    case 'regular-file':
      return pt(uiText.shellIntegration.regularFile);
  }
}

/**
 * Shell integration: puts the bundled command line tool on PATH, updates
 * it, or takes it off. Its state is re-read whenever the window regains
 * focus, so a change made in a terminal shows here. Moved out of General
 * for Advanced → System (Settings redesign, 2026-11-23); one settings row,
 * mounted inside a `SettingsGroup`.
 */
export function ShellIntegrationRow(): JSX.Element {
  const [cliStatus, setCliStatus] = useState<CliPathStatus | null>(null);
  const [cliPending, setCliPending] = useState(false);
  const [cliMessage, setCliMessage] = useState<string | null>(null);

  const cliStatusRequest = useRef(0);
  const refreshCliStatus = useCallback(async (): Promise<void> => {
    const request = ++cliStatusRequest.current;
    try {
      const nextStatus = await window.api.cli.getStatus();
      if (request === cliStatusRequest.current) {
        setCliStatus(nextStatus);
        // The latest check wins: a failed one's line ends, an action's stays.
        setCliMessage((current) =>
          current === STATUS_CHECK_FAILED ? null : current,
        );
      }
    } catch (error: unknown) {
      reportClientAppError(error);
      if (request === cliStatusRequest.current) {
        setCliMessage(STATUS_CHECK_FAILED);
      }
    }
  }, []);

  useEffect(() => {
    const requests = cliStatusRequest;
    const refresh = (): void => {
      void refreshCliStatus();
    };
    refresh();
    window.addEventListener('focus', refresh);
    return (): void => {
      window.removeEventListener('focus', refresh);
      ++requests.current;
    };
  }, [refreshCliStatus]);

  async function handleCliAction(): Promise<void> {
    if (!cliStatus) {
      return;
    }

    setCliPending(true);
    setCliMessage(null);

    try {
      const result =
        cliStatus.state === 'installed' || cliStatus.state === 'correct-symlink'
          ? await window.api.cli.uninstallFromPath()
          : await window.api.cli.installToPath();

      setCliMessage(
        result.success
          ? cliStatus.state === 'installed' ||
            cliStatus.state === 'correct-symlink'
            ? pt(uiText.shellIntegration.removeSuccess)
            : cliStatus.state === 'outdated'
              ? uiText.shellIntegration.updateSuccess
              : pt(uiText.shellIntegration.addSuccess)
          : result.error,
      );
      await refreshCliStatus();
    } finally {
      setCliPending(false);
    }
  }

  const supportsCliPathManagement = isCliPathManagementPlatform(
    window.platform,
  );
  const canManageCli =
    cliStatus !== null &&
    supportsCliPathManagement &&
    (cliStatus.state === 'missing' ||
      cliStatus.state === 'outdated' ||
      cliStatus.state === 'installed' ||
      cliStatus.state === 'correct-symlink');
  const isCliInstalled =
    cliStatus?.state === 'installed' || cliStatus?.state === 'correct-symlink';
  const isCliSuccessMessage =
    cliMessage !== null &&
    (cliMessage === pt(uiText.shellIntegration.addSuccess) ||
      cliMessage === pt(uiText.shellIntegration.removeSuccess) ||
      cliMessage === uiText.shellIntegration.updateSuccess);

  return (
    <SettingsRow
      label={pt(uiText.shellIntegration.title)}
      description={getShellIntegrationSummary(cliStatus)}
      dataTestId="settings-shell-integration"
      control={
        <Button
          size="compact"
          onClick={() => {
            void handleCliAction();
          }}
          disabled={!canManageCli || cliPending}
          data-testid="settings-shell-integration-action"
        >
          {cliPending
            ? isCliInstalled
              ? 'Removing…'
              : cliStatus?.state === 'outdated'
                ? 'Updating…'
                : 'Installing…'
            : isCliInstalled
              ? pt(uiText.shellIntegration.removeButton)
              : cliStatus?.state === 'outdated'
                ? uiText.shellIntegration.updateButton
                : pt(uiText.shellIntegration.addButton)}
        </Button>
      }
    >
      {cliStatus?.bundledCliPath && (
        <p className="text-xs fg-secondary">
          Bundled CLI:{' '}
          <code className="break-all font-mono fg-primary">
            {cliStatus.bundledCliPath}
          </code>
        </p>
      )}

      {cliStatus?.state === 'foreign-symlink' && (
        <p className="text-xs">
          <StatusLabel>
            Existing target:{' '}
            <code className="break-all font-mono fg-primary">
              {cliStatus.symlinkTarget ?? 'unknown'}
            </code>
          </StatusLabel>
        </p>
      )}

      {(cliStatus?.state === 'foreign-symlink' ||
        cliStatus?.state === 'regular-file') && (
        <p className="text-xs fg-secondary">
          {pt(uiText.shellIntegration.manualRemovalHelper)}
        </p>
      )}

      {cliMessage && (
        <p
          className="text-xs fg-secondary"
          data-testid="settings-shell-integration-message"
        >
          {isCliSuccessMessage ? (
            cliMessage
          ) : (
            <StatusLabel>{cliMessage}</StatusLabel>
          )}
        </p>
      )}
    </SettingsRow>
  );
}
