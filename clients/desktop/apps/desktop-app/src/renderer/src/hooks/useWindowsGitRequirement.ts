import { useCallback, useEffect, useRef, useState } from 'react';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { resolveIpcOperationFailure } from '@/lib/ipc-operation-failure';
import { useLocalBackgroundServiceNotice } from '@/components/background-service/useLocalBackgroundServiceNotice';
import type {
  GitExecutableInstallProgress,
  GitExecutableStatus,
} from '@canopy/desktop-shared/types';

export type WindowsGitGateState =
  | { kind: 'not-required' }
  | { kind: 'checking' }
  | {
      kind: 'service-unavailable';
      service?: ReturnType<typeof useLocalBackgroundServiceNotice>;
    }
  | { kind: 'required'; status: GitExecutableStatus }
  | {
      kind: 'installing';
      status: GitExecutableStatus | null;
      progress: GitExecutableInstallProgress;
    }
  | { kind: 'detected'; status: GitExecutableStatus }
  | { kind: 'error'; status: GitExecutableStatus | null; message: string };

export interface WindowsGitRequirement {
  state: WindowsGitGateState;
  recheck: () => Promise<void>;
  browse: () => Promise<void>;
  autoInstall: () => Promise<void>;
  dismiss: () => void;
  cancelInstall: () => void;
}

interface WindowsGitRequirementOptions {
  enabled?: boolean;
}

export type StartupGateView =
  | 'loading'
  | 'git-gate'
  | 'service-unavailable'
  | 'app';

const INITIAL_INSTALL_PROGRESS: GitExecutableInstallProgress = {
  phase: 'starting',
  message: 'Starting Git installation…',
};

function requiresGit(): boolean {
  return (
    window.platform === 'win32' ||
    window.platform === 'darwin' ||
    window.platform === 'linux'
  );
}

function isServiceOutage(error: unknown): boolean {
  return (
    resolveIpcOperationFailure(error)?.code === 'worker.git.daemonUnavailable'
  );
}

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

function resolveRecheckState(status: GitExecutableStatus): WindowsGitGateState {
  if (status.required && !status.ready) {
    return { kind: 'required', status };
  }
  return { kind: 'detected', status };
}

function statusFromState(
  state: WindowsGitGateState,
): GitExecutableStatus | null {
  switch (state.kind) {
    case 'required':
    case 'installing':
    case 'detected':
    case 'error':
      return state.status;
    default:
      return null;
  }
}

export function resolveStartupGateView(
  appReady: boolean,
  gate: WindowsGitGateState,
): StartupGateView {
  if (!appReady) {
    return 'loading';
  }
  if (gate.kind === 'checking') {
    return 'loading';
  }
  if (gate.kind === 'not-required') {
    return 'app';
  }
  if (gate.kind === 'service-unavailable') return gate.kind;
  return 'git-gate';
}

export function useWindowsGitRequirement(
  options: WindowsGitRequirementOptions = {},
): WindowsGitRequirement {
  const enabled = options.enabled ?? true;
  const [state, setState] = useState<WindowsGitGateState>(() =>
    enabled && requiresGit() ? { kind: 'checking' } : { kind: 'not-required' },
  );
  const waitingForService = enabled && state.kind === 'service-unavailable';
  const service = useLocalBackgroundServiceNotice(waitingForService);
  const [probe, setProbe] = useState(0);
  const recovery = useRef({ sequence: -1, retries: 0 });
  useEffect(() => {
    if (state.kind !== 'service-unavailable') return;
    const status = service?.status;
    if (status?.state !== 'ok' || status.retry === 'running') return;
    if (status.sequence > recovery.current.sequence) {
      recovery.current = { sequence: status.sequence, retries: 0 };
      setProbe((previous) => previous + 1);
      return;
    }
    const delay = [250, 1000, 3000][recovery.current.retries];
    if (delay === undefined) return;
    const timer = setTimeout(() => {
      recovery.current.retries++;
      setProbe((previous) => previous + 1);
    }, delay);
    return (): void => clearTimeout(timer);
  }, [service, state]);

  const unsubscribeRef = useRef<(() => void) | null>(null);
  const mountedRef = useRef(true);
  const installGenerationRef = useRef(0);
  const installTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stopInstallPolling = useCallback((): void => {
    installGenerationRef.current++;
    if (installTimerRef.current !== null) clearTimeout(installTimerRef.current);
    installTimerRef.current = null;
  }, []);
  const probeStartedForEnabledRef = useRef(enabled && requiresGit());

  const safeSetState = useCallback((next: WindowsGitGateState): void => {
    if (mountedRef.current) {
      setState(next);
    }
  }, []);

  const clearProgressSubscription = useCallback((): void => {
    if (unsubscribeRef.current) {
      unsubscribeRef.current();
      unsubscribeRef.current = null;
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    let cancelled = false;

    if (!enabled || !requiresGit()) {
      probeStartedForEnabledRef.current = false;
      clearProgressSubscription();
      stopInstallPolling();
      setState({ kind: 'not-required' });
    } else {
      probeStartedForEnabledRef.current = true;
      setState({ kind: 'checking' });
      void window.api
        .getGitExecutableStatus()
        .then((status) => {
          if (cancelled) return;
          if (status.required && !status.ready) {
            setState({ kind: 'required', status });
          } else {
            setState({ kind: 'not-required' });
          }
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          if (isServiceOutage(error)) {
            setState({ kind: 'service-unavailable' });
            return;
          }
          setState({
            kind: 'error',
            status: null,
            message: errorMessage(
              error,
              'Unable to verify your Git installation.',
            ),
          });
        });
    }

    return (): void => {
      cancelled = true;
      mountedRef.current = false;
      clearProgressSubscription();
      stopInstallPolling();
    };
  }, [clearProgressSubscription, enabled, probe, stopInstallPolling]);

  const recheck = useCallback(async (): Promise<void> => {
    if (!enabled || !requiresGit()) return;
    if (waitingForService) {
      if (service?.onRetry) {
        await service.onRetry().catch((error: unknown) => {
          reportClientAppError(error);
        });
      } else {
        setProbe((previous) => previous + 1);
      }
      return;
    }
    safeSetState({ kind: 'checking' });
    try {
      const status = await window.api.redetectGitExecutable();
      safeSetState(resolveRecheckState(status));
    } catch (error: unknown) {
      if (isServiceOutage(error)) {
        safeSetState({ kind: 'service-unavailable' });
        return;
      }
      safeSetState({
        kind: 'error',
        status: null,
        message: errorMessage(error, 'No valid Git installation was detected.'),
      });
    }
  }, [enabled, safeSetState, service, waitingForService]);

  const browse = useCallback(async (): Promise<void> => {
    if (!enabled || !requiresGit()) return;
    safeSetState({ kind: 'checking' });
    try {
      const status = await window.api.browseGitExecutable();
      safeSetState(resolveRecheckState(status));
    } catch (error: unknown) {
      safeSetState({
        kind: 'error',
        status: null,
        message: errorMessage(error, 'No valid Git executable was selected.'),
      });
    }
  }, [enabled, safeSetState]);

  const autoInstall = useCallback(async (): Promise<void> => {
    if (!enabled || !requiresGit() || window.platform === 'linux') return;
    const priorStatus = statusFromState(state);
    if (window.platform === 'darwin') {
      stopInstallPolling();
      const generation = installGenerationRef.current;
      const active = (): boolean =>
        mountedRef.current && generation === installGenerationRef.current;
      safeSetState({
        kind: 'installing',
        status: priorStatus,
        progress: INITIAL_INSTALL_PROGRESS,
      });
      try {
        await window.api.installGitWithXcode();
        if (!active()) return;
        safeSetState({
          kind: 'installing',
          status: priorStatus,
          progress: {
            phase: 'verifying',
            message:
              "Choose Install in Apple's dialog and accept the license. We'll continue automatically when Git is ready.",
          },
        });
        const poll = async (): Promise<void> => {
          if (!active()) return;
          try {
            const detected = await window.api.redetectGitExecutable();
            if (!active()) return;
            if (detected.ready && detected.path) {
              stopInstallPolling();
              safeSetState({ kind: 'not-required' });
              return;
            }
          } catch (error) {
            if (active() && isServiceOutage(error)) {
              stopInstallPolling();
              safeSetState({ kind: 'service-unavailable' });
              return;
            }
          }
          if (active())
            installTimerRef.current = setTimeout(() => {
              void poll();
            }, 3000);
        };
        installTimerRef.current = setTimeout(() => {
          void poll();
        }, 3000);
      } catch (error: unknown) {
        if (active())
          safeSetState({
            kind: 'error',
            status: priorStatus,
            message: errorMessage(
              error,
              'Unable to open the Apple installer. Recheck Git or try again.',
            ),
          });
      }
      return;
    }
    clearProgressSubscription();
    safeSetState({
      kind: 'installing',
      status: priorStatus,
      progress: INITIAL_INSTALL_PROGRESS,
    });
    unsubscribeRef.current = window.api.onGitInstallProgress(
      (progress): void => {
        safeSetState({ kind: 'installing', status: priorStatus, progress });
      },
    );
    try {
      const status = await window.api.installGitWithWinget();
      if (status.ready) {
        safeSetState({ kind: 'not-required' });
      } else {
        safeSetState({
          kind: 'error',
          status,
          message: status.error ?? 'Git installation could not be verified.',
        });
      }
    } catch (error: unknown) {
      safeSetState({
        kind: 'error',
        status: priorStatus,
        message: errorMessage(error, 'Git installation failed.'),
      });
    } finally {
      clearProgressSubscription();
    }
  }, [
    clearProgressSubscription,
    enabled,
    safeSetState,
    state,
    stopInstallPolling,
  ]);

  const cancelInstall = useCallback((): void => {
    stopInstallPolling();
    const priorStatus = statusFromState(state);
    safeSetState(
      priorStatus
        ? { kind: 'required', status: priorStatus }
        : {
            kind: 'error',
            status: null,
            message:
              'Installation checks stopped. Recheck when Git is installed.',
          },
    );
  }, [safeSetState, state, stopInstallPolling]);

  const dismiss = useCallback((): void => {
    safeSetState({ kind: 'not-required' });
  }, [safeSetState]);

  const visibleState: WindowsGitGateState =
    enabled &&
    requiresGit() &&
    state.kind === 'not-required' &&
    !probeStartedForEnabledRef.current
      ? { kind: 'checking' }
      : state;

  return {
    state:
      visibleState.kind === 'service-unavailable'
        ? { ...visibleState, service }
        : visibleState,
    recheck,
    browse,
    autoInstall,
    dismiss,
    cancelInstall,
  };
}
