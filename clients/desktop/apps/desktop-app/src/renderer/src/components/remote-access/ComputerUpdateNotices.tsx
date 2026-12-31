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

/*
 * The update notices for a paired computer this one can't use because one of
 * the two runs an older remote-control protocol (CAN-5899): in that
 * computer's separate window, and from the main window's sidebar (CAN-7770).
 * The shared notice words every state; these run its actions.
 */

/**
 * A failed action's sentence: main's own words when it wrote one (the other
 * computer refusing an update step), otherwise `fallback`. Null when the
 * action was cancelled.
 */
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
  /**
   * Starts the update once, as its Update button does, so a failure shows
   * here: a sidebar row's Update opens this notice and starts the update in
   * one press (CAN-7770). `onStartRequested` clears it once started.
   */
  startRequested?: boolean;
  onStartRequested?: () => void;
  className?: string;
  'data-testid'?: string;
}

interface HostUpdateNoticeProps extends UpdateNoticeProps {
  /** Asks main to run the step on the other computer. */
  runStep: (action: RemoteControlHostUpdateAction) => Promise<void>;
}

/** The other computer is older: this one asks it to update (CAN-5899). */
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

/**
 * This computer's updater phases as the notice shows them. While it checks or
 * downloads, the notice offers no action, so a second click can't start the
 * same step again.
 */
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
  /** `update` with this computer's own updater phase, progress and error. */
  readonly status: RemoteHostUpdateStatus;
  /** Checks when nothing is available yet, then downloads the update. */
  readonly start: () => Promise<void>;
  readonly restart: () => Promise<void>;
}

/**
 * This computer's own update, for when it is the older one. Its updater
 * channels stay on this computer in every window.
 */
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
      // Main's state, not this hook's copy, which reads idle until it loads:
      // a check would replace a release picked for this computer.
      const current = await window.api.update.getState();
      // One already downloading or downloaded is kept: a check would drop it.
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

/** This computer is older: it updates itself through its own updater. */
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
      // This computer's own update has no restart another computer asked for.
      onCancel={() => undefined}
      onReconnect={() => run(onReconnect)}
      icon={<MacbookIcon size={16} aria-hidden="true" />}
      className={className}
      data-testid={testId}
    />
  );
}
