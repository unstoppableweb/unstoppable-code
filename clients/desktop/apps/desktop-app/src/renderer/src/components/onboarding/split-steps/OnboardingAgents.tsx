import { openAccountScreen } from '@/lib/account-screen';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type ReactNode,
} from 'react';
import type {
  AgentProviderAuthStatus,
  CodexLoginState,
} from '@canopy/desktop-shared/types';
import { reportClientAppError } from '@canopy/desktop-instrumentation/client';
import { isGuestAccount } from '@canopy/desktop-shared/lib/guest-account';
import {
  isProviderSignInLink,
  isRemoteSignInLink,
} from '@canopy/desktop-shared/lib/provider-sign-in-links';
import {
  AI_CREDITS_PURCHASE_LABEL,
  AI_CREDITS_REOPEN_BILLING_LABEL,
  Button,
  aiCreditsHandoffSentence,
  OnboardingAgentList,
  OnboardingAgentRow,
  type OnboardingAgentRowState,
} from '@canopy/ui-shared/components';
import {
  ForkSplitIcon,
  KeyIcon,
  LinkIcon,
  LogoutIcon,
  PencilIcon,
  RefreshIcon,
  SettingsIcon,
  TerminalIcon,
} from '@canopy/ui-shared/icons/AppIcons';
import { ModelProviderIcon } from '@canopy/ui-shared';
import type { HarnessSetupClient } from '@canopy/app-core';
import { useOptionalCanopyClient } from '@canopy/app-state/CanopyClientProvider';
import {
  useAntigravityRuntime,
  useCursorConnection,
} from '@canopy/ui-app/harness-setup';
import { BrandLogo } from '@/components/BrandLogo';
import { DesktopErrorBanner } from '@/components/shared/DesktopErrorBanner';
import { DesktopHarnessSetupHost } from '@/components/settings/DesktopHarnessSetupHost';
import { CloudAuthPanel } from '@/components/auth/CloudAuthPanel';
import {
  DesktopAiGatewaySetupPanel,
  useDesktopAiGatewayEntry,
  useGatewayKeyReady,
} from '@/components/aiGateway/DesktopAiGatewayEntry';
import {
  didGuestMergeFail,
  showGuestMergeFailureToast,
} from '@/components/auth/guestMergeFailure';
import {
  useCanopyCloudAuth,
  type CanopyCloudConnectSuccess,
} from '@/components/auth/useCanopyCloudAuth';
import {
  GetAiCreditsCta,
  type GetAiCreditsHandoffState,
} from '@/components/chat/GetAiCreditsCta';
import {
  isRemoteSignIn,
  openSignInLink,
} from '@/lib/remote-control/open-sign-in-link';
import { aiCreditsHandoffCopy } from '@/components/chat/aiCreditsHandoffCopy';
import { isDifferentProviderAccount } from '@/lib/accountChangeDetection';
import { useUsageLimitResumePromptStore } from '@/stores/usageLimitResumePromptStore';
import { useAntigravityConnection } from '@/hooks/useAntigravityConnection';
import {
  invalidateAiCreditsAvailabilityCache,
  useAiCreditsAvailability,
} from '@/hooks/useAiCreditsAvailability';
import {
  invalidateClaudeAuthStatusCache,
  useClaudeAuthStatus,
} from '@/hooks/useClaudeAuthStatus';
import {
  invalidateCodexAuthStatusCache,
  useCodexAuthStatus,
} from '@/hooks/useCodexAuthStatus';
import { useCopilotConnection } from '@/hooks/useCopilotConnection';
import { useOpenCodeConnection } from '@/hooks/useOpenCodeConnection';
import {
  isAntigravityHarnessReleased,
  useAntigravityHostSupported,
} from '@/lib/antigravity-settings';
import { brand } from '@/lib/brand';
import {
  setOnboardingGatewayConfigured,
  setOnboardingGatewayDraft,
} from './onboardingGatewayDraft';
import { useAuthTerminalLive } from './authTerminalLive';
import { InlineAuthTerminal } from './InlineAuthTerminal';
import { type InlineFailure } from '@/lib/inline-app-error';
import { presentRendererAppError } from '@/lib/renderer-app-error';
import { useFeatureFlagsStore } from '@/stores/featureFlagsStore';
import { useModelCatalogStore } from '@/stores/modelCatalogStore';
import { useObservabilityStore } from '@/stores/observabilityStore';

/** What a row says while the person finishes a sign-in in the browser. */
const IN_BROWSER = 'Finish logging in from your browser';

/**
 * The list's marks, one ink each, sized so six different brands sit at one
 * weight in their 24px box (a fifth over the sizes tuned for a 20px box).
 */
const GLYPH_PX = {
  claude: 20,
  codex: 19,
  cursor: 20,
  copilot: 20,
  opencode: 18,
  antigravity: 23,
} as const;

type SubscriptionId = keyof typeof GLYPH_PX;

function AgentMark({ id }: { readonly id: SubscriptionId }): JSX.Element {
  return (
    <ModelProviderIcon
      provider={id}
      central
      exactSize
      size={GLYPH_PX[id]}
      aria-hidden
    />
  );
}

/** A failure's one line: our own sentence, or a known error's title. */
function failureLine(failure: InlineFailure): string {
  return typeof failure.error === 'string'
    ? failure.error
    : presentRendererAppError(failure.error).copy.title;
}

function modelCount(count: number): string {
  return `${String(count)} ${count === 1 ? 'model' : 'models'}`;
}

/**
 * The idle line for an agent the app downloads support for on the first
 * press, so a press never starts a download unannounced (CAN-9592). Framed
 * as what the app gains: people often have the agent's own tool already.
 */
function supportLine(
  agent: string,
  installed: boolean,
  archiveBytes: number | undefined,
): string | undefined {
  if (installed) return undefined;
  return archiveBytes
    ? `Add ${agent} support · ${String(Math.round(archiveBytes / 1_000_000))} MB`
    : `Add ${agent} support`;
}

function downloadProgress(percent: number | undefined): number | undefined {
  return percent === undefined ? undefined : percent / 100;
}

/**
 * Sign-ins that run in a terminal under their row (Claude, OpenCode,
 * Antigravity) share main's one sign-in terminal, and a new one ends the one
 * running. The sign-in window is modal, so it never meets this; here the rows
 * sit side by side, so one runs at a time and the others wait for it.
 */
interface TerminalSlot {
  readonly owner: string | null;
  readonly setOwner: (update: (owner: string | null) => string | null) => void;
}

const TerminalSlotContext = createContext<TerminalSlot>({
  owner: null,
  setOwner: () => undefined,
});

const WAITING = 'Finish the login in progress first';

/** Holds the slot while `active`; true while another row holds it. */
function useTerminalSlot(id: string, active: boolean): boolean {
  const { owner, setOwner } = useContext(TerminalSlotContext);
  // A row that became active while another held the slot takes it once it
  // is free, so its sign-in starts then.
  useEffect(() => {
    if (active) setOwner((current) => current ?? id);
    else setOwner((current) => (current === id ? null : current));
  }, [active, id, owner, setOwner]);
  useEffect(
    () => (): void => setOwner((current) => (current === id ? null : current)),
    [id, setOwner],
  );
  return owner !== null && owner !== id;
}

/** A row's state while another row's terminal sign-in runs. */
function waitForTerminal(
  state: OnboardingAgentRowState,
): OnboardingAgentRowState {
  switch (state.kind) {
    case 'idle':
      return { ...state, waiting: WAITING };
    case 'failed':
      return { kind: 'idle', onConnect: state.retry, waiting: WAITING };
    case 'connected':
      return {
        ...state,
        menu: state.menu.map((item) => ({
          ...item,
          disabled: true,
          disabledReason: WAITING,
        })),
      };
    case 'connecting':
      // Its own terminal (`expanded`) and any action that would start one
      // wait; the row can still be cancelled.
      return state.action === undefined && state.expanded === undefined
        ? state
        : {
            ...state,
            action: undefined,
            more: undefined,
            expanded: undefined,
            status: WAITING,
          };
    default:
      return state;
  }
}

/** How long Claude's browser sign-in runs before its code can be pasted. */
const CLAUDE_CODE_AFTER_MS = 2 * 60_000;
/** How long a Claude sign-in may take before it is called timed out. */
const CLAUDE_TIMEOUT_MS = 10 * 60_000;

/**
 * Claude: `claude auth login` runs under the row, as the sign-in window runs
 * it, out of sight while the person signs in in the browser. If the browser
 * can't hand the sign-in back, its terminal opens under the row for the code
 * (after two minutes, or at once from the ⋯ menu).
 */
function ClaudeAgentRow(): JSX.Element {
  const [key, setKey] = useState(0);
  const status = useClaudeAuthStatus(key, { forceRefreshOnMount: true });
  const [attempt, setAttempt] = useState<{
    readonly id: number;
    readonly baseline: AgentProviderAuthStatus | null;
  } | null>(null);
  // In a window that shows another computer no browser opens there: the
  // sign-in link is printed in the terminal, so it shows from the start.
  const [showCode, setShowCode] = useState(isRemoteSignIn);
  const [failure, setFailure] = useState<string | null>(null);
  const openResumePrompt = useUsageLimitResumePromptStore(
    (store) => store.open,
  );
  const refreshUsage = useObservabilityStore(
    (store) => store.refreshProviderUsageDetails,
  );
  const attemptId = attempt?.id;
  // The attempt now running, so a status check that settles after it was
  // cancelled, timed out, replaced or left with the step changes nothing.
  const current = useRef<number | null>(null);
  useEffect(() => {
    current.current = attemptId ?? null;
  }, [attemptId]);
  useEffect(
    () => (): void => {
      current.current = null;
    },
    [],
  );
  useEffect(() => {
    if (attemptId === undefined) return undefined;
    const code = window.setTimeout(
      () => setShowCode(true),
      CLAUDE_CODE_AFTER_MS,
    );
    const timeout = window.setTimeout(() => {
      setAttempt(null);
      setFailure('Login timed out');
    }, CLAUDE_TIMEOUT_MS);
    return (): void => {
      window.clearTimeout(code);
      window.clearTimeout(timeout);
    };
  }, [attemptId]);
  const start = (): void => {
    setFailure(null);
    setShowCode(isRemoteSignIn());
    setAttempt({ id: Date.now(), baseline: status });
  };
  const finish = async (
    id: number,
    baseline: AgentProviderAuthStatus | null,
    exitCode: number | null,
  ): Promise<void> => {
    invalidateClaudeAuthStatusCache();
    const result = await window.api
      .getClaudeAuthStatus({ forceRefresh: true })
      .catch((error: unknown): null => {
        reportClientAppError(error);
        return null;
      });
    if (current.current !== id) return;
    setAttempt(null);
    setKey((value) => value + 1);
    // Claude Code exits 0 only once a sign-in completes.
    if (result?.authenticated === true && exitCode === 0) {
      if (isDifferentProviderAccount('claude', baseline, result))
        openResumePrompt('claude');
      void refreshUsage('claude').catch((error: unknown): void => {
        reportClientAppError(error);
      });
      return;
    }
    // A fixed line: Claude Code's own failure line can name the account, and
    // the row is not kept out of session replay (the terminal is).
    setFailure('Login didn’t finish');
  };
  // Held until its terminal is gone, a start still on its way included.
  const terminalLive = useAuthTerminalLive('claude');
  const waiting = useTerminalSlot('claude', attempt !== null || terminalLive);
  const own: OnboardingAgentRowState =
    attempt !== null
      ? {
          kind: 'connecting',
          status: showCode
            ? isRemoteSignIn()
              ? 'Open the link below, then paste the code here'
              : 'Paste the code from your browser below'
            : IN_BROWSER,
          asks: true,
          more: showCode
            ? []
            : [
                {
                  id: 'code',
                  label: 'Paste a code',
                  icon: <TerminalIcon size="md" />,
                  run: (): void => setShowCode(true),
                },
              ],
          cancel: (): void => setAttempt(null),
          expanded: (
            <div className={showCode ? 'pb-4' : undefined}>
              <InlineAuthTerminal
                key={attempt.id}
                provider="claude"
                hidden={!showCode}
                onExit={(exitCode): void =>
                  void finish(attempt.id, attempt.baseline, exitCode)
                }
                onStartFailed={(error): void => {
                  reportClientAppError(error);
                  setAttempt(null);
                  setFailure('Couldn’t start login');
                }}
              />
            </div>
          ),
        }
      : failure !== null
        ? {
            kind: 'failed',
            message: failure,
            retry: start,
            cancel: (): void => setFailure(null),
          }
        : status === null
          ? { kind: 'checking' }
          : status.authenticated
            ? {
                kind: 'connected',
                line: status.accountEmail ?? status.accountLabel,
                menu: [
                  {
                    id: 'change',
                    label: 'Change account',
                    icon: <RefreshIcon size="md" />,
                    testId: 'onboarding-claude-change',
                    onSelect: start,
                  },
                ],
              }
            : { kind: 'idle', onConnect: start };
  const state = waiting ? waitForTerminal(own) : own;
  return (
    <OnboardingAgentRow
      name="Claude"
      mark={<AgentMark id="claude" />}
      state={state}
      data-testid="onboarding-agent-claude"
    />
  );
}

/**
 * Codex: its sign-in runs from the row, as the sign-in window runs it
 * (`CodexLoginModal`): the browser opens by itself, a device code shows in
 * the row when asked for, and running work is paused only when the person
 * says so.
 */
/**
 * A Codex sign-in that ends with work still paused (cancelled, left with
 * the step, or stopped at a failed verification) hands that work to the
 * resume prompt, as the sign-in window does, so nothing stays paused with
 * no way back.
 */
function handOffPausedWork(state: CodexLoginState): void {
  if (
    (state.phase === 'complete' || state.phase === 'verification-failed') &&
    state.activeWorkCount > 0
  )
    useUsageLimitResumePromptStore.getState().openAuthentication(state);
}

/**
 * Cancels this row's Codex sign-in. On a signed-out host the cancel's own
 * account check fails and main keeps the attempt open as a failed check, to
 * retry or cancel again, as the sign-in window offers. With work paused, the
 * resume prompt takes it over with those choices; with none, nothing here
 * would show it, so it is cancelled again, which closes it without checking.
 */
async function cancelCodexSignIn(): Promise<void> {
  const state = await window.api.codexLogin.cancel();
  if (state.phase === 'verification-failed' && state.activeWorkCount === 0) {
    await window.api.codexLogin.cancel();
    return;
  }
  handOffPausedWork(state);
}

/**
 * A sign-in left with the step while main still checks the account: the
 * check goes on, and what it ends with is handled as the row would have,
 * so a verified sign-in still lets paused work resume and a failed one keeps
 * its Retry. A failed check with no work paused has nothing to show it, so
 * it is cancelled, which closes it.
 */
function settleCodexSignInAfterLeaving(attemptId: string | null): void {
  const off = window.api.codexLogin.onState((next): void => {
    if (next.attemptId !== attemptId || next.phase === 'verifying') return;
    off();
    if (next.phase === 'verification-failed' && next.activeWorkCount === 0) {
      void cancelCodexSignIn().catch((error: unknown): void => {
        reportClientAppError(error);
      });
      return;
    }
    if (next.phase === 'complete') invalidateCodexAuthStatusCache();
    handOffPausedWork(next);
  });
}

/**
 * The agents step closed mid sign-in. Main decides from the attempt as it is
 * now, not the last state this window heard of: one already checking its
 * account goes on, and its result is handled as the row would have; a failed
 * check goes to the resume prompt with its Retry (or, with no work paused,
 * is closed); anything earlier is cancelled.
 */
async function leaveCodexSignIn(): Promise<void> {
  const state = await window.api.codexLogin.cancel({ leaving: true });
  if (state.phase === 'verifying') {
    settleCodexSignInAfterLeaving(state.attemptId);
    return;
  }
  if (state.phase === 'verification-failed' && state.activeWorkCount === 0) {
    await window.api.codexLogin.cancel();
    return;
  }
  if (state.phase === 'complete') invalidateCodexAuthStatusCache();
  handOffPausedWork(state);
}

/**
 * Opens Codex's sign-in page as the sign-in window does (`CodexLoginModal`):
 * here, main opens this computer's browser; in a window that shows another
 * computer, the device-code page that computer published opens in this
 * computer's browser, and only if it is OpenAI's. Resolves false when
 * nothing opened.
 */
async function openCodexSignInPage(
  state: CodexLoginState | null,
): Promise<boolean> {
  if (isRemoteSignIn()) {
    const url = state?.verificationUrl;
    return (
      url !== undefined &&
      isProviderSignInLink('codex', url) &&
      openSignInLink(url)
    );
  }
  await window.api.codexLogin.openBrowser();
  return true;
}

function CodexAgentRow(): JSX.Element {
  const [key, setKey] = useState(0);
  const status = useCodexAuthStatus(key);
  const [session, setSession] = useState<number | null>(null);
  const [login, setLogin] = useState<CodexLoginState | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const opened = useRef<string | null>(null);
  // An attempt main is still running for this row, and its latest start, so
  // leaving the step mid sign-in cancels it once that start settles (as the
  // sign-in window does): main would otherwise keep Codex work paused.
  const live = useRef(false);
  const started = useRef<Promise<unknown>>(Promise.resolve());
  // The attempt this row started, once its start answers; until then its
  // pushes wait in `pending`.
  const attemptId = useRef<string | null>(null);
  const awaiting = useRef(false);
  const pending = useRef<CodexLoginState[]>([]);
  const receive = useRef<(next: CodexLoginState) => void>(() => undefined);
  receive.current = (next): void => {
    setLogin(next);
    if (next.phase !== 'complete') return;
    live.current = false;
    setSession(null);
    if (next.outcome === 'cancelled') {
      handOffPausedWork(next);
      return;
    }
    if (next.outcome === 'failed' && next.activeWorkCount === 0) {
      setFailure(next.error ?? 'Login didn’t finish');
      return;
    }
    invalidateCodexAuthStatusCache();
    setKey((value) => value + 1);
    if (next.activeWorkCount > 0)
      useUsageLimitResumePromptStore.getState().openAuthentication(next);
  };
  const begin = (
    method: 'chatgpt' | 'chatgptDeviceCode',
    confirmPause: boolean,
  ): void => {
    live.current = true;
    // A new start may be a new attempt (Pause starts one): its pushes are
    // held until the start answers with the attempt's id.
    attemptId.current = null;
    awaiting.current = true;
    pending.current = [];
    const attempt = window.api.codexLogin
      .start({ confirmPause, method })
      .then((next): void => {
        // Another window's sign-in is running: nothing started here.
        if (next.refusal === 'already-running') {
          live.current = false;
          attemptId.current = null;
          awaiting.current = false;
          pending.current = [];
          setSession(null);
          setLogin(null);
          setFailure('Login is already open in another window');
          return;
        }
        // Pushes held while the start was out: only this attempt's count,
        // and they are newer than the start's answer.
        const held = pending.current.filter(
          (state) => state.attemptId === next.attemptId,
        );
        pending.current = [];
        attemptId.current = next.attemptId;
        awaiting.current = false;
        if (held.length === 0) receive.current(next);
        else for (const state of held) receive.current(state);
      })
      .catch((error: unknown): void => {
        reportClientAppError(error);
        live.current = false;
        awaiting.current = false;
        pending.current = [];
        setSession(null);
        setFailure('Couldn’t start login');
      });
    started.current = attempt;
  };
  useEffect(() => {
    if (session === null) return undefined;
    // Only this row's attempt: a push that arrives before its start answers
    // is held, and the answer settles whose it was.
    const off = window.api.codexLogin.onState((next): void => {
      if (awaiting.current) {
        pending.current.push(next);
        return;
      }
      if (next.attemptId !== attemptId.current) return;
      receive.current(next);
    });
    // A window that shows another computer can't open that computer's
    // browser: it signs in with a code, as the sign-in window does.
    begin(isRemoteSignIn() ? 'chatgptDeviceCode' : 'chatgpt', false);
    return (): void => {
      off();
      if (!live.current) return;
      live.current = false;
      // Once its start settles, main says where the attempt stands: a check
      // under way or a failed one isn't cancelled (`leaveCodexSignIn`).
      void started.current
        .then(leaveCodexSignIn)
        .catch((error: unknown): void => {
          reportClientAppError(error);
        });
    };
  }, [session]);
  // A browser that didn't open says so, with Open browser to try again (as
  // the sign-in window does).
  const [browserFailed, setBrowserFailed] = useState(false);
  const openBrowser = (): void => {
    setBrowserFailed(false);
    openCodexSignInPage(login).then(
      (opened): void => setBrowserFailed(!opened),
      (error: unknown): void => {
        reportClientAppError(error);
        setBrowserFailed(true);
      },
    );
  };
  // The browser opens by itself once sign-in waits on it, once per attempt.
  useEffect(() => {
    if (
      login?.phase !== 'waiting' ||
      !login.attemptId ||
      opened.current === `${login.attemptId}:${login.method ?? ''}`
    )
      return;
    opened.current = `${login.attemptId}:${login.method ?? ''}`;
    setBrowserFailed(false);
    openCodexSignInPage(login).then(
      (opened): void => setBrowserFailed(!opened),
      (error: unknown): void => {
        reportClientAppError(error);
        setBrowserFailed(true);
      },
    );
  }, [login]);
  const start = (): void => {
    setFailure(null);
    setLogin(null);
    setSession(Date.now());
  };
  const cancel = (): void => {
    live.current = false;
    setSession(null);
    setLogin(null);
    void cancelCodexSignIn().catch((error: unknown): void => {
      reportClientAppError(error);
    });
  };
  const state: OnboardingAgentRowState =
    session !== null
      ? login?.phase === 'confirm'
        ? {
            kind: 'connecting',
            status: 'Pause running work to log in',
            asks: true,
            action: {
              label: 'Pause',
              run: (): void =>
                begin(
                  login.method ??
                    (isRemoteSignIn() ? 'chatgptDeviceCode' : 'chatgpt'),
                  true,
                ),
            },
            cancel,
          }
        : login?.phase === 'waiting' &&
            login.method === 'chatgptDeviceCode' &&
            login.userCode
          ? {
              kind: 'connecting',
              status: 'Enter this code in your browser',
              asks: true,
              code: { value: login.userCode },
              action: {
                label: 'Open',
                run: openBrowser,
              },
              cancel,
            }
          : login?.phase === 'waiting'
            ? {
                kind: 'connecting',
                status: browserFailed ? 'The browser didn’t open' : IN_BROWSER,
                asks: true,
                action: browserFailed
                  ? { label: 'Open browser', run: openBrowser }
                  : undefined,
                more: [
                  {
                    id: 'device-code',
                    label: 'Use a device code',
                    icon: <LinkIcon size="md" />,
                    run: (): void => begin('chatgptDeviceCode', true),
                  },
                ],
                cancel,
              }
            : login?.phase === 'verification-failed'
              ? {
                  kind: 'failed',
                  message: login.error ?? 'Couldn’t check the login',
                  retry: (): void =>
                    void window.api.codexLogin
                      .retryVerification()
                      .then((next) => receive.current(next))
                      .catch((error: unknown): void => {
                        reportClientAppError(error);
                      }),
                  cancel,
                }
              : {
                  kind: 'connecting',
                  status:
                    login?.phase === 'verifying'
                      ? 'Checking the login…'
                      : 'Preparing login…',
                  asks: false,
                  cancel,
                }
      : failure !== null
        ? {
            kind: 'failed',
            message: failure,
            retry: start,
            cancel: (): void => setFailure(null),
          }
        : status === null
          ? { kind: 'checking' }
          : status.authenticated
            ? {
                kind: 'connected',
                line: status.accountEmail ?? status.accountLabel,
                menu: [
                  {
                    id: 'change',
                    label: 'Change account',
                    icon: <RefreshIcon size="md" />,
                    testId: 'onboarding-codex-change',
                    onSelect: start,
                  },
                ],
              }
            : { kind: 'idle', onConnect: start };
  return (
    <OnboardingAgentRow
      name="Codex"
      mark={<AgentMark id="codex" />}
      state={state}
      data-testid="onboarding-agent-codex"
    />
  );
}

function CopilotAgentRow(): JSX.Element | null {
  const { status, busy, error, setError, act, cancel, recheck } =
    useCopilotConnection();
  // The last action, so a failed one (a disconnect that left Copilot
  // connected, too) offers Try again for itself.
  const [lastAction, setLastAction] = useState<
    'connect' | 'disconnect' | 'changeAccount'
  >('connect');
  if (status && !status.supported) return null;
  const connected = status?.enabled === true && status.installed;
  const run = (kind: 'connect' | 'disconnect' | 'changeAccount'): void => {
    setLastAction(kind);
    void act(kind);
  };
  const state: OnboardingAgentRowState = !status
    ? // A first read that failed says so, with Try again, not Checking.
      error !== null
      ? { kind: 'failed', message: failureLine(error), retry: recheck }
      : { kind: 'checking' }
    : busy
      ? status.phase === 'authorizing' && status.userCode
        ? {
            kind: 'connecting',
            status: 'Enter this code on GitHub',
            asks: true,
            code: { value: status.userCode },
            // Through the sign-in link handler, as the Codex and Cursor rows:
            // in a window that shows another computer, only GitHub's own
            // sign-in page opens, in this computer's browser.
            action:
              status.verificationUri !== undefined &&
              (!isRemoteSignIn() || isRemoteSignInLink(status.verificationUri))
                ? {
                    label: 'Open',
                    run: (): void => {
                      if (status.verificationUri !== undefined)
                        openSignInLink(status.verificationUri);
                    },
                  }
                : undefined,
            cancel,
          }
        : {
            kind: 'connecting',
            status:
              status.phase === 'downloading'
                ? 'Adding Copilot support…'
                : status.phase === 'checking'
                  ? 'Checking Copilot access…'
                  : status.phase === 'verifying'
                    ? 'Verifying Copilot support…'
                    : 'Preparing Copilot…',
            asks: false,
            progress:
              status.phase === 'downloading'
                ? downloadProgress(status.percent)
                : undefined,
            cancel,
          }
      : error !== null
        ? {
            kind: 'failed',
            message: failureLine(error),
            retry: (): void => run(connected ? lastAction : 'connect'),
            cancel: (): void => setError(null),
          }
        : connected
          ? {
              kind: 'connected',
              line: status.account?.login,
              menu: [
                {
                  id: 'change',
                  label: 'Change account',
                  icon: <RefreshIcon size="md" />,
                  testId: 'onboarding-copilot-change',
                  onSelect: (): void => run('changeAccount'),
                },
                {
                  id: 'disconnect',
                  label: 'Disconnect',
                  icon: <LogoutIcon size="md" />,
                  testId: 'onboarding-copilot-disconnect',
                  onSelect: (): void => run('disconnect'),
                  destructive: true,
                },
              ],
            }
          : {
              kind: 'idle',
              onConnect: (): void => run('connect'),
              line: supportLine(
                'Copilot',
                status.installed,
                status.archiveBytes,
              ),
            };
  return (
    <OnboardingAgentRow
      name="GitHub Copilot"
      mark={<AgentMark id="copilot" />}
      state={state}
      data-testid="onboarding-agent-copilot"
    />
  );
}

/**
 * Cursor's row runs on the shared connection (`@canopy/ui-app/harness-setup`)
 * that Settings › Providers draws, through the desktop's ports for it.
 */
function CursorAgentRow(): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.cursor;
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <CursorConnectionAgentRow client={client} />
    </DesktopHarnessSetupHost>
  );
}

function CursorConnectionAgentRow({
  client,
}: {
  readonly client: HarnessSetupClient['cursor'];
}): JSX.Element | null {
  const refreshUsage = useObservabilityStore(
    (store) => store.refreshProviderUsageDetails,
  );
  // A new sign-in changes the account and its plan, which only the usage
  // read knows, as in Settings.
  const cursor = useCursorConnection(client, {
    onAccountChanged: (): void => {
      void refreshUsage('cursor').catch((cause: unknown) => {
        reportClientAppError(cause);
      });
    },
  });
  const { status, account } = cursor;
  // The last account action, so a failed one (also with Cursor still
  // connected, as after a failed sign-out) offers Try again for itself.
  const last = useRef<() => Promise<void>>(cursor.connect);
  if (status && !status.supported) return null;
  const run = (action: () => Promise<void>): void => {
    last.current = action;
    void action();
  };
  const state: OnboardingAgentRowState = !status
    ? cursor.statusFailed
      ? {
          kind: 'failed',
          message: 'Couldn’t check Cursor',
          retry: cursor.recheckStatus,
        }
      : { kind: 'checking' }
    : cursor.inProgress
      ? status.phase === 'signing-in'
        ? {
            kind: 'connecting',
            status: IN_BROWSER,
            asks: true,
            // In a window that shows another computer, its browser can't be
            // used: the sign-in page it sends opens here, as in Settings.
            action:
              isRemoteSignIn() &&
              status.signInUrl !== undefined &&
              isProviderSignInLink('cursor', status.signInUrl)
                ? {
                    label: 'Open',
                    run: (): void => {
                      if (status.signInUrl !== undefined)
                        openSignInLink(status.signInUrl);
                    },
                  }
                : undefined,
            cancel: cursor.cancel,
          }
        : {
            kind: 'connecting',
            status:
              status.phase === 'downloading'
                ? 'Adding Cursor support…'
                : status.phase === 'verifying'
                  ? 'Verifying Cursor support…'
                  : status.phase === 'installing'
                    ? 'Setting up Cursor support…'
                    : status.phase === 'signing-out'
                      ? 'Signing out of Cursor…'
                      : 'Preparing Cursor…',
            asks: false,
            progress:
              status.phase === 'downloading'
                ? downloadProgress(status.percent)
                : undefined,
            cancel: cursor.cancel,
          }
      : cursor.failure !== null
        ? {
            kind: 'failed',
            message: failureLine(cursor.failure),
            retry: (): void =>
              run(cursor.connected ? last.current : cursor.connect),
            cancel: cursor.dismissFailure,
          }
        : !cursor.connected
          ? {
              kind: 'idle',
              onConnect: (): void => run(cursor.connect),
              line: supportLine(
                'Cursor',
                status.installed,
                status.archiveBytes,
              ),
            }
          : cursor.accountUnavailable
            ? {
                kind: 'failed',
                message: 'Couldn’t read the Cursor login',
                retry: cursor.retryAccount,
              }
            : account === undefined
              ? { kind: 'checking' }
              : account === null
                ? {
                    kind: 'connecting',
                    status: 'Log in to use Cursor',
                    asks: true,
                    action: {
                      label: 'Log in',
                      run: (): void =>
                        run(() => cursor.changeAccount('sign-in')),
                    },
                  }
                : {
                    kind: 'connected',
                    line: account.email,
                    menu: [
                      {
                        id: 'change',
                        label: 'Change account',
                        icon: <RefreshIcon size="md" />,
                        testId: 'onboarding-cursor-change',
                        onSelect: (): void =>
                          run(() => cursor.changeAccount('change')),
                      },
                      {
                        id: 'disconnect',
                        label: 'Disconnect',
                        icon: <LogoutIcon size="md" />,
                        testId: 'onboarding-cursor-disconnect',
                        onSelect: (): void => run(cursor.disconnect),
                        destructive: true,
                      },
                    ],
                  };
  return (
    <OnboardingAgentRow
      name="Cursor"
      mark={<AgentMark id="cursor" />}
      state={state}
      data-testid="onboarding-agent-cursor"
    />
  );
}

function OpenCodeAgentRow(): JSX.Element | null {
  const { status, busy, error, setError, act, cancel, recheck } =
    useOpenCodeConnection();
  const models = useModelCatalogStore(
    (store) => store.snapshot?.opencode?.length ?? 0,
  );
  const [signIn, setSignIn] = useState(false);
  const terminalLive = useAuthTerminalLive('opencode');
  const waiting = useTerminalSlot('opencode', signIn || terminalLive);
  // The last action, so a failed disconnect (OpenCode still connected)
  // offers Try again for itself.
  const [lastAction, setLastAction] = useState<'connect' | 'disconnect'>(
    'connect',
  );
  // A sign-in in the terminal that ended badly says so, as Claude's does.
  const [signInFailure, setSignInFailure] = useState<string | null>(null);
  if (status && !status.supported) return null;
  const run = (kind: 'connect' | 'disconnect'): void => {
    setLastAction(kind);
    void act(kind);
  };
  const connected = status?.enabled === true && status.installed;
  const providers = (): void => {
    setSignInFailure(null);
    setSignIn(true);
  };
  const own: OnboardingAgentRowState = signIn
    ? {
        kind: 'connecting',
        status: 'Choose a provider and log in below',
        asks: true,
        cancel: (): void => setSignIn(false),
        expanded: (
          <div className="pb-4">
            <InlineAuthTerminal
              provider="opencode"
              onExit={(exitCode): void => {
                setSignIn(false);
                if (exitCode !== 0) setSignInFailure('Login didn’t finish');
                void window.api.opencodeConnection
                  ?.listModels()
                  .catch((reason: unknown): void => {
                    reportClientAppError(reason);
                  });
              }}
              onStartFailed={(reason): void => {
                reportClientAppError(reason);
                setSignIn(false);
                setSignInFailure('Couldn’t start login');
              }}
            />
          </div>
        ),
      }
    : signInFailure !== null
      ? {
          kind: 'failed',
          message: signInFailure,
          retry: providers,
          cancel: (): void => setSignInFailure(null),
        }
      : !status
        ? error !== null
          ? { kind: 'failed', message: failureLine(error), retry: recheck }
          : { kind: 'checking' }
        : busy
          ? {
              kind: 'connecting',
              status:
                status.phase === 'downloading'
                  ? 'Adding OpenCode support…'
                  : status.phase === 'discovering'
                    ? 'Loading your OpenCode models…'
                    : status.phase === 'verifying'
                      ? 'Verifying OpenCode support…'
                      : 'Preparing OpenCode…',
              asks: false,
              progress:
                status.phase === 'downloading'
                  ? downloadProgress(status.percent)
                  : undefined,
              cancel,
            }
          : error !== null
            ? {
                kind: 'failed',
                message: failureLine(error),
                retry: (): void => run(connected ? lastAction : 'connect'),
                cancel: (): void => setError(null),
              }
            : !connected
              ? {
                  kind: 'idle',
                  onConnect: (): void => run('connect'),
                  line: supportLine(
                    'OpenCode',
                    status.installed,
                    status.archiveBytes,
                  ),
                }
              : models === 0
                ? {
                    kind: 'connecting',
                    status: 'Log in to a provider to use OpenCode',
                    asks: true,
                    action: { label: 'Log in', run: providers },
                  }
                : {
                    kind: 'connected',
                    line: modelCount(models),
                    menu: [
                      {
                        id: 'providers',
                        label: 'Manage providers',
                        icon: <SettingsIcon size="md" />,
                        testId: 'onboarding-opencode-providers',
                        onSelect: providers,
                      },
                      {
                        id: 'disconnect',
                        label: 'Disconnect',
                        icon: <LogoutIcon size="md" />,
                        testId: 'onboarding-opencode-disconnect',
                        onSelect: (): void => run('disconnect'),
                        destructive: true,
                      },
                    ],
                  };
  const state = waiting ? waitForTerminal(own) : own;
  return (
    <>
      <OnboardingAgentRow
        name="OpenCode"
        mark={<AgentMark id="opencode" />}
        state={state}
        data-testid="onboarding-agent-opencode"
      />
    </>
  );
}

/** How often an Antigravity CLI install started elsewhere is read again. */
const OBSERVE_INSTALL_MS = 2_000;

/**
 * Antigravity's row. The managed CLI's install runs on the shared runtime
 * hook (`@canopy/ui-app/harness-setup`) that Settings draws, through the
 * desktop's ports for it.
 */
function AntigravityAgentRow(): JSX.Element | null {
  const client = useOptionalCanopyClient()?.harnessSetup?.antigravity;
  if (!client) return null;
  return (
    <DesktopHarnessSetupHost>
      <AntigravityConnectionAgentRow client={client} />
    </DesktopHarnessSetupHost>
  );
}

function AntigravityConnectionAgentRow({
  client,
}: {
  readonly client: HarnessSetupClient['antigravity'];
}): JSX.Element {
  const antigravity = useAntigravityConnection();
  const models = useModelCatalogStore(
    (store) => store.snapshot?.antigravity?.length ?? 0,
  );
  // What an install started by Connect or a reconnect goes on to once the
  // CLI is in. Nothing else continues: a status read that finds the CLI
  // installed (Try again on a failed check) only shows it.
  const afterInstall = useRef<'sign-in' | 'reconnect' | null>(null);
  const last = useRef<() => void>(antigravity.recheck);
  const cli = useAntigravityRuntime(client, {
    onInstalled: (): void => {
      const next = afterInstall.current;
      afterInstall.current = null;
      if (next === null) return;
      last.current =
        next === 'reconnect'
          ? (): void => void antigravity.changeConnection(false)
          : (): void => void antigravity.refresh(true);
      last.current();
    },
    observeElsewhereMs: OBSERVE_INSTALL_MS,
  });
  const installThen = (next: 'sign-in' | 'reconnect'): void => {
    afterInstall.current = next;
    void cli.install().finally((): void => {
      afterInstall.current = null;
    });
  };
  const cliInProgress =
    cli.installing ||
    cli.runtime?.phase === 'downloading' ||
    cli.runtime?.phase === 'verifying';
  // On a Mac without the Antigravity CLI its sign-in can't start: Connect
  // installs the managed copy first, as Settings offers, then signs in.
  const needsCli = cli.runtime?.supported === true && !cli.runtime.installed;
  // Whether an install this row ran has started, so a failed one's Try
  // again repeats the action that started it.
  const installStarted = useRef(false);
  // A sign-in whose terminal couldn't start says so, with Try again, as the
  // other agents' rows do; any new action clears it.
  const [signInFailure, setSignInFailure] = useState<string | null>(null);
  const signIn = (): void => {
    last.current = signIn;
    setSignInFailure(null);
    if (!needsCli) {
      void antigravity.refresh(true);
      return;
    }
    installStarted.current = true;
    installThen('sign-in');
  };
  const refresh = (): void => {
    last.current = refresh;
    setSignInFailure(null);
    void antigravity.refresh();
  };
  const changeConnection = (disconnect: boolean): void => {
    last.current = (): void => changeConnection(disconnect);
    setSignInFailure(null);
    // A reconnect can open the sign-in, which needs the CLI: one that is
    // missing is installed first, as Connect does.
    if (!disconnect && needsCli) {
      installStarted.current = true;
      installThen('reconnect');
      return;
    }
    void antigravity.changeConnection(disconnect);
  };
  // The slot is held from an install this row started through the sign-in
  // and until its terminal is gone, and while a reconnect is under way, so
  // no other row's sign-in starts in between.
  const terminalLive = useAuthTerminalLive('antigravity');
  const waiting = useTerminalSlot(
    'antigravity',
    antigravity.signIn || cli.installing || antigravity.busy || terminalLive,
  );
  // Connect waits for the CLI's status, so a missing CLI is always
  // installed first; a status that couldn't be read offers Try again.
  const cliStatusPending =
    cli.runtime === undefined && cli.runtimeError === undefined;
  const cliStatusFailed =
    cli.runtime === undefined && cli.runtimeError !== undefined;
  const own: OnboardingAgentRowState = cliStatusPending
    ? { kind: 'checking' }
    : cliStatusFailed
      ? {
          kind: 'failed',
          message: 'Couldn’t check Antigravity support',
          retry: (): void => void cli.checkInstall(),
        }
      : cliInProgress
        ? {
            kind: 'connecting',
            status:
              cli.runtime?.phase === 'verifying'
                ? 'Verifying Antigravity support…'
                : 'Adding Antigravity support…',
            asks: false,
            cancel: cli.installing ? cli.cancelInstall : undefined,
          }
        : needsCli &&
            (cli.runtimeError !== undefined ||
              cli.runtime?.phase === 'failed') &&
            !antigravity.signIn
          ? {
              kind: 'failed',
              message: 'Couldn’t add Antigravity support',
              // The action that started the install (Connect or a
              // reconnect), so a reconnect stays a reconnect. An install
              // that failed before this row ran anything (elsewhere, or
              // before the step was shown again) is retried as the row's
              // own Connect would start it.
              retry: (): void => {
                if (installStarted.current) {
                  last.current();
                  return;
                }
                if (antigravity.disconnected) changeConnection(false);
                else signIn();
              },
            }
          : antigravity.signIn
            ? {
                kind: 'connecting',
                status: 'Sign in with Google below',
                asks: true,
                cancel: (): void => antigravity.setSignIn(false),
                expanded: (
                  <div className="pb-4">
                    <InlineAuthTerminal
                      provider="antigravity"
                      onExit={(): void => {
                        antigravity.setSignIn(false);
                        void antigravity.refresh();
                      }}
                      onStartFailed={(reason): void => {
                        reportClientAppError(reason);
                        antigravity.setSignIn(false);
                        setSignInFailure('Couldn’t start login');
                      }}
                    />
                  </div>
                ),
              }
            : signInFailure !== null
              ? {
                  kind: 'failed',
                  message: signInFailure,
                  // The action that opened the sign-in: Connect, or a
                  // reconnect.
                  retry: (): void => {
                    setSignInFailure(null);
                    last.current();
                  },
                  cancel: (): void => setSignInFailure(null),
                }
              : antigravity.loading
                ? { kind: 'checking' }
                : antigravity.busy
                  ? {
                      kind: 'connecting',
                      status: 'Checking Antigravity…',
                      asks: false,
                    }
                  : antigravity.error !== null
                    ? {
                        kind: 'failed',
                        message: failureLine(antigravity.error),
                        retry: (): void => last.current(),
                      }
                    : antigravity.connected && !antigravity.disconnected
                      ? {
                          kind: 'connected',
                          line: modelCount(models),
                          menu: [
                            {
                              id: 'refresh',
                              label: 'Refresh models',
                              icon: <RefreshIcon size="md" />,
                              testId: 'onboarding-antigravity-refresh',
                              onSelect: refresh,
                            },
                            {
                              id: 'disconnect',
                              label: 'Disconnect',
                              icon: <LogoutIcon size="md" />,
                              testId: 'onboarding-antigravity-disconnect',
                              onSelect: (): void => changeConnection(true),
                              destructive: true,
                            },
                          ],
                        }
                      : {
                          kind: 'idle',
                          onConnect: antigravity.disconnected
                            ? (): void => changeConnection(false)
                            : signIn,
                          line: needsCli
                            ? 'Add Antigravity support'
                            : undefined,
                        };
  const state = waiting ? waitForTerminal(own) : own;
  return (
    <>
      <OnboardingAgentRow
        name="Antigravity"
        mark={<AgentMark id="antigravity" />}
        state={state}
        data-testid="onboarding-agent-antigravity"
      />
      {state.kind === 'connected' && antigravity.refreshWarning && (
        <DesktopErrorBanner
          errorSource="onboarding-antigravity-refresh"
          error={antigravity.refreshWarning.error}
        />
      )}
    </>
  );
}

function handleConnectSuccess(result: CanopyCloudConnectSuccess): void {
  if (didGuestMergeFail(result)) showGuestMergeFailureToast();
}

/**
 * The product's own account: signed in from the row through the browser,
 * then AI Credits, bought in the browser, as the first-run account row does
 * (`FirstRunAccountRowHost`).
 */
function AccountAgentRow(): JSX.Element {
  const auth = useCanopyCloudAuth({
    autoSaveApiKey: false,
    onConnectSuccess: handleConnectSuccess,
  });
  const credits = useAiCreditsAvailability();
  const accountId = auth.accountInfo?.id ?? null;
  // As on the first-run page (`FirstRunAccountRowHost`): the credits hook
  // marks its last answer stale on a refresh and after an account change, and
  // only the second can belong to another account, so a stale answer counts
  // only for the account it settled under.
  const [creditsAccountId, setCreditsAccountId] = useState<
    string | null | undefined
  >(undefined);
  if (
    !credits.loading &&
    credits.stale !== true &&
    creditsAccountId !== accountId
  )
    setCreditsAccountId(accountId);
  const creditsSettling =
    credits.loading ||
    (credits.stale === true && creditsAccountId !== accountId);
  const [handoff, setHandoff] = useState<GetAiCreditsHandoffState | null>(null);
  const signedIn: boolean | null = auth.loading
    ? null
    : auth.connected ||
      (auth.errorMessage !== null &&
        auth.accountInfo !== undefined &&
        auth.account !== null &&
        !isGuestAccount(auth.account));
  const email = auth.accountInfo?.email;
  const guest = auth.account !== null && isGuestAccount(auth.account);
  // An account change that failed leaves the old account signed in: its error
  // shows on the row until dismissed, so the change isn't taken as done.
  const [dismissedError, setDismissedError] = useState<string | null>(null);
  const changeFailed =
    signedIn === true &&
    auth.errorMessage !== null &&
    auth.errorMessage !== dismissedError;
  // Sign in right here: the browser opens and the row waits for it. Without
  // secure storage the shared sign-in panel opens under the row instead, to
  // explain why and take an API key.
  const [panel, setPanel] = useState(false);
  // While a sign-in started in the panel runs, the panel stays: its own
  // Cancel stops that sign-in, as in the sign-in dialog (`CloudSyncModal`).
  const [panelPending, setPanelPending] = useState(false);
  const connect = (): void => {
    if (auth.storageAvailable) {
      openAccountScreen();
      return;
    }
    setPanel(true);
  };
  const changeAccount = {
    id: 'change',
    label: 'Change account',
    icon: <RefreshIcon size="md" />,
    testId: 'onboarding-account-change',
    onSelect: (): void => openAccountScreen({ title: 'Change account' }),
  };
  const state: OnboardingAgentRowState =
    panel && signedIn !== true
      ? {
          kind: 'connecting',
          status: 'Log in to use your account',
          asks: true,
          collapsible: true,
          cancel: panelPending ? undefined : (): void => setPanel(false),
          expanded: (
            <div className="pb-4">
              <CloudAuthPanel
                layout="modal"
                lead={null}
                onAuthPendingChange={setPanelPending}
                onConnectSuccess={(result): void => {
                  handleConnectSuccess(result);
                  setPanel(false);
                }}
                onReadyToContinue={(): void => setPanel(false)}
              />
            </div>
          ),
        }
      : signedIn === null
        ? { kind: 'checking' }
        : auth.oauthPending
          ? {
              kind: 'connecting',
              status: IN_BROWSER,
              asks: true,
              // When the browser can't finish, the sign-in panel takes an
              // API key instead; a guest's panel has no key step, so a guest
              // keeps the browser upgrade. Not while changing a connected
              // account: the panel shows only while signed out.
              more:
                guest || signedIn === true
                  ? undefined
                  : [
                      {
                        id: 'api-key',
                        label: 'Use an API key',
                        icon: <KeyIcon size="md" />,
                        run: (): void => {
                          void auth.handleCancelOAuthLogin();
                          setPanel(true);
                        },
                      },
                    ],
              cancel: (): void => void auth.handleCancelOAuthLogin(),
            }
          : changeFailed && auth.errorMessage !== null
            ? {
                kind: 'failed',
                message: auth.errorMessage,
                retry: (): void =>
                  openAccountScreen({ title: 'Change account' }),
                cancel: (): void => setDismissedError(auth.errorMessage),
              }
            : !signedIn
              ? auth.errorMessage !== null
                ? { kind: 'failed', message: auth.errorMessage, retry: connect }
                : {
                    kind: 'idle',
                    onConnect: connect,
                    line: 'Pay as you go with AI Credits',
                  }
              : creditsSettling
                ? {
                    kind: 'connecting',
                    status: 'Checking AI Credits…',
                    asks: false,
                  }
                : credits.eligible
                  ? { kind: 'connected', line: email, menu: [changeAccount] }
                  : {
                      kind: 'connecting',
                      status:
                        handoff === null
                          ? 'Buy credits to use it'
                          : aiCreditsHandoffSentence(
                              aiCreditsHandoffCopy(handoff.feedback),
                            ),
                      asks: true,
                      control: (
                        <span className="flex items-center gap-1">
                          {/* As on the first-run page: billing closed without
                            a purchase can be opened again. */}
                          {handoff !== null &&
                            handoff.feedback !== 'check-failed' && (
                              <Button
                                size="compact"
                                onClick={(): void =>
                                  handoff.onReopenBilling?.()
                                }
                                disabled={
                                  handoff.onReopenBilling === undefined ||
                                  handoff.reopenPending ||
                                  handoff.reopenDisabled
                                }
                                data-testid="onboarding-account-reopen-billing"
                              >
                                {AI_CREDITS_REOPEN_BILLING_LABEL}
                              </Button>
                            )}
                          <GetAiCreditsCta
                            label={AI_CREDITS_PURCHASE_LABEL}
                            onCovered={(): void =>
                              invalidateAiCreditsAvailabilityCache()
                            }
                            handoffLayout="compact"
                            billingDestination="browser"
                            onHandoffChange={setHandoff}
                            dataTestId="onboarding-account-credits"
                          />
                        </span>
                      ),
                      more: [
                        {
                          id: 'change',
                          label: changeAccount.label,
                          icon: changeAccount.icon,
                          run: changeAccount.onSelect,
                        },
                      ],
                    };
  return (
    <OnboardingAgentRow
      name={brand.displayName}
      mark={<BrandLogo size={22} aria-hidden />}
      state={state}
      data-testid="onboarding-agent-account"
    />
  );
}

/** An AI gateway: its setup opens under the row. */
function GatewayAgentRow(): JSX.Element | null {
  const entry = useDesktopAiGatewayEntry();
  // A gateway synced from the account is usable here only with its key saved
  // on this computer: without one the row offers setup instead.
  const keyReady = useGatewayKeyReady(entry?.summary ?? null);
  const [setup, setSetup] = useState(false);
  // Told to the account step's Next, which waits for the model catalog to
  // list a gateway set up here (`onboardingGatewayDraft`).
  // Only one with models: a gateway with none never lists any.
  const configured =
    entry !== null &&
    entry.summary !== null &&
    entry.summary.modelCount > 0 &&
    keyReady !== false;
  useEffect(() => {
    setOnboardingGatewayConfigured(configured);
  }, [configured]);
  useEffect(() => (): void => setOnboardingGatewayConfigured(false), []);
  if (entry === null) return null;
  const close = (): void => setSetup(false);
  const state: OnboardingAgentRowState = setup
    ? {
        kind: 'connecting',
        status: 'Choose a gateway and add your key',
        asks: true,
        collapsible: true,
        cancel: close,
        expanded: (
          <div className="pb-4">
            <DesktopAiGatewaySetupPanel
              key={entry.dialogKey}
              client={entry.client}
              organizationId={entry.organizationId}
              onSaved={(config): void => {
                entry.onSaved(config);
                close();
              }}
              onPendingSaveChange={setOnboardingGatewayDraft}
              testIdPrefix="onboarding-ai-gateway"
            />
          </div>
        ),
      }
    : entry.summary === null || keyReady === false
      ? { kind: 'idle', onConnect: (): void => setSetup(true) }
      : keyReady === null
        ? { kind: 'checking' }
        : {
            kind: 'connected',
            line: modelCount(entry.summary.modelCount),
            menu: [
              {
                id: 'edit',
                label: 'Edit',
                icon: <PencilIcon size="md" />,
                testId: 'onboarding-gateway-edit',
                onSelect: (): void => setSetup(true),
              },
            ],
          };
  return (
    <>
      <OnboardingAgentRow
        name={entry.summary?.name ?? 'AI gateway'}
        // A gateway's name is the organization's own: masked in replay.
        privateName
        labelName="AI gateway"
        mark={<ForkSplitIcon size="lg" aria-hidden />}
        state={state}
        data-testid="onboarding-agent-gateway"
      />
    </>
  );
}

/**
 * The agents step's lists: first how the tokens are paid for (the product's
 * own account, then an AI gateway, which feeds models to the agents rather
 * than being one), then every agent this computer can run. Each connects in
 * its own row.
 */
export function OnboardingAgents(): JSX.Element {
  const antigravity = useFeatureFlagsStore(isAntigravityHarnessReleased);
  const antigravityHost = useAntigravityHostSupported(antigravity);
  const rows: ReactNode[] = [
    <ClaudeAgentRow key="claude" />,
    <CodexAgentRow key="codex" />,
    <CursorAgentRow key="cursor" />,
    <CopilotAgentRow key="copilot" />,
    <OpenCodeAgentRow key="opencode" />,
    // Where Settings offers it: macOS, and supported Linux hosts.
    antigravityHost && <AntigravityAgentRow key="antigravity" />,
  ];
  const [owner, setOwner] = useState<string | null>(null);
  const slot = useMemo(() => ({ owner, setOwner }), [owner]);
  return (
    <TerminalSlotContext.Provider value={slot}>
      <div className="flex flex-col gap-6">
        <OnboardingAgentList aria-label="API billing" title="API billing">
          <AccountAgentRow />
          <GatewayAgentRow />
        </OnboardingAgentList>
        <OnboardingAgentList
          aria-label="Bring your own subscription"
          title="Bring your own subscription"
        >
          {rows}
        </OnboardingAgentList>
      </div>
    </TerminalSlotContext.Provider>
  );
}
