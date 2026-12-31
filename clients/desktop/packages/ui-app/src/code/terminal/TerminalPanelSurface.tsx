'use client';

import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useWorkspaceCapabilities } from '@canopy/app-state';
import type { AppError } from '@canopy/protocol/app-errors';
import type { TerminalShellProfileId } from '@canopy/protocol/terminal';
import {
  Button,
  ErrorBanner,
  TerminalReadOnlyNotice,
} from '@canopy/ui-shared/components';
import { recordSurfacedError } from '@canopy/ui-shared/lib';
import {
  PANEL_CONTENT_ADOPTED_EVENT,
  PANEL_CONTENT_HOST_ATTRIBUTE,
} from '@canopy/ui-shared/panels';
import {
  beginTerminalPlacement,
  ensureTerminalWorktreeHydrated,
  observeTerminalHistory,
  selectBucket,
  useTerminalStore,
} from '@canopy/app-state/terminal';
import { useTerminalActivityStore } from '@canopy/app-state/terminal';
import { disposeInstance, peekInstance } from './terminal-instances';
import {
  MIN_TERMINAL_RESIZE_HEIGHT_PX,
  proposeUsableTerminalSize,
} from './terminal-resize-guard';
import {
  getTerminalReadOnlyMessage,
  isTerminalRestartableSession,
  isTerminalRestorableSession,
} from '@canopy/app-state/terminal';
import { makeWorktreePanelKey } from '../panels/panel-layout-store';
import {
  consumePendingTerminalSpawn,
  subscribeTerminalSpawnRequests,
  terminalSpawnRequestTargets,
} from './terminal-spawn-requests';
import {
  usePanelHostState,
  usePanelPlacement,
  usePanelVisible,
} from '../panels/panel-contexts';
import { requestTerminalFocus } from './terminal-focus-intent';
import { terminalFailureDisplay } from './terminal-shell-unavailable';
import {
  ensureTerminalExitSubscription,
  registerTerminalClientLifecycle,
  requireTerminalClientLifetime,
  type TerminalClientLifetime,
} from '@canopy/app-state/terminal';
import { TerminalPane, type TerminalPaneProps } from './TerminalPane';
import type { TerminalPanelHost } from './terminal-panel-host';

interface TerminalSize {
  cols: number;
  rows: number;
}

const DEFAULT_SIZE: TerminalSize = { cols: 80, rows: 24 };

const recordedHydrationFailures = new WeakSet<object>();

function recordHydrationFailure(error: unknown): void {
  if (typeof error === 'object' && error !== null) {
    if (recordedHydrationFailures.has(error)) return;
    recordedHydrationFailures.add(error);
  }
  recordSurfacedError({
    chokePoint: 'notice',
    identifier: 'terminal-panel-hydration',
    error,
  });
}

const isWholePositive = (value: number | undefined): value is number =>
  value !== undefined && Number.isInteger(value) && value > 0;

function restartSize(terminalId: string): TerminalSize {
  const entry = peekInstance(terminalId);
  if (!entry) return DEFAULT_SIZE;
  const fitted = proposeUsableTerminalSize(
    entry.fit,
    entry.container.parentElement,
  );
  if (fitted) return fitted;
  const last: Partial<TerminalSize> | undefined = entry.term;
  const cols = last?.cols;
  const rows = last?.rows;
  return isWholePositive(cols) && isWholePositive(rows)
    ? { cols, rows }
    : DEFAULT_SIZE;
}

type RecoveryOrigin = 'surface' | 'host';

interface RecoveryAttemptOrigin {
  current: RecoveryOrigin;
}

function clientChangedError(): Error {
  return new Error('The terminal client changed before the terminal was ready');
}

export interface TerminalPanelSurfaceProps {
  host: TerminalPanelHost;
  appName: string;
  onSendToChat?: TerminalPaneProps['onSendToChat'];
  getPathsForFiles?: TerminalPaneProps['getPathsForFiles'];
  suppressNativeContextMenu?: TerminalPaneProps['suppressNativeContextMenu'];
  onOpenLink?: TerminalPaneProps['onOpenLink'];
  projectId: string;
  worktreeId: string;
  panelId: string;
  terminalId?: string;
  active?: boolean;
  readOnlyReason?: ReactNode;
}

export const TerminalPanelSurface = memo(function TerminalPanelSurface({
  host,
  appName,
  onSendToChat,
  getPathsForFiles,
  suppressNativeContextMenu,
  onOpenLink,
  projectId,
  worktreeId,
  panelId,
  terminalId,
  active = false,
  readOnlyReason = null,
}: TerminalPanelSurfaceProps): JSX.Element {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const spawnInFlightRef = useRef<{
    attempt: Promise<void>;
    origin: RecoveryAttemptOrigin;
  } | null>(null);
  const restartInFlightRef = useRef<{
    terminalId: string;
    attempt: Promise<void>;
  } | null>(null);
  const restartFocusPendingRef = useRef(false);
  const ownsRecoveryUi = host.ownsRecoveryUi === true;
  const Banner = host.ErrorBanner ?? ErrorBanner;
  const [starting, setStarting] = useState(false);
  const [restarting, setRestarting] = useState(false);
  const [error, setError] = useState<string | AppError | null>(null);
  const [paneRevision, setPaneRevision] = useState(0);
  const [hydrationRetry, setHydrationRetry] = useState(0);
  const worktreeKey = makeWorktreePanelKey(projectId, worktreeId);
  const placement = usePanelPlacement();
  const layoutKey = placement?.layoutKey ?? worktreeKey;
  const bucket = useTerminalStore(
    useShallow((state) => selectBucket(state, projectId, worktreeId)),
  );
  const session = terminalId ? bucket?.sessions[terminalId] : undefined;
  const capabilities = useWorkspaceCapabilities(worktreeId);
  const panelVisible = usePanelVisible();
  const hostState = usePanelHostState();
  const [documentVisible, setDocumentVisible] = useState(false);
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return undefined;
    let ownerDocument = root.ownerDocument;
    const updateVisibility = (): void => {
      setDocumentVisible(ownerDocument.visibilityState !== 'hidden');
    };
    updateVisibility();
    ownerDocument.addEventListener('visibilitychange', updateVisibility);
    const contentHost = root.closest(`[${PANEL_CONTENT_HOST_ATTRIBUTE}]`);
    const onAdopted = (): void => {
      if (root.ownerDocument === ownerDocument) return;
      ownerDocument.removeEventListener('visibilitychange', updateVisibility);
      ownerDocument = root.ownerDocument;
      ownerDocument.addEventListener('visibilitychange', updateVisibility);
      updateVisibility();
    };
    contentHost?.addEventListener(PANEL_CONTENT_ADOPTED_EVENT, onAdopted);
    return (): void => {
      contentHost?.removeEventListener(PANEL_CONTENT_ADOPTED_EVENT, onAdopted);
      ownerDocument.removeEventListener('visibilitychange', updateVisibility);
    };
  }, [layoutKey]);
  const visible =
    panelVisible && hostState.visible !== false && documentVisible;
  const refreshHistory =
    capabilities.terminalHistoryRefresh === true &&
    bucket?.hydrated === true &&
    bucket.historyRefreshSupported !== false;
  useEffect(() => {
    if (!visible || !refreshHistory) return undefined;
    return registerTerminalClientLifecycle(() =>
      observeTerminalHistory(projectId, worktreeId),
    );
  }, [projectId, refreshHistory, visible, worktreeId]);

  const historyRevision = bucket?.historyRevision ?? 0;
  const historyUnavailable =
    bucket?.historyUnavailable === true && session?.live === false;
  const sessionUnavailable =
    terminalId !== undefined &&
    session === undefined &&
    bucket?.hydrated === true &&
    bucket.historyUnavailable === true;
  const historyHeld = bucket?.historyHeld === true;
  const hasHistoryNotices =
    historyHeld || historyUnavailable || sessionUnavailable;
  const historyStripRef = useRef<HTMLDivElement | null>(null);
  const [showHistoryStrip, setShowHistoryStrip] = useState(false);
  useLayoutEffect(() => {
    const surface = rootRef.current;
    const strip = historyStripRef.current;
    if (!surface || !strip || !hasHistoryNotices) return undefined;
    const measure = (): void => {
      setShowHistoryStrip(
        sessionUnavailable ||
          surface.getBoundingClientRect().height >=
            strip.getBoundingClientRect().height +
              MIN_TERMINAL_RESIZE_HEIGHT_PX,
      );
    };
    let observer: ResizeObserver | undefined;
    const observe = (): void => {
      observer?.disconnect();
      const Observer = surface.ownerDocument.defaultView?.ResizeObserver;
      if (Observer) {
        observer = new Observer(measure);
        observer.observe(surface);
        observer.observe(strip);
      }
      measure();
    };
    const contentHost = surface.closest(`[${PANEL_CONTENT_HOST_ATTRIBUTE}]`);
    contentHost?.addEventListener(PANEL_CONTENT_ADOPTED_EVENT, observe);
    observe();
    return (): void => {
      observer?.disconnect();
      contentHost?.removeEventListener(PANEL_CONTENT_ADOPTED_EVENT, observe);
    };
  }, [hasHistoryNotices, sessionUnavailable, layoutKey]);
  const [retryingHistory, setRetryingHistory] = useState(false);
  const [historyAttempts, setHistoryAttempts] = useState(0);
  useEffect(() => {
    setHistoryAttempts(0);
  }, [bucket?.historyUnavailable, historyRevision]);
  const retryHistory = useCallback(
    async (automatic = false): Promise<void> => {
      setRetryingHistory(true);
      try {
        await useTerminalStore
          .getState()
          .hydrateWorktree(projectId, worktreeId, { automatic });
      } catch {
      } finally {
        setRetryingHistory(false);
        const latestBucket = selectBucket(
          useTerminalStore.getState(),
          projectId,
          worktreeId,
        );
        setHistoryAttempts((attempts) =>
          latestBucket?.historyUnavailable ? attempts + 1 : 0,
        );
      }
    },
    [projectId, worktreeId],
  );

  useEffect(() => {
    if (
      !visible ||
      refreshHistory ||
      !(sessionUnavailable || historyUnavailable) ||
      retryingHistory
    )
      return undefined;
    const delay = Math.min(30_000, 2_000 * 2 ** Math.min(historyAttempts, 4));
    const timer = window.setTimeout(() => void retryHistory(true), delay);
    return (): void => window.clearTimeout(timer);
  }, [
    historyAttempts,
    historyUnavailable,
    refreshHistory,
    retryHistory,
    retryingHistory,
    sessionUnavailable,
    visible,
  ]);

  const historyUnavailableNotice = (
    <>
      <span data-testid="terminal-history-unavailable-notice">
        Couldn&apos;t load this terminal&apos;s history.
      </span>
      <Button
        size="compact"
        data-testid="terminal-history-retry-button"
        onClick={(): void => void retryHistory()}
        disabled={retryingHistory}
      >
        {retryingHistory ? 'Trying again…' : 'Try again'}
      </Button>
    </>
  );

  const panelMountedRef = useRef(true);
  useEffect(() => {
    panelMountedRef.current = true;
    return (): void => {
      panelMountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (session?.live) setError(null);
  }, [session?.live]);

  const startSize = useCallback(async (): Promise<TerminalSize> => {
    const area = rootRef.current;
    if (!area) return DEFAULT_SIZE;
    const { measureTerminalDimensions } = await import('./terminal-dimensions');
    return measureTerminalDimensions(area) ?? DEFAULT_SIZE;
  }, []);

  useEffect(
    () =>
      registerTerminalClientLifecycle(({ isCurrent }) => {
        let retryTimer: number | undefined;
        ensureTerminalExitSubscription();
        const preparation = host.prepareWorktree
          ? host.prepareWorktree(projectId, worktreeId, worktreeKey)
          : ensureTerminalWorktreeHydrated(projectId, worktreeId);
        void preparation.catch((error: unknown) => {
          if (isCurrent()) recordHydrationFailure(error);
          if (isCurrent() && terminalId) {
            retryTimer = window.setTimeout(() => {
              setHydrationRetry((attempt) => attempt + 1);
            }, 1_000);
          }
        });
        return (): void => {
          if (retryTimer !== undefined) window.clearTimeout(retryTimer);
        };
      }),
    [host, hydrationRetry, projectId, terminalId, worktreeId, worktreeKey],
  );

  const reportFailure = useCallback(
    (error: unknown, message: string, origin: RecoveryOrigin): void => {
      if (!host.ownsRecoveryUi)
        setError(terminalFailureDisplay(error, message));
      else if (origin === 'surface') host.onRecoveryError?.(error);
    },
    [host],
  );

  const runSpawn = useCallback(
    async (
      terminalProfileId: TerminalShellProfileId | undefined,
      allowBoundTerminal: boolean,
      origin: RecoveryAttemptOrigin,
    ): Promise<void> => {
      setStarting(true);
      host.onStartingChange?.(true);
      setError(null);
      let lifetime: TerminalClientLifetime | undefined;
      let endPlacement: (() => void) | undefined;
      try {
        lifetime = requireTerminalClientLifetime();
        const hydrating = lifetime;
        await ensureTerminalWorktreeHydrated(projectId, worktreeId).catch(
          (error: unknown) => {
            if (panelMountedRef.current && hydrating.isCurrent())
              recordHydrationFailure(error);
          },
        );
        if (!lifetime.isCurrent()) throw clientChangedError();
        const bound = host.getBinding(worktreeKey, panelId) ?? terminalId;
        if (bound && !allowBoundTerminal) return;
        const { cols, rows } = await startSize();
        if (!lifetime.isCurrent()) throw clientChangedError();
        endPlacement = beginTerminalPlacement(projectId, worktreeId);
        const created = await lifetime.client.command('terminal.spawn', {
          projectId,
          worktreeId,
          cols,
          rows,
          ...(terminalProfileId ? { terminalProfileId } : {}),
        });
        if (!lifetime.isCurrent()) {
          await lifetime.client.command('terminal.kill', {
            terminalId: created.id,
          });
          throw clientChangedError();
        }
        useTerminalStore.getState().addGroupWithTerminal(created);
        const panelBound =
          lifetime.isCurrent() &&
          host.bindTerminal(worktreeKey, panelId, created);
        if (!panelBound || !lifetime.isCurrent()) {
          if (lifetime.isCurrent()) {
            useTerminalActivityStore
              .getState()
              .markUserInitiatedClose(created.id);
            useTerminalStore
              .getState()
              .removeTerminal(projectId, worktreeId, created.id);
          }
          await lifetime.client.command('terminal.kill', {
            terminalId: created.id,
          });
          throw new Error('Unable to bind terminal panel');
        }
        requestTerminalFocus(
          created.id,
          rootRef.current?.ownerDocument ?? document,
        );
      } catch (error: unknown) {
        if (!lifetime || lifetime.isCurrent())
          reportFailure(error, "Couldn't start the terminal.", origin.current);
        throw error;
      } finally {
        endPlacement?.();
        setStarting(false);
        host.onStartingChange?.(false);
      }
    },
    [
      host,
      panelId,
      projectId,
      reportFailure,
      startSize,
      terminalId,
      worktreeId,
      worktreeKey,
    ],
  );

  const startTerminal = useCallback(
    (
      terminalProfileId: TerminalShellProfileId | undefined,
      allowBoundTerminal: boolean,
      origin: RecoveryOrigin,
    ): Promise<void> => {
      const inFlight = spawnInFlightRef.current;
      if (inFlight) {
        if (origin === 'host') inFlight.origin.current = 'host';
        return inFlight.attempt;
      }
      const attemptOrigin: RecoveryAttemptOrigin = { current: origin };
      const attempt = runSpawn(
        terminalProfileId,
        allowBoundTerminal,
        attemptOrigin,
      ).finally(() => {
        if (spawnInFlightRef.current?.attempt === attempt)
          spawnInFlightRef.current = null;
      });
      spawnInFlightRef.current = { attempt, origin: attemptOrigin };
      return attempt;
    },
    [runSpawn],
  );

  const runRestart = useCallback(
    async (target: string, origin: RecoveryOrigin): Promise<void> => {
      setRestarting(true);
      setError(null);
      let lifetime: TerminalClientLifetime | undefined;
      try {
        lifetime = requireTerminalClientLifetime();
        const { cols, rows } = restartSize(target);
        const restored = await lifetime.client.command('terminal.restore', {
          terminalId: target,
          cols,
          rows,
        });
        if (!lifetime.isCurrent()) {
          await lifetime.client.command('terminal.kill', {
            terminalId: restored.id,
          });
          throw clientChangedError();
        }
        disposeInstance(target);
        useTerminalStore.getState().markTerminalLive(restored);
        restartFocusPendingRef.current = true;
        setPaneRevision((value) => value + 1);
      } catch (error: unknown) {
        if (!lifetime || lifetime.isCurrent())
          reportFailure(error, "Couldn't restart the terminal.", origin);
        throw error;
      } finally {
        setRestarting(false);
      }
    },
    [reportFailure],
  );

  const restartTerminal = useCallback(
    (origin: RecoveryOrigin): Promise<void> => {
      if (!terminalId)
        return Promise.reject(new Error('No terminal to restart'));
      const inFlight = restartInFlightRef.current;
      if (inFlight) {
        return inFlight.terminalId === terminalId
          ? inFlight.attempt
          : Promise.reject(new Error('Another terminal is restarting'));
      }
      const attempt = runRestart(terminalId, origin).finally(() => {
        if (restartInFlightRef.current?.attempt === attempt)
          restartInFlightRef.current = null;
      });
      restartInFlightRef.current = { terminalId, attempt };
      return attempt;
    },
    [runRestart, terminalId],
  );

  const startFromSurface = useCallback((): void => {
    void startTerminal(undefined, false, 'surface').catch(() => undefined);
  }, [startTerminal]);
  const restartFromSurface = useCallback((): void => {
    void restartTerminal('surface').catch(() => undefined);
  }, [restartTerminal]);
  const startFromHost = useCallback(
    (): Promise<void> => startTerminal(undefined, false, 'host'),
    [startTerminal],
  );
  const restartFromHost = useCallback(
    (): Promise<void> => restartTerminal('host'),
    [restartTerminal],
  );

  useEffect(
    () => host.registerStart?.(panelId, startFromHost),
    [host, panelId, startFromHost],
  );
  useEffect(
    () => host.registerRestart?.(panelId, restartFromHost),
    [host, panelId, restartFromHost],
  );

  useEffect(() => {
    if (!restartFocusPendingRef.current) return;
    if (!terminalId) return;
    restartFocusPendingRef.current = false;
    requestTerminalFocus(
      terminalId,
      rootRef.current?.ownerDocument ?? document,
    );
  }, [paneRevision, terminalId]);

  useEffect(() => {
    if (!active) return undefined;
    let running = false;
    let effectActive = true;
    const consume = (): void => {
      if (running) return;
      let lifetime: TerminalClientLifetime;
      try {
        lifetime = requireTerminalClientLifetime();
      } catch {
        return;
      }
      const request = consumePendingTerminalSpawn(
        projectId,
        worktreeId,
        layoutKey,
        panelId,
      );
      if (!request) return;
      running = true;
      void (async (): Promise<void> => {
        await ensureTerminalWorktreeHydrated(projectId, worktreeId).catch(
          (error: unknown) => {
            if (effectActive && lifetime.isCurrent())
              recordHydrationFailure(error);
          },
        );
        if (!lifetime.isCurrent()) return;
        const current = selectBucket(
          useTerminalStore.getState(),
          projectId,
          worktreeId,
        );
        const count = current ? Object.keys(current.sessions).length : 0;
        const bound = host.getBinding(worktreeKey, panelId) ?? terminalId;
        if (request.mode === 'ensure' && count > 0 && bound) {
          requestTerminalFocus(
            bound,
            rootRef.current?.ownerDocument ?? document,
          );
        } else {
          await startTerminal(
            undefined,
            request.mode === 'new-tab',
            'surface',
          ).catch(() => undefined);
        }
      })().finally(() => {
        running = false;
        consume();
      });
    };
    consume();
    const unsubscribe = subscribeTerminalSpawnRequests((request) => {
      if (
        terminalSpawnRequestTargets(
          request,
          projectId,
          worktreeId,
          layoutKey,
          panelId,
        )
      ) {
        consume();
      }
    });
    return (): void => {
      effectActive = false;
      unsubscribe();
    };
  }, [
    active,
    host,
    layoutKey,
    panelId,
    projectId,
    startTerminal,
    terminalId,
    worktreeId,
    worktreeKey,
  ]);

  return (
    <div
      ref={rootRef}
      data-testid="terminal-panel-surface"
      data-panel-id={panelId}
      className="relative flex h-full min-h-0 min-w-0 flex-1 flex-col"
    >
      {hasHistoryNotices && (
        <div
          ref={historyStripRef}
          data-testid="terminal-panel-notices"
          aria-hidden={!showHistoryStrip}
          inert={!showHistoryStrip}
          className={`flex justify-center px-3 py-2 ${showHistoryStrip ? 'shrink-0' : 'pointer-events-none invisible absolute inset-x-0 top-0'}`}
        >
          <TerminalReadOnlyNotice>
            {historyHeld && (
              <span data-testid="terminal-history-held-notice">
                Couldn&apos;t save terminal history. Your terminals keep
                running, and new history is kept until it can be saved.
              </span>
            )}
            {(historyUnavailable || sessionUnavailable) &&
              historyUnavailableNotice}
          </TerminalReadOnlyNotice>
        </div>
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1">
        {terminalId ? (
          session ? (
            <>
              <TerminalPane
                key={`${terminalId}:${paneRevision}`}
                terminalId={terminalId}
                onSendToChat={onSendToChat}
                getPathsForFiles={getPathsForFiles}
                suppressNativeContextMenu={suppressNativeContextMenu}
                onOpenLink={onOpenLink}
                findTitle={session.title?.trim() || 'Terminal'}
                live={readOnlyReason === null && session.live}
                reportResize={session.live}
                restoreOnMount={
                  (host.restoreOnReveal ?? true) &&
                  active &&
                  isTerminalRestorableSession(session)
                }
                readOnlyMessage={
                  readOnlyReason ??
                  (ownsRecoveryUi
                    ? null
                    : getTerminalReadOnlyMessage(session, appName))
                }
                onRestart={
                  readOnlyReason === null &&
                  !ownsRecoveryUi &&
                  isTerminalRestartableSession(session)
                    ? restartFromSurface
                    : undefined
                }
                onRestoreFailed={(error: unknown): void => {
                  const reason = terminalFailureDisplay(error, null);
                  if (reason !== null && !ownsRecoveryUi) setError(reason);
                }}
                restarting={restarting}
                historyRevision={historyRevision}
                focused={active}
                onFocus={(): void => undefined}
              />
              {!ownsRecoveryUi && error && (
                <div className="pointer-events-none absolute inset-x-3 top-3 z-10">
                  <Banner
                    errorSource="terminal-panel-error"
                    className={
                      typeof error === 'string' ? '' : 'pointer-events-auto'
                    }
                    error={error}
                    blockMessageFromReplay
                    testId="terminal-panel-error"
                  />
                </div>
              )}
            </>
          ) : (
            <div
              data-testid="terminal-panel-loading"
              className="flex min-h-0 flex-1 items-center justify-center text-xs fg-secondary"
              aria-live="polite"
            >
              <span>{readOnlyReason ?? 'Loading terminal…'}</span>
            </div>
          )
        ) : ownsRecoveryUi ? null : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
            {error && (
              <div className="w-full max-w-sm px-3">
                <Banner
                  errorSource="terminal-panel-surface"
                  className=""
                  error={error}
                  blockMessageFromReplay
                />
              </div>
            )}
            <Button
              size="compact"
              data-testid="terminal-start-button"
              onClick={startFromSurface}
              disabled={starting}
            >
              Start terminal
            </Button>
          </div>
        )}
      </div>
    </div>
  );
});
