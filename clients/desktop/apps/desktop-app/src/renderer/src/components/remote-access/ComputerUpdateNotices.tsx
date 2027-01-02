import { useEffect, useState, type JSX } from 'react';
import type {
  RemoteControlHostUpdateAction,
  RemoteHostUpdateStatus,
  UpdatePhase,
} from '@canopy/desktop-shared/types';
import { RemoteHostUpdateNotice } from '@canopy/ui-shared/components';
import { MacbookIcon } from '@canopy/ui-shared/icons/AppIcons';
import { toAppError, type AppError } from '@canopy/protocol/app-errors';
import { resolveClientAppError } from '@canopy/desktop-instrumentation/client';
import { useUpdateState } from '@/hooks/useUpdateState';
import {
  inlineFailureText,
  inlineFailureWithMainSentence,
} from '@/lib/inline-app-error';

export function actionFailureText(
  appError: AppError | undefined,
  fallback: string,
): string | null {
  if (!appError) return null;
  return inlineFailureText(inlineFailureWithMainSentence(appError, fallback));
}

interface UpdateNoticeProps {
  name: string;
  update: RemoteHostUpdateStatus;
  onReconnect: () => Promise<void>;
  startRequested?: boolean;
  onStartRequested?: () => void;
  className?: string;
  'data-testid'?: string;
}

interface HostUpdateNoticeProps extends UpdateNoticeProps {
  runStep: (action: RemoteControlHostUpdateAction) => Promise<void>;
}

export function HostUpdateNotice({
  name,
  update,
  runStep,
  onReconnect,
  startRequested = false,
  onStartRequested,
  className,
  'data-testid': testId,
}: HostUpdateNoticeProps): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = (step: () => Promise<void>, fallback: string): void => {
    setBusy(true);
    setError(null);
    void step()
      .catch((cause: unknown) =>
        setError(
          actionFailureText(toAppError(resolveClientAppError(cause)), fallback),
        ),
      )
      .finally(() => setBusy(false));
  };
  const act = (action: RemoteControlHostUpdateAction): void =>
    run(() => runStep(action), `Couldn't reach ${name}. Try again.`);
  useEffect(() => {
    if (!startRequested) return;
    onStartRequested?.();
    act('update');
  });
  return (
    <RemoteHostUpdateNotice
      computerName={name}
      update={update}
      busy={busy}
      error={error}
      onUpdate={() => act('update')}
      onRestartNow={() => act('restart-now')}
      onCancel={() => act('cancel')}
      onReconnect={() => run(onReconnect, "Couldn't reconnect. Try again.")}
      icon={<MacbookIcon size={16} aria-hidden="true" />}
      className={className}
      data-testid={testId}
    />
  );
}

const LOCAL_UPDATE_PHASES: Readonly<
  Record<UpdatePhase, RemoteHostUpdateStatus['phase']>
> = {
  idle: 'ready',
  available: 'ready',
  checking: 'checking',
  downloading: 'downloading',
  downloaded: 'downloaded',
  'not-available': 'up-to-date',
  error: 'failed',
};

export interface LocalUpdate {
  readonly status: RemoteHostUpdateStatus;
  readonly start: () => Promise<void>;
  readonly restart: () => Promise<void>;
}

export function useLocalUpdate(update: RemoteHostUpdateStatus): LocalUpdate {
  const { state } = useUpdateState();
  return {
    status: {
      ...update,
      phase: LOCAL_UPDATE_PHASES[state.phase],
      progress:
        state.phase === 'downloading' && state.progress
          ? state.progress.percent / 100
          : null,
      detail: state.phase === 'error' ? (state.message ?? null) : null,
    },
    start: async () => {
      const current = await window.api.update.getState();
      if (current.phase === 'downloading' || current.phase === 'downloaded')
        return;
      if (current.phase !== 'available') {
        await window.api.update.checkForUpdates();
        const checked = await window.api.update.getState();
        if (checked.phase !== 'available') return;
      }
      await window.api.update.downloadUpdate();
    },
    restart: () => window.api.update.installUpdate(),
  };
}

export function LocalUpdateNotice({
  name,
  update,
  onReconnect,
  startRequested = false,
  onStartRequested,
  className,
  'data-testid': testId,
}: UpdateNoticeProps): JSX.Element {
  const local = useLocalUpdate(update);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = (step: () => Promise<void>): void => {
    setBusy(true);
    setError(null);
    void step()
      .catch((cause: unknown) =>
        setError(
          actionFailureText(
            toAppError(resolveClientAppError(cause)),
            "Couldn't update. Try again.",
          ),
        ),
      )
      .finally(() => setBusy(false));
  };
  useEffect(() => {
    if (!startRequested) return;
    onStartRequested?.();
    run(local.start);
  });
  return (
    <RemoteHostUpdateNotice
      computerName={name}
      update={local.status}
      busy={busy}
      error={error}
      onUpdate={() => run(local.start)}
      onRestartNow={() => run(local.restart)}
      onCancel={() => undefined}
      onReconnect={() => run(onReconnect)}
      icon={<MacbookIcon size={16} aria-hidden="true" />}
      className={className}
      data-testid={testId}
    />
  );
}
