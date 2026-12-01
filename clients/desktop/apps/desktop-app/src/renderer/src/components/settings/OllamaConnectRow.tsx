import { useEffect, useRef, useState, type JSX } from 'react';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import type {
  OllamaInstallProgress,
  OllamaState,
} from '@canopy/desktop-shared/types';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  DetailMoreMenu,
  SettingsButtonRow,
  SettingsMarkLabel,
  SettingsRowFailureActions,
  SettingsRowFailureText,
  SettingsRowsRow,
  type SettingsRowFailure,
} from '@canopy/ui-shared/components';
import { OllamaIcon, SettingsIcon } from '@canopy/ui-shared/icons/AppIcons';
import { inlineFailure } from '@/lib/inline-app-error';
import { emitPreferencesUpdated } from '@/lib/preferences-events';

const DATA_TEST_ID = 'settings-provider-ollama';
const INSTALL_FAILED_MESSAGE = "Couldn't install Ollama.";

/** The row's install failure: its sentence, the reason behind Copy details. */
function installFailure(message: string, details?: string): SettingsRowFailure {
  return {
    message,
    errorSource: 'ollama-install-failure',
    testId: 'ollama-install-failure',
    ...(details ? { details } : {}),
  };
}

interface OllamaConnectRowProps {
  /**
   * Ollama's status, from the page: it read it to place this row and follows
   * Ollama's own broadcasts, so the row asks nothing itself. `undefined`
   * until that read answers.
   */
  readonly hostState: OllamaState | undefined;
  /**
   * Opens Ollama's settings (mode, your own installation, port, models). The
   * page renders that dialog, so it stays open when a change made in it sets
   * Ollama up and this row gives way to the connected one.
   */
  readonly onOpenSettings: () => void;
}

/**
 * Ollama on Settings, Providers while it is not set up: the whole row is the
 * action, with the plus of a provider not connected yet (Daniil, 2026-11-26).
 * One press installs Ollama; the subtitle follows the install and says when it
 * fails. Its settings (your own server, the port) stay one step away, in the
 * row's More menu. A Linux computer installs Ollama by hand, and a server you
 * run yourself (manual mode) is never installed by this app, so there the
 * press opens the settings, which hold the instructions.
 */
export function OllamaConnectRow({
  hostState: state,
  onOpenSettings,
}: OllamaConnectRowProps): JSX.Element {
  const [progress, setProgress] = useState<OllamaInstallProgress | null>(null);
  const [installing, setInstalling] = useState(false);
  const [failure, setFailure] = useState<SettingsRowFailure | null>(null);
  // An install this row started and still waits on.
  const ownInstall = useRef(false);

  useEffect(() => {
    let current = true;
    // A kept Settings page is hidden with this state and without this
    // listener, so the end of an install another surface started may have
    // gone unheard. Only this row's own install is known to still run.
    if (!ownInstall.current) {
      setInstalling(false);
      setProgress(null);
    }
    const offProgress = window.api.onOllamaInstallProgress(
      (next: OllamaInstallProgress) => {
        if (!current) return;
        setProgress(next);
        setInstalling(next.phase !== 'success' && next.phase !== 'failure');
      },
    );
    return (): void => {
      current = false;
      offProgress();
    };
  }, []);

  // The Ollama service rejects an install in manual mode, on every platform.
  const manualInstall =
    state?.installation.platform === 'linux' || state?.mode === 'manual';
  const install = async (): Promise<void> => {
    setFailure(null);
    ownInstall.current = true;
    setInstalling(true);
    setProgress({ phase: 'starting', message: 'Preparing to install Ollama…' });
    try {
      const next = await window.api.installOllama();
      if (!next.installation.ready) {
        // Main does not reject for an install that failed (a download that
        // stopped, a package that would not open): it resolves with a status
        // that is not ready and carries the reason.
        setFailure(
          installFailure(
            INSTALL_FAILED_MESSAGE,
            next.installation.error ?? next.error,
          ),
        );
        return;
      }
      // The Providers page reads its two lists again on this broadcast, so
      // the row moves to Connected once Ollama is ready.
      emitPreferencesUpdated(await window.api.loadPreferences());
    } catch (cause) {
      const appError = toAppError(resolveClientAppError(cause));
      if (appError) {
        const shown = inlineFailure(appError, INSTALL_FAILED_MESSAGE);
        setFailure(
          installFailure(
            typeof shown.error === 'string'
              ? shown.error
              : shown.error.copy.title,
            shown.details,
          ),
        );
      }
    } finally {
      ownInstall.current = false;
      setInstalling(false);
      setProgress(null);
    }
  };

  const mark = <OllamaIcon size="md" className="shrink-0 fg-primary" />;
  const more = (
    <DetailMoreMenu
      name="Ollama"
      variant="ghost"
      placement="bottom-right"
      triggerTestId={`${DATA_TEST_ID}-more`}
      menuTestId={`${DATA_TEST_ID}-menu`}
      items={[
        {
          id: 'settings',
          label: 'Settings',
          icon: <SettingsIcon size={16} aria-hidden />,
          testId: `${DATA_TEST_ID}-settings`,
          onSelect: onOpenSettings,
        },
      ]}
    />
  );

  if (installing) {
    return (
      <SettingsRowsRow
        dataTestId={DATA_TEST_ID}
        label={
          <SettingsMarkLabel
            mark={mark}
            title="Ollama"
            subtitle={
              <span role="status" data-testid="ollama-install-progress">
                {progress?.message ?? 'Installing Ollama…'}
              </span>
            }
          />
        }
      />
    );
  }
  return (
    <SettingsButtonRow
      trailing="add"
      rowTestId={DATA_TEST_ID}
      data-testid={manualInstall ? `${DATA_TEST_ID}-open` : 'ollama-install'}
      aria-label={manualInstall ? 'Set up Ollama' : 'Install Ollama'}
      aria-haspopup={manualInstall ? 'dialog' : undefined}
      // Until the page's read says how this computer installs Ollama.
      disabled={state === undefined}
      onClick={(): void => {
        if (manualInstall) onOpenSettings();
        else void install();
      }}
      label={
        <SettingsMarkLabel
          mark={mark}
          title="Ollama"
          subtitle={
            failure ? (
              <SettingsRowFailureText failure={failure} />
            ) : manualInstall ? (
              'Models that run on this computer'
            ) : (
              'Installs Ollama · Models that run on this computer'
            )
          }
        />
      }
      action={
        <>
          {failure ? <SettingsRowFailureActions failure={failure} /> : null}
          {manualInstall ? null : more}
        </>
      }
    />
  );
}
