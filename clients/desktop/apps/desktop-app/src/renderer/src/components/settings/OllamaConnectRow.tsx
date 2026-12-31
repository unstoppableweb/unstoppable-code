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

function installFailure(message: string, details?: string): SettingsRowFailure {
  return {
    message,
    errorSource: 'ollama-install-failure',
    testId: 'ollama-install-failure',
    ...(details ? { details } : {}),
  };
}

interface OllamaConnectRowProps {
  readonly hostState: OllamaState | undefined;
  readonly onOpenSettings: () => void;
}

export function OllamaConnectRow({
  hostState: state,
  onOpenSettings,
}: OllamaConnectRowProps): JSX.Element {
  const [progress, setProgress] = useState<OllamaInstallProgress | null>(null);
  const [installing, setInstalling] = useState(false);
  const [failure, setFailure] = useState<SettingsRowFailure | null>(null);
  const ownInstall = useRef(false);

  useEffect(() => {
    let current = true;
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
        setFailure(
          installFailure(
            INSTALL_FAILED_MESSAGE,
            next.installation.error ?? next.error,
          ),
        );
        return;
      }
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
