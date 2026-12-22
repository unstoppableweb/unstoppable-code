import {
  AuthLoginSnapshotRail,
  AuthLoginStatusBar,
  AuthLoginTerminalFrame,
} from '@canopy/ui-shared/components';
import { CodexLoginModal } from './CodexLoginModal';
import '@xterm/xterm/css/xterm.css';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
} from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import {
  installTerminalLinks,
  TERMINAL_BG_COLOR,
  TERMINAL_THEME,
} from '@canopy/ui-app/terminal';
import type {
  AgentProviderAuthStatus,
  AgentProviderType,
  AuthTerminalExitEvent,
  AuthTerminalOutputEvent,
  AuthTerminalProvider,
} from '@canopy/desktop-shared/types';
import {
  Button,
  DialogModal,
  Disclosure,
  Dot,
  StatusGlyph,
  StatusLabel,
  Heading,
  Surface,
} from '@canopy/ui-shared/components';
import { ChevronRightIcon } from '@canopy/ui-shared/icons/AppIcons';
import { toAppError } from '@canopy/protocol/app-errors';
import {
  reportClientAppError,
  resolveClientAppError,
} from '@canopy/desktop-instrumentation/client';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { inlineFailure, type InlineFailure } from '@/lib/inline-app-error';
import { POSTHOG_REPLAY_BLOCK_CLASS } from '@canopy/desktop-instrumentation/posthog-replay-privacy';
import { invalidateClaudeAuthStatusCache } from '@/hooks/useClaudeAuthStatus';
import { invalidateCodexAuthStatusCache } from '@/hooks/useCodexAuthStatus';
import { invalidateGitHubCliStatusCache } from '@/hooks/useGitHubCliStatus';
import { copyTextToClipboard } from '@/lib/clipboard';
import { isDifferentProviderAccount } from '@/lib/accountChangeDetection';
import { TerminalSelectionMenu } from '@/components/terminal/TerminalSelectionMenu';
import { useUsageLimitResumePromptStore } from '@/stores/usageLimitResumePromptStore';
import { useObservabilityStore } from '@/stores/observabilityStore';
import { useCurrentUiStateReporter } from '@/hooks/useCurrentUiStateReporter';
import {
  computeRelevantAccountSnapshots,
  OtherAccountSnapshotsPanel,
} from '@/components/pages/usage/OtherAccountSnapshots';
import { findClaudeLoginFailure } from './claudeLoginOutput';
import { findAntigravityLoginFailure } from './antigravityLoginOutput';
import { antigravitySignInState } from '@/lib/antigravity-settings';
import {
  isRemoteSignIn,
  openSignInLink,
} from '@/lib/remote-control/open-sign-in-link';

const NOW_TICK_MS = 30_000;

const STATUS_POLL_MS = 2000;
/** The most events kept while a start is pending (a link and a prompt). */
const MAX_EARLY_EVENTS = 256;
const TERMINAL_AREA_HEIGHT = 380;
// Claude Code prints nothing when the browser fails to open, so the
// paste-code fallback opens on its own after a while.
const CLAUDE_FALLBACK_REVEAL_MS = 2 * 60_000;
// `claude auth login` keeps its localhost listener open indefinitely.
const CLAUDE_ATTEMPT_TIMEOUT_MS = 10 * 60_000;

type ModalView =
  | { kind: 'running' }
  | { kind: 'exit-checking'; exitCode: number | null }
  | {
      kind: 'login-failed';
      exitCode: number | null;
      /** The provider's own failure line from the terminal output. */
      detail?: string;
      /** The sign-in process couldn't start. */
      failure?: InlineFailure;
      timedOut?: boolean;
    };

interface AuthLoginModalProps {
  provider: AuthTerminalProvider;
  onClose: () => void;
  ownerDocument?: Document;
  /** Why the sign-in is needed now, shown above the terminal. */
  intro?: string;
  introTestId?: string;
  /** Explicitly abandon an interrupted action, separately from settling close. */
  onCancel?: () => void;
  /** The window host owns close-time auth reconciliation and focus return. */
  windowHosted?: boolean;
  /**
   * Whether the current attempt's terminal started. A later attempt's result
   * replaces an earlier one's; a result from a replaced attempt is dropped.
   * A started terminal is not a finished sign-in. Terminal sign-ins only;
   * Codex's own sign-in ignores it.
   */
  onStartResult?: (started: boolean) => void;
}

function providerLabel(provider: AuthTerminalProvider): string {
  if (provider === 'antigravity') return 'Antigravity';
  if (provider === 'opencode') return 'OpenCode';
  if (provider === 'claude') return 'Claude';
  if (provider === 'codex') return 'Codex';
  return 'GitHub';
}

function invalidateProviderCache(provider: AuthTerminalProvider): void {
  if (provider === 'opencode' || provider === 'antigravity') return;
  if (provider === 'claude') {
    invalidateClaudeAuthStatusCache();
  } else if (provider === 'codex') {
    invalidateCodexAuthStatusCache();
  } else {
    invalidateGitHubCliStatusCache();
  }
}

async function fetchProviderStatus(
  provider: AuthTerminalProvider,
): Promise<AgentProviderAuthStatus> {
  // Only ever called from `refreshStatus`, which first invalidates the renderer
  // cache — i.e. this is always a deliberate re-probe (initial open, poll, or
  // post-sign-in). Force a fresh main-process probe so the now-TTL-cached
  // settings handler can't return a stale pre-login status after a login lands.
  if (provider === 'claude') {
    return window.api.getClaudeAuthStatus({ forceRefresh: true });
  }
  if (provider === 'codex') {
    return window.api.getCodexAuthStatus({ forceRefresh: true });
  }
  if (provider === 'antigravity') {
    const snapshot = await window.api.getModelRegistry({ probe: true });
    const signIn = antigravitySignInState(snapshot);
    return {
      authenticated: signIn === 'connected',
      accountLabel: null,
      detail: null,
      error: signIn === 'unknown' ? "Couldn't check your Google login." : null,
    };
  }
  if (provider === 'opencode')
    return {
      authenticated: false,
      accountLabel: null,
      detail: null,
      error: null,
    };
  const gh = await window.api.getGitHubCliStatus();
  return {
    authenticated: gh.authenticated,
    accountLabel: gh.username,
    detail: null,
    error: gh.error,
  };
}

function StatusFooter({
  provider,
  status,
  trailing,
}: {
  provider: AuthTerminalProvider;
  status: AgentProviderAuthStatus | null;
  /** Optional control rendered flush-right in the footer (snapshots toggle). */
  trailing?: JSX.Element | null;
}): JSX.Element {
  if (provider === 'opencode')
    return (
      <Surface variant="section" boundary="top" data-testid="auth-login-status">
        <div className="px-6 py-3 text-s fg-secondary">
          Choose a provider and follow its login instructions.
        </div>
      </Surface>
    );
  return (
    <AuthLoginStatusBar data-testid="auth-login-status">
      {status === null ? (
        <StatusGlyph state="running" size={12} />
      ) : (
        <Dot tone={status.authenticated ? 'success' : 'danger'} />
      )}
      <div className="min-w-0 flex-1 text-s">
        {status === null && (
          <span className="fg-secondary">
            Checking your {providerLabel(provider)} account&hellip;
          </span>
        )}
        {status?.authenticated && (
          <span className="inline-flex flex-wrap items-baseline gap-2 fg-secondary">
            <span>
              Connected
              {status.accountLabel ? (
                <>
                  {' as '}
                  <span
                    className={`font-medium fg-primary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
                  >
                    {status.accountLabel}
                  </span>
                </>
              ) : null}
            </span>
            {status.detail ? (
              <span className="text-xs">({status.detail})</span>
            ) : null}
          </span>
        )}
        {status && !status.authenticated && (
          <StatusLabel>
            {status.error || `Not signed in to ${providerLabel(provider)}.`}
          </StatusLabel>
        )}
      </div>
      {trailing}
    </AuthLoginStatusBar>
  );
}

function LoginFailedView({
  provider,
  detail,
  failure,
  timedOut,
  onLogin,
  onCancel,
}: {
  provider: AuthTerminalProvider;
  detail?: string;
  failure?: InlineFailure;
  timedOut?: boolean;
  onLogin: () => void;
  onCancel: () => void;
}): JSX.Element {
  return (
    <div
      className="flex flex-col items-center justify-center gap-4 text-center"
      // At least the terminal's height, so the dialog keeps its size, and
      // taller when Technical details opens instead of spilling over the
      // header and footer.
      style={{ minHeight: TERMINAL_AREA_HEIGHT }}
    >
      {/* Full width: the error banner is a container-query box, so it adds no
          width of its own and collapses inside a shrink-to-fit column. */}
      <div className="flex w-full flex-col gap-1">
        <Heading level={3} variant="section">
          Couldn't connect {providerLabel(provider)}
        </Heading>
        {timedOut ? (
          <p
            className="text-s fg-secondary"
            data-testid="auth-login-failure-detail"
          >
            The login timed out after {CLAUDE_ATTEMPT_TIMEOUT_MS / 60_000}{' '}
            minutes.
          </p>
        ) : failure ? (
          <DesktopErrorBanner
            errorSource="auth-login-failure-detail"
            className="text-left"
            error={failure.error}
            {...(failure.details === undefined
              ? {}
              : { details: failure.details })}
            testId="auth-login-failure-detail"
          />
        ) : detail ? (
          <p
            className={`text-s fg-secondary ${POSTHOG_REPLAY_BLOCK_CLASS}`}
            data-testid="auth-login-failure-detail"
          >
            {detail}
          </p>
        ) : (
          <p className="text-s fg-secondary">
            {providerLabel(provider)} closed before the login finished.
          </p>
        )}
      </div>
      <div className="flex items-center gap-2">
        <Button
          size="compact"
          variant="secondary"
          onClick={onCancel}
          data-testid="auth-login-cancel"
        >
          Cancel
        </Button>
        <Button
          size="compact"
          variant="primary"
          onClick={onLogin}
          data-testid="auth-login-submit"
        >
          Try again
        </Button>
      </div>
    </div>
  );
}

export function AuthLoginModal(props: AuthLoginModalProps): JSX.Element {
  return props.provider === 'codex' ? (
    <CodexLoginModal
      onClose={props.onClose}
      ownerDocument={props.ownerDocument}
    />
  ) : (
    <TerminalAuthLoginModal {...props} />
  );
}

function TerminalAuthLoginModal({
  provider,
  onClose,
  ownerDocument,
  intro,
  introTestId,
  onCancel,
  windowHosted = false,
  onStartResult,
}: AuthLoginModalProps): JSX.Element {
  // Claude Code exits 0 only after a sign-in completes, wherever it runs, and
  // ends a failed one with a `Login failed: …` line.
  const claudeSignIn = provider === 'claude';
  // Claude Code finishes sign-in through its own browser callback; its
  // terminal stays available only as the paste-code fallback. Started from
  // another computer, the host prints the link and paste-code prompt instead
  // of opening its own browser, so the terminal is the sign-in.
  const browserSignIn = claudeSignIn && !isRemoteSignIn();
  const terminalFrameRef = useRef<HTMLDivElement | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const sessionIdRef = useRef<string | null>(null);
  const onCloseRef = useRef(onClose);
  const onStartResultRef = useRef(onStartResult);
  const loginOutputRef = useRef('');
  // Captures the account status from the mount-time status fetch only. The
  // login PTY waits for that fetch to settle so this stays the "before" side
  // of the account-change comparison even when the login flow completes fast.
  const baselineStatusRef = useRef<AgentProviderAuthStatus | null>(null);
  const openResumePrompt = useUsageLimitResumePromptStore((s) => s.open);
  const initializeObservability = useObservabilityStore((s) => s.initialize);
  const usage = useObservabilityStore((s) => s.usage);

  const [status, setStatus] = useState<AgentProviderAuthStatus | null>(null);
  const [preLoginStatusSettled, setPreLoginStatusSettled] = useState(false);
  const [view, setView] = useState<ModalView>({ kind: 'running' });
  const [attempt, setAttempt] = useState(0);
  const [selectionMenu, setSelectionMenu] = useState<{
    top: number;
    left: number;
  } | null>(null);
  // Default collapsed on every open: this component is conditionally mounted by
  // its callers, so a fresh `false` here means each open starts collapsed.
  const [snapshotsOpen, setSnapshotsOpen] = useState(false);
  const [nowMs, setNowMs] = useState<number>(() => Date.now());
  const [fallbackOpen, setFallbackOpen] = useState(false);
  // Status polls every two seconds; a failing streak records once.
  const statusFailureReportedRef = useRef(false);

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);
  useEffect(() => {
    onStartResultRef.current = onStartResult;
  }, [onStartResult]);
  useEffect(() => {
    if (fallbackOpen) terminalRef.current?.focus();
  }, [fallbackOpen]);

  // Snapshots only exist for the usage-tracked providers; GitHub has none.
  const snapshotProvider: AgentProviderType | null =
    provider === 'claude' || provider === 'codex' ? provider : null;

  // Load the observability snapshot so `usage.accountSnapshots` is populated
  // even when the user hasn't opened the Usage page this session.
  useEffect(() => {
    if (snapshotProvider) {
      void initializeObservability();
    }
  }, [snapshotProvider, initializeObservability]);

  const activeSummary = useMemo(
    () =>
      snapshotProvider
        ? usage.providers.find((p) => p.provider === snapshotProvider)
        : undefined,
    [usage.providers, snapshotProvider],
  );

  const relevantSnapshots = useMemo(
    () =>
      snapshotProvider
        ? computeRelevantAccountSnapshots(
            snapshotProvider,
            activeSummary?.accountEmail,
            activeSummary?.subscriptionLabel,
            usage.accountSnapshots ?? [],
            nowMs,
          )
        : [],
    [snapshotProvider, activeSummary, usage.accountSnapshots, nowMs],
  );

  const hasSnapshots = relevantSnapshots.length > 0;
  const snapshotsPanelOpen = snapshotsOpen && hasSnapshots;

  // Keep reset countdowns / future-window filtering fresh only while visible.
  useEffect(() => {
    if (!snapshotProvider || !snapshotsPanelOpen) {
      return;
    }
    const id = setInterval(() => setNowMs(Date.now()), NOW_TICK_MS);
    return (): void => clearInterval(id);
  }, [snapshotProvider, snapshotsPanelOpen]);

  useCurrentUiStateReporter('auth.loginModal', {
    open: true,
    provider,
    snapshotsAvailable: hasSnapshots,
    snapshotsPanelOpen,
  });

  const refreshStatus =
    useCallback(async (): Promise<AgentProviderAuthStatus | null> => {
      invalidateProviderCache(provider);
      try {
        const result = await fetchProviderStatus(provider);
        statusFailureReportedRef.current = false;
        setStatus(result);
        return result;
      } catch (error: unknown) {
        // The footer keeps its last status and the next poll tries again.
        if (!statusFailureReportedRef.current) {
          statusFailureReportedRef.current = true;
          reportClientAppError(error);
        }
        return null;
      }
    }, [provider]);

  const copyTerminalSelection = useCallback(async (): Promise<boolean> => {
    const text = terminalRef.current?.getSelection() ?? '';
    if (!text) {
      return false;
    }
    return copyTextToClipboard(text);
  }, []);

  // Initial fetch + polling. Continues across all views; cleared on unmount.
  // Only this effect's own mount-time fetch may seed `baselineStatusRef`.
  useEffect(() => {
    let cancelled = false;
    baselineStatusRef.current = null;
    setPreLoginStatusSettled(false);
    void refreshStatus()
      .then((result) => {
        if (cancelled) {
          return;
        }
        baselineStatusRef.current = result;
      })
      .finally(() => {
        if (!cancelled) {
          setPreLoginStatusSettled(true);
        }
      });
    const id = setInterval(() => {
      void refreshStatus();
    }, STATUS_POLL_MS);
    return (): void => {
      cancelled = true;
      clearInterval(id);
    };
  }, [refreshStatus]);

  // PTY + xterm lifecycle. Re-runs each time `attempt` changes (e.g. user
  // clicks Sign in after a failed attempt) so a fresh terminal and session
  // are created. The cleanup tears down the prior xterm + session.
  useEffect(() => {
    if (view.kind !== 'running') {
      return;
    }
    if (!preLoginStatusSettled) {
      return;
    }
    const host = hostRef.current;
    if (!host) {
      return;
    }
    loginOutputRef.current = '';

    const term = new Terminal({
      fontFamily:
        'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace',
      fontSize: 13,
      cursorBlink: true,
      allowProposedApi: true,
      scrollback: 5000,
      theme: { ...TERMINAL_THEME },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    const disposeLinks = installTerminalLinks(term, openSignInLink);
    terminalRef.current = term;
    // Drop focus into the terminal as soon as it mounts — some login flows
    // (notably `gh auth login`) prompt for input immediately, and the
    // DialogModal's close button would otherwise hold focus. The Claude
    // terminal starts hidden and takes focus when its fallback opens.
    if (!browserSignIn) term.focus();

    let cols = 80;
    let rows = 24;
    try {
      fit.fit();
      if (term.cols > 0 && term.rows > 0) {
        cols = term.cols;
        rows = term.rows;
      }
    } catch (error: unknown) {
      // FitAddon skips a host with no layout yet; a throw is unexpected.
      // Fall back to the size above.
      reportClientAppError(error);
    }

    // Events that arrive while the start is pending, before this dialog
    // knows its session: a sign-in can print its link, or even exit, before
    // the start answers. Replayed in order once the answer names the session.
    let starting = true;
    const early: (
      | { kind: 'output'; event: AuthTerminalOutputEvent }
      | { kind: 'exit'; event: AuthTerminalExitEvent }
    )[] = [];
    const keepEarly = (entry: (typeof early)[number]): boolean => {
      if (!starting || sessionIdRef.current !== null) return false;
      if (early.length < MAX_EARLY_EVENTS) early.push(entry);
      return true;
    };

    const handleOutput = (event: AuthTerminalOutputEvent): void => {
      if (event.sessionId !== sessionIdRef.current) {
        return;
      }
      term.write(event.data);
      loginOutputRef.current = `${loginOutputRef.current}${event.data}`.slice(
        -32_768,
      );
    };
    const offOutput = window.api.authTerminal.onOutput((event) => {
      if (!keepEarly({ kind: 'output', event })) handleOutput(event);
    });

    const handleExit = (event: AuthTerminalExitEvent): void => {
      if (event.sessionId !== sessionIdRef.current) {
        return;
      }
      const exitCode = event.exitCode ?? null;
      term.write(
        `\r\n\x1b[2m[process exited with code ${exitCode ?? '?'}]\x1b[0m\r\n`,
      );
      // Forget the dead session immediately so cleanup writes don't try to
      // stop a PTY that already exited on its own.
      sessionIdRef.current = null;
      // The native Google sign-in exits zero after authentication. Model
      // discovery is separate and can still be empty or unavailable.
      if (provider === 'antigravity') {
        if (exitCode === 0 && (event.signal == null || event.signal === '0')) {
          onCloseRef.current();
          void refreshStatus();
        } else
          setView({
            kind: 'login-failed',
            exitCode,
            detail:
              findAntigravityLoginFailure(loginOutputRef.current) ?? undefined,
          });
        return;
      }
      setView({ kind: 'exit-checking', exitCode });
      void refreshStatus().then((result) => {
        // Claude Code exits 0 only after a sign-in completes; a failed account
        // change can leave the previous account signed in.
        if (
          (result?.authenticated && (!claudeSignIn || exitCode === 0)) ||
          (provider === 'opencode' && exitCode === 0)
        ) {
          if (
            result !== null &&
            (provider === 'claude' || provider === 'codex') &&
            isDifferentProviderAccount(
              provider,
              baselineStatusRef.current,
              result,
            )
          ) {
            openResumePrompt(provider);
          }
          onCloseRef.current();
        } else {
          setView({
            kind: 'login-failed',
            exitCode,
            detail: claudeSignIn
              ? (findClaudeLoginFailure(loginOutputRef.current) ?? undefined)
              : undefined,
          });
        }
      });
    };
    const offExit = window.api.authTerminal.onExit((event) => {
      if (!keepEarly({ kind: 'exit', event })) handleExit(event);
    });

    const fallbackTimer = browserSignIn
      ? setTimeout(() => setFallbackOpen(true), CLAUDE_FALLBACK_REVEAL_MS)
      : null;
    // Leaving `running` tears this effect down, which stops the session. A
    // remote sign-in is bounded the same way: its paste prompt waits forever.
    const attemptTimer = claudeSignIn
      ? setTimeout(
          () =>
            setView({ kind: 'login-failed', exitCode: null, timedOut: true }),
          CLAUDE_ATTEMPT_TIMEOUT_MS,
        )
      : null;

    const inputDisposable = term.onData((data) => {
      const sessionId = sessionIdRef.current;
      if (!sessionId) {
        return;
      }
      void window.api.authTerminal
        .write({ sessionId, data })
        .catch((error: unknown) => {
          // A stale session id just no-ops on main, so a rejection is
          // unexpected.
          reportClientAppError(error);
        });
    });

    const updateSelectionMenu = (): void => {
      if (term.cols <= 0 || term.rows <= 0 || !term.getSelection()) {
        setSelectionMenu(null);
        return;
      }
      const range = term.getSelectionPosition();
      if (!range) {
        setSelectionMenu(null);
        return;
      }
      const frame = terminalFrameRef.current;
      if (!frame) {
        setSelectionMenu(null);
        return;
      }
      const hostRect = host.getBoundingClientRect();
      const frameRect = frame.getBoundingClientRect();
      if (hostRect.width <= 0 || hostRect.height <= 0) {
        setSelectionMenu(null);
        return;
      }

      const cellWidth = hostRect.width / term.cols;
      const cellHeight = hostRect.height / term.rows;
      const viewportY = term.buffer.active.viewportY;
      const startTopY = (range.start.y - viewportY) * cellHeight;
      const endBottomY = (range.end.y - viewportY + 1) * cellHeight;
      const endX = (range.end.x + 1) * cellWidth;
      const menuHeight = 28;
      const menuEstimatedWidth = 76;
      const margin = 6;
      const hostOffsetTop = hostRect.top - frameRect.top;
      const hostOffsetLeft = hostRect.left - frameRect.left;

      const aboveTop = startTopY - menuHeight - margin;
      const belowTop = endBottomY + margin;
      let top: number;
      if (aboveTop >= margin) {
        top = aboveTop;
      } else if (belowTop + menuHeight <= hostRect.height - margin) {
        top = belowTop;
      } else {
        top = margin;
      }
      top = Math.max(
        margin,
        Math.min(top, hostRect.height - menuHeight - margin),
      );

      let left = endX - menuEstimatedWidth;
      if (left < margin) {
        left = Math.min(
          endX + margin,
          hostRect.width - menuEstimatedWidth - margin,
        );
      }
      left = Math.max(
        margin,
        Math.min(left, hostRect.width - menuEstimatedWidth - margin),
      );

      setSelectionMenu({
        top: hostOffsetTop + top,
        left: hostOffsetLeft + left,
      });
    };

    const selectionDisposable = term.onSelectionChange(updateSelectionMenu);
    const scrollDisposable = term.onScroll(updateSelectionMenu);

    let disposed = false;
    let resizeObserver: ResizeObserver | null = null;

    void window.api.authTerminal
      .start({ provider, cols, rows })
      .then((response) => {
        starting = false;
        if (!response?.sessionId) {
          throw new Error('Auth terminal start returned no session ID');
        }
        if (disposed) {
          void window.api.authTerminal
            .stop({ sessionId: response.sessionId })
            .catch((error: unknown) => {
              reportClientAppError(error);
            });
          return;
        }
        sessionIdRef.current = response.sessionId;
        // `disposed` drops a replaced attempt's result above.
        onStartResultRef.current?.(true);
        for (const entry of early.splice(0)) {
          if (entry.kind === 'output') handleOutput(entry.event);
          else handleExit(entry.event);
        }

        if (typeof ResizeObserver !== 'undefined') {
          resizeObserver = new ResizeObserver(() => {
            try {
              fit.fit();
            } catch (error: unknown) {
              reportClientAppError(error);
              return;
            }
            const sessionId = sessionIdRef.current;
            if (!sessionId) {
              return;
            }
            if (term.cols <= 0 || term.rows <= 0) {
              return;
            }
            void window.api.authTerminal
              .resize({
                sessionId,
                cols: term.cols,
                rows: term.rows,
              })
              .catch((error: unknown) => {
                reportClientAppError(error);
              });
            updateSelectionMenu();
          });
          resizeObserver.observe(host);
        }
      })
      .catch((error: unknown) => {
        starting = false;
        early.length = 0;
        if (disposed) return;
        // Any rejected start is a failed start, shown or not.
        onStartResultRef.current?.(false);
        const appError = toAppError(resolveClientAppError(error));
        const message = `The ${providerLabel(provider)} login didn't open.`;
        // Say so instead of waiting on a browser that never opened (Claude's
        // terminal starts hidden) or on a terminal with no process behind it.
        setView({
          kind: 'login-failed',
          exitCode: null,
          ...(appError === undefined
            ? { detail: message }
            : { failure: inlineFailure(appError, message) }),
        });
      });

    return (): void => {
      disposed = true;
      if (fallbackTimer) clearTimeout(fallbackTimer);
      if (attemptTimer) clearTimeout(attemptTimer);
      offOutput();
      offExit();
      try {
        inputDisposable.dispose();
      } catch (error: unknown) {
        reportClientAppError(error);
      }
      try {
        selectionDisposable.dispose();
        scrollDisposable.dispose();
      } catch (error: unknown) {
        reportClientAppError(error);
      }
      setSelectionMenu(null);
      if (resizeObserver) {
        resizeObserver.disconnect();
        resizeObserver = null;
      }
      const sessionId = sessionIdRef.current;
      if (sessionId) {
        void window.api.authTerminal
          .stop({ sessionId })
          .catch((error: unknown) => {
            reportClientAppError(error);
          });
        sessionIdRef.current = null;
      }
      if (!windowHosted) invalidateProviderCache(provider);
      disposeLinks();
      try {
        term.dispose();
      } catch (error: unknown) {
        reportClientAppError(error);
      }
      if (terminalRef.current === term) {
        terminalRef.current = null;
      }
    };
  }, [
    attempt,
    browserSignIn,
    claudeSignIn,
    openResumePrompt,
    preLoginStatusSettled,
    provider,
    refreshStatus,
    view.kind,
    windowHosted,
  ]);

  const handleLogin = useCallback((): void => {
    setView({ kind: 'running' });
    setAttempt((a) => a + 1);
  }, []);

  const showTerminal = view.kind === 'running' || view.kind === 'exit-checking';

  const terminalFrame = (
    <AuthLoginTerminalFrame
      ref={terminalFrameRef}
      // An outer hairline: the terminal canvas covers an inset one.
      style={{
        height: TERMINAL_AREA_HEIGHT,
        backgroundColor: TERMINAL_BG_COLOR,
      }}
    >
      <div
        ref={hostRef}
        data-testid="auth-login-terminal"
        className={`${POSTHOG_REPLAY_BLOCK_CLASS} absolute inset-0 p-2`}
      />
      {selectionMenu !== null ? (
        <TerminalSelectionMenu
          top={selectionMenu.top}
          left={selectionMenu.left}
          onCopy={copyTerminalSelection}
        />
      ) : null}
    </AuthLoginTerminalFrame>
  );

  const snapshotsToggle = hasSnapshots ? (
    <Button
      size="compact"
      variant="secondary"
      onClick={(): void => setSnapshotsOpen((value) => !value)}
      aria-expanded={snapshotsPanelOpen}
      data-testid="auth-login-snapshots-toggle"
      className="shrink-0"
    >
      Other account snapshots
      <ChevronRightIcon
        size="sm"
        aria-hidden
        className={`transition-transform ${
          snapshotsPanelOpen ? 'rotate-90' : ''
        }`}
      />
    </Button>
  ) : null;

  return (
    <DialogModal
      inset="flush"
      onClose={onClose}
      title={`Connect ${providerLabel(provider)}`}
      subtitle={
        browserSignIn ? undefined : 'Follow the steps in the terminal below.'
      }
      maxWidth={snapshotsPanelOpen ? '4xl' : '3xl'}
      closeOnBackdrop
      {...(windowHosted ? { restoreFocusWhen: () => false } : {})}
      overlayClassName="z-modal"
      ownerDocument={ownerDocument}
    >
      <div className="flex" data-testid="auth-login-modal">
        <div className="flex min-w-0 flex-1 flex-col">
          {intro ? (
            <p
              className="px-6 pt-2 text-s fg-primary"
              data-testid={introTestId}
            >
              {intro}
            </p>
          ) : null}
          {onCancel ? (
            <div className="px-6 pt-2">
              <Button
                variant="secondary"
                size="compact"
                data-testid="github-connect-cancel"
                onClick={onCancel}
              >
                Cancel
              </Button>
            </div>
          ) : null}
          {showTerminal && browserSignIn ? (
            <div className="flex flex-col gap-4 px-6 pt-2 pb-4">
              <div
                className="flex items-center gap-2 text-s fg-primary"
                data-testid="auth-login-browser-status"
                aria-live="polite"
              >
                <StatusGlyph state="running" size={12} />
                {view.kind === 'running'
                  ? "Finish logging in with your browser. This window updates when you're done."
                  : `Checking your ${providerLabel(provider)} account…`}
              </div>
              <Disclosure
                label="Trouble logging in?"
                open={fallbackOpen}
                onOpenChange={setFallbackOpen}
                keepMounted
                dataTestId="auth-login-fallback"
              >
                <p className="text-s fg-secondary">
                  Open the link in the terminal and log in. Then paste the code
                  here and press Enter. The code stays hidden as you paste.
                </p>
                {terminalFrame}
              </Disclosure>
            </div>
          ) : showTerminal ? (
            <div className="px-6 pt-2 pb-4">{terminalFrame}</div>
          ) : (
            <div className="px-6 pt-2 pb-4">
              <LoginFailedView
                provider={provider}
                detail={view.detail}
                {...(view.failure === undefined
                  ? {}
                  : { failure: view.failure })}
                timedOut={view.timedOut}
                onLogin={handleLogin}
                onCancel={onCancel ?? onClose}
              />
            </div>
          )}
          <StatusFooter
            provider={provider}
            status={status}
            trailing={snapshotsToggle}
          />
        </div>
        {snapshotsPanelOpen && snapshotProvider ? (
          // `relative` host + `absolute inset-0` scroller keeps the panel's
          // height pinned to the terminal column so tall snapshot content
          // scrolls internally instead of growing the modal.
          <AuthLoginSnapshotRail data-testid="auth-login-snapshots-panel">
            <div className="absolute inset-0 overflow-y-auto overscroll-contain p-4">
              <OtherAccountSnapshotsPanel
                provider={snapshotProvider}
                snapshots={relevantSnapshots}
                nowMs={nowMs}
              />
            </div>
          </AuthLoginSnapshotRail>
        ) : null}
      </div>
    </DialogModal>
  );
}
