'use client';
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import {
  endedByAppShutdown,
  getTerminalReadOnlyMessage,
  isTerminalRestartableSession,
  normalizeTerminalExitSignal,
  requireTerminalClientLifetime,
  type KnownTerminalSession,
  type TerminalClientLifetime,
} from '@canopy/app-state/terminal';
import {
  TERMINAL_CONNECTION_LOST_SIGNAL,
  TERMINAL_SANDBOX_ASLEEP_SIGNAL,
} from '@canopy/protocol/terminal';
import type { TerminalPanelHost } from '@canopy/ui-app/terminal-core';
import {
  CloudTerminalUnavailableError,
  type CloudTerminalControl,
  type CloudTerminalSandboxState,
} from '@/lib/cloud-client/terminal/cloud-terminal-runtime';
import { cloudSandboxStatusCopy } from '@canopy/ui-app/cloud-sandbox-status';

/*
 * The web terminal panel's recovery state: the one notice above the terminal
 * output and its one primary action. The shared surface renders output only
 * (`ownsRecoveryUi`) and hands this hook its start and restart actions.
 *
 * Only an explicit action here starts, restarts or wakes: mounting, selecting
 * and reloading never do. A restart or start that finds the project asleep
 * wakes it once and retries once, within the same action.
 */

export type TerminalRecoveryActionKind = 'start' | 'restart' | 'wake' | 'retry';
export type TerminalRecoveryViewKind =
  | 'starting'
  | 'restarting'
  | 'waking'
  | 'sleeping'
  | 'failed'
  | 'unreachable'
  | 'rate-limited'
  | 'insufficient-balance'
  | 'no-sandbox'
  | 'no-chat'
  | 'expired'
  | 'start-failed'
  | 'restart-failed'
  | 'connection-lost'
  | 'asleep'
  | 'exited'
  | 'restored'
  | 'read-only'
  | 'empty';
export interface TerminalRecoveryButton {
  readonly kind: TerminalRecoveryActionKind;
  readonly label: string;
  readonly disabled: boolean;
  readonly onSelect: () => void;
}
export interface TerminalRecoveryView {
  /** Test id suffix: `remote-control-terminal-<kind>`. */
  readonly kind: TerminalRecoveryViewKind;
  readonly intent: 'neutral' | 'attention' | 'destructive';
  readonly copy: string;
  /** An operation or a project wake is in progress: show a spinner. */
  readonly busy: boolean;
  /**
   * The notice's one primary action. With `buyCredits` it is the secondary
   * retry, and opening billing is the primary action. `buyCredits` is set
   * only for a user who may buy credits.
   */
  readonly action: TerminalRecoveryButton | null;
  readonly buyCredits: boolean;
}
export type TerminalRecoveryHostOptions = Required<
  Pick<
    TerminalPanelHost,
    'registerStart' | 'registerRestart' | 'onRecoveryError' | 'onStartingChange'
  >
>;
export interface TerminalRecoveryInput {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly panelId: string;
  readonly terminalId: string | undefined;
  readonly session: KnownTerminalSession | undefined;
  readonly sandbox: CloudTerminalSandboxState;
  readonly control: CloudTerminalControl | undefined;
  readonly appName: string;
  /**
   * The user's billing flag. Out of credits offers `Buy credits` only when
   * true; otherwise `Wake` is the one action, retrying once credits arrive.
   */
  readonly canPurchase: boolean;
}
export interface TerminalRecovery {
  readonly view: TerminalRecoveryView | null;
  /** Stable options the panel passes to the shared surface's host. */
  readonly hostOptions: TerminalRecoveryHostOptions;
}

const COPY = {
  sleeping: 'Project is sleeping. Wake it to start a new shell.',
  sleepingNoWake: "Project is sleeping and can't be woken from here.",
  waking: cloudSandboxStatusCopy('waking').copy,
  failed: cloudSandboxStatusCopy('failed').copy,
  starting: 'Starting terminal…',
  restarting: 'Restarting terminal…',
  unreachable: "Couldn't reach the project. Try again.",
  rateLimited: "Couldn't open the terminal. Try again in a minute.",
  rateLimitedElapsed: "Couldn't open the terminal. Try again.",
  noSandbox: 'Terminal is unavailable.',
  noChat: 'Start a chat in this worktree first.',
  expired: 'This project has expired, so the terminal is no longer available.',
  startFailed: "Couldn't start the terminal. Try again.",
  restartFailed: "Couldn't restart the terminal. Try again.",
  connectionLost:
    'Terminal connection was lost. Restart to start a new shell; history stays.',
  asleep:
    'Project was sleeping, so this shell stopped. Restart to start a new shell.',
  exitedUnknown: 'Shell exited. Restart to start a new shell.',
  restored: 'Restored from a previous session. Restart to start a new shell.',
  empty: 'Start a terminal to run commands in this project.',
} as const;
const LABEL: Record<TerminalRecoveryActionKind, string> = {
  start: 'Start terminal',
  restart: 'Restart terminal',
  wake: 'Wake',
  retry: 'Try again',
};

function exitedCopy(exitCode: number | null): string {
  return exitCode === null
    ? COPY.exitedUnknown
    : `Shell exited with code ${String(exitCode)}. Restart to start a new shell.`;
}
function rateLimitCopy(retryAfterSeconds: number, elapsed: boolean): string {
  if (elapsed) return COPY.rateLimitedElapsed;
  const seconds = Math.ceil(retryAfterSeconds);
  const minutes = Math.ceil(seconds / 60);
  const delay =
    seconds < 60
      ? `${String(seconds)} ${seconds === 1 ? 'second' : 'seconds'}`
      : `${String(minutes)} ${minutes === 1 ? 'minute' : 'minutes'}`;
  return `Couldn't open the terminal. Try again in ${delay}.`;
}

/** The terminal and client an operation belongs to; replaced when any changes. */
interface RecoveryIdentity {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly panelId: string;
  readonly terminalId: string | undefined;
  readonly control: CloudTerminalControl | undefined;
}
type RecoveryBusy = 'restarting' | 'waking';
/** How an action recovers: straight to start/restart, or wake first. */
type RecoveryPath = 'restart' | 'wake';
interface RecoveryOperation {
  readonly identity: RecoveryIdentity;
  readonly action: TerminalRecoveryActionKind;
  /** The terminal client (and so account) the operation began in. */
  readonly lifetime: TerminalClientLifetime | null;
}
interface RecoveryStatus {
  readonly identity: RecoveryIdentity;
  readonly operation: RecoveryOperation | null;
  readonly busy: RecoveryBusy | null;
  readonly error: string | null;
}
type SetStatus = Dispatch<SetStateAction<RecoveryStatus | null>>;
/** Mutable bookkeeping read by async work, never during render. */
interface RecoveryBook {
  mounted: boolean;
  identity: RecoveryIdentity;
  /** The operation in flight: a second click joins it instead of starting another. */
  operation: RecoveryOperation | null;
  readonly starts: Map<string, () => Promise<void>>;
  readonly restarts: Map<string, () => Promise<void>>;
}

function currentLifetime(): TerminalClientLifetime | null {
  try {
    return requireTerminalClientLifetime();
  } catch {
    return null;
  }
}

/**
 * The operation may still act: its panel is mounted, shows the same terminal
 * through the same control, no newer operation replaced it, and the terminal
 * client (account) has not changed.
 */
function isCurrent(book: RecoveryBook, operation: RecoveryOperation): boolean {
  return (
    book.mounted &&
    book.operation === operation &&
    book.identity === operation.identity &&
    (operation.lifetime?.isCurrent() ?? true)
  );
}

function isWakeableSleep(error: unknown): boolean {
  return (
    error instanceof CloudTerminalUnavailableError &&
    error.kind === 'sleeping' &&
    error.wakeAllowed !== false
  );
}

/**
 * The runtime publishes an actionable state before it rejects, so read it
 * now rather than from the last render. That typed state is the message;
 * anything else is an unknown failure.
 */
function failureCopy(
  identity: RecoveryIdentity,
  error?: unknown,
): string | null {
  const state = identity.control?.sandboxState(
    identity.worktreeId,
    identity.terminalId,
  );
  if (state && state.kind !== 'ready') return null;
  // Another shell opened, so the chat reads ready, but this one was refused
  // for a reason the user can act on (CAN-6924).
  if (error instanceof CloudTerminalUnavailableError) {
    if (error.kind === 'insufficient-balance') return error.message;
    if (error.kind === 'rate-limited') return COPY.rateLimited;
  }
  return identity.terminalId === undefined
    ? COPY.startFailed
    : COPY.restartFailed;
}

async function wakeProject(
  operation: RecoveryOperation,
): Promise<(() => void) | undefined> {
  const { control, worktreeId, terminalId } = operation.identity;
  if (!control) throw new Error('This project cannot be woken here');
  return control.wake(worktreeId, terminalId);
}

/** Looks the surface's action up now: the surface re-registers as it changes. */
async function startOrRestart(
  book: RecoveryBook,
  operation: RecoveryOperation,
): Promise<void> {
  const registry =
    operation.identity.terminalId === undefined ? book.starts : book.restarts;
  const action = registry.get(book.identity.panelId);
  // An unregistered action is not success.
  if (!action) throw new Error('The terminal is not ready to recover');
  await action();
}

async function runOperation(
  book: RecoveryBook,
  operation: RecoveryOperation,
  path: RecoveryPath,
  setStatus: SetStatus,
): Promise<void> {
  const { identity } = operation;
  const showBusy = (busy: RecoveryBusy): void =>
    setStatus({ identity, operation, busy, error: null });
  const known = identity.control?.sandboxState(
    identity.worktreeId,
    identity.terminalId,
  );
  // A known sleep goes straight to the wake.
  const wakeFirst =
    path === 'wake' || (known?.kind === 'sleeping' && known.wakeAllowed);
  showBusy(wakeFirst ? 'waking' : 'restarting');
  // A wake no new shell took is dropped, for the chat it woke (CAN-6924).
  let abandonWake: (() => void) | undefined;
  const wakeThenStart = async (): Promise<void> => {
    abandonWake = await wakeProject(operation);
    if (!isCurrent(book, operation)) return;
    await startOrRestart(book, operation);
  };
  try {
    if (wakeFirst) {
      await wakeThenStart();
      return;
    }
    try {
      await startOrRestart(book, operation);
    } catch (error: unknown) {
      if (!isCurrent(book, operation) || !isWakeableSleep(error)) throw error;
      // Discovered asleep: wake once and retry once. A second sleep, a 402,
      // 429, expiry or denied access ends the operation with its state.
      showBusy('waking');
      await wakeThenStart();
    }
    // Resolving is not recovery: the view shows the notice again unless the
    // panel's bound session is live now.
  } catch (error: unknown) {
    // An obsolete operation (closed or replaced panel, changed terminal or
    // account, or a client change that rejected it) stays silent.
    if (isCurrent(book, operation))
      setStatus({
        identity,
        operation: null,
        busy: null,
        error: failureCopy(identity, error),
      });
  } finally {
    abandonWake?.();
    if (book.operation === operation) book.operation = null;
    if (book.mounted)
      setStatus((previous) =>
        previous?.operation === operation
          ? { ...previous, operation: null, busy: null }
          : previous,
      );
  }
}

interface ViewInputs {
  readonly terminalId: string | undefined;
  readonly session: KnownTerminalSession | undefined;
  readonly sandbox: CloudTerminalSandboxState;
  readonly hasControl: boolean;
  readonly busy: RecoveryBusy | null;
  readonly busyAction: TerminalRecoveryActionKind | null;
  readonly surfaceStarting: boolean;
  readonly error: string | null;
  readonly retryBlocked: boolean;
  readonly actionAvailable: boolean;
  readonly appName: string;
  readonly canPurchase: boolean;
}
/** A notice action before its handler is attached; `path` null is inert. */
interface PlannedAction {
  readonly kind: TerminalRecoveryActionKind;
  readonly label: string;
  readonly disabled: boolean;
  readonly path: RecoveryPath | null;
}
type PlannedView = Omit<TerminalRecoveryView, 'action'> & {
  readonly action: PlannedAction | null;
};

/**
 * Precedence: this panel's operation → a live session (no notice) → the
 * project's actionable state → an unknown failure → the ended session → the
 * empty panel's Start.
 */
function deriveView(inputs: ViewInputs): PlannedView | null {
  const { terminalId, session, sandbox } = inputs;
  const hadTerminal = terminalId !== undefined;
  const button = (
    kind: TerminalRecoveryActionKind,
    path: RecoveryPath,
    unavailable = false,
  ): PlannedAction => ({
    kind,
    label: LABEL[kind],
    // An absent control or surface action is not success: wait for it.
    disabled:
      unavailable ||
      !inputs.actionAvailable ||
      (path === 'wake' && !inputs.hasControl),
    path,
  });
  const view = (
    kind: TerminalRecoveryViewKind,
    intent: TerminalRecoveryView['intent'],
    copy: string,
    action: PlannedAction | null,
    extra: Partial<Pick<TerminalRecoveryView, 'busy' | 'buyCredits'>> = {},
  ): PlannedView => ({
    kind,
    intent,
    copy,
    action,
    busy: extra.busy ?? false,
    buyCredits: extra.buyCredits ?? false,
  });
  const pending = (kind: TerminalRecoveryActionKind): PlannedAction => ({
    kind,
    label: LABEL[kind],
    disabled: true,
    path: null,
  });

  if (inputs.busy) {
    const action = inputs.busyAction ? pending(inputs.busyAction) : null;
    if (inputs.busy === 'waking')
      return view('waking', 'neutral', COPY.waking, action, { busy: true });
    return hadTerminal
      ? view('restarting', 'neutral', COPY.restarting, action, { busy: true })
      : view('starting', 'neutral', COPY.starting, action, { busy: true });
  }
  if (!hadTerminal && inputs.surfaceStarting)
    return view('starting', 'neutral', COPY.starting, pending('start'), {
      busy: true,
    });
  if (session?.live) return null;
  // A bound terminal still hydrating shows the surface's loading state.
  if (hadTerminal && !session) return null;

  switch (sandbox.kind) {
    case 'ready':
      break;
    case 'waking':
      return view('waking', 'neutral', COPY.waking, null, { busy: true });
    case 'sleeping':
      return sandbox.wakeAllowed
        ? view('sleeping', 'attention', COPY.sleeping, button('wake', 'wake'))
        : view('sleeping', 'attention', COPY.sleepingNoWake, null);
    case 'failed':
      return view(
        'failed',
        'destructive',
        COPY.failed,
        button('retry', 'wake'),
      );
    case 'unreachable':
      return view(
        'unreachable',
        'destructive',
        COPY.unreachable,
        button('retry', 'restart'),
      );
    case 'rate-limited': {
      const delay = sandbox.retryAfterSeconds;
      return view(
        'rate-limited',
        'attention',
        delay !== undefined && delay > 0
          ? rateLimitCopy(delay, !inputs.retryBlocked)
          : COPY.rateLimited,
        button('retry', 'restart', inputs.retryBlocked),
      );
    }
    case 'insufficient-balance':
      // Billing redirects a user without it away, so Wake stays the one action.
      return view(
        'insufficient-balance',
        'attention',
        sandbox.message,
        button('wake', 'wake'),
        { buyCredits: inputs.canPurchase },
      );
    case 'no-sandbox':
      return view('no-sandbox', 'neutral', COPY.noSandbox, null);
    // A repository worktree with every chat closed: no action can reach a
    // terminal until a chat exists, so there is nothing to retry.
    case 'unavailable':
      return view('no-chat', 'neutral', COPY.noChat, null);
    case 'expired':
      return view('expired', 'attention', COPY.expired, null);
    default: {
      const unhandled: never = sandbox;
      return unhandled;
    }
  }

  if (inputs.error)
    return view(
      hadTerminal ? 'restart-failed' : 'start-failed',
      'destructive',
      inputs.error,
      button('retry', 'restart'),
    );
  if (!session)
    return view('empty', 'neutral', COPY.empty, button('start', 'restart'));

  if (!isTerminalRestartableSession(session))
    return view(
      'read-only',
      'neutral',
      getTerminalReadOnlyMessage(session, inputs.appName) ??
        'This terminal is read-only.',
      null,
    );
  const restart = button('restart', 'restart');
  const signal = normalizeTerminalExitSignal(session.signal);
  if (endedByAppShutdown(signal))
    return view('restored', 'neutral', COPY.restored, restart);
  if (signal === TERMINAL_CONNECTION_LOST_SIGNAL || signal === 'pipe-error')
    return view('connection-lost', 'attention', COPY.connectionLost, restart);
  if (signal === TERMINAL_SANDBOX_ASLEEP_SIGNAL)
    return view('asleep', 'attention', COPY.asleep, restart);
  return view('exited', 'neutral', exitedCopy(session.exitCode), restart);
}

export function useTerminalRecovery(
  input: TerminalRecoveryInput,
): TerminalRecovery {
  const {
    projectId,
    worktreeId,
    panelId,
    terminalId,
    session,
    sandbox,
    control,
    appName,
    canPurchase,
  } = input;
  const identity = useMemo<RecoveryIdentity>(
    () => ({ projectId, worktreeId, panelId, terminalId, control }),
    [projectId, worktreeId, panelId, terminalId, control],
  );
  const bookRef = useRef<RecoveryBook>({
    mounted: false,
    identity,
    operation: null,
    starts: new Map(),
    restarts: new Map(),
  });
  // Operation state belongs to one identity: a replaced terminal, panel or
  // control starts clean, and the old operation's results are dropped.
  const [status, setStatus] = useState<RecoveryStatus | null>(null);
  const [surfaceStarting, setSurfaceStarting] = useState(false);
  const [registered, setRegistered] = useState<{
    readonly start: string | null;
    readonly restart: string | null;
  }>({ start: null, restart: null });
  const [elapsedLimit, setElapsedLimit] =
    useState<CloudTerminalSandboxState | null>(null);

  useLayoutEffect(() => {
    bookRef.current.identity = identity;
  }, [identity]);
  useLayoutEffect(() => {
    const book = bookRef.current;
    book.mounted = true;
    return () => {
      book.mounted = false;
    };
  }, []);
  useEffect(() => {
    if (sandbox.kind !== 'rate-limited') return undefined;
    const delay = sandbox.retryAfterSeconds;
    if (delay === undefined || !(delay > 0)) return undefined;
    const timer = window.setTimeout(
      () => setElapsedLimit(sandbox),
      delay * 1000,
    );
    return () => window.clearTimeout(timer);
  }, [sandbox]);

  const run = useCallback(
    (action: TerminalRecoveryActionKind, path: RecoveryPath): void => {
      const book = bookRef.current;
      if (!book.mounted) return;
      // A click before React rerenders joins the operation already running.
      if (book.operation?.identity === book.identity) return;
      const operation: RecoveryOperation = {
        identity: book.identity,
        action,
        lifetime: currentLifetime(),
      };
      book.operation = operation;
      void runOperation(book, operation, path, setStatus);
    },
    [],
  );
  const registerStart = useCallback(
    (id: string, start: () => Promise<void>): (() => void) => {
      const book = bookRef.current;
      book.starts.set(id, start);
      setRegistered((previous) =>
        previous.start === id ? previous : { ...previous, start: id },
      );
      return () => {
        if (book.starts.get(id) !== start) return;
        book.starts.delete(id);
        setRegistered((previous) =>
          previous.start === id ? { ...previous, start: null } : previous,
        );
      };
    },
    [],
  );
  const registerRestart = useCallback(
    (id: string, restart: () => Promise<void>): (() => void) => {
      const book = bookRef.current;
      book.restarts.set(id, restart);
      setRegistered((previous) =>
        previous.restart === id ? previous : { ...previous, restart: id },
      );
      return () => {
        if (book.restarts.get(id) !== restart) return;
        book.restarts.delete(id);
        setRegistered((previous) =>
          previous.restart === id ? { ...previous, restart: null } : previous,
        );
      };
    },
    [],
  );
  // A start the surface began itself (a queued Add panel gesture). It never
  // wakes: opening a terminal does not wake a project.
  const onRecoveryError = useCallback((): void => {
    const book = bookRef.current;
    if (!book.mounted) return;
    // This panel's own operation reports its outcome, including a joined start.
    if (book.operation?.identity === book.identity) return;
    setStatus({
      identity: book.identity,
      operation: null,
      busy: null,
      error: failureCopy(book.identity),
    });
  }, []);
  const onStartingChange = useCallback((starting: boolean): void => {
    setSurfaceStarting(starting);
    if (starting)
      setStatus((previous) =>
        previous?.error ? { ...previous, error: null } : previous,
      );
  }, []);
  const hostOptions = useMemo<TerminalRecoveryHostOptions>(
    () => ({
      registerStart,
      registerRestart,
      onRecoveryError,
      onStartingChange,
    }),
    [registerStart, registerRestart, onRecoveryError, onStartingChange],
  );

  const current = status?.identity === identity ? status : null;
  const retryBlocked =
    sandbox.kind === 'rate-limited' &&
    (sandbox.retryAfterSeconds ?? 0) > 0 &&
    elapsedLimit !== sandbox;
  const planned = deriveView({
    terminalId,
    session,
    sandbox,
    hasControl: control !== undefined,
    busy: current?.busy ?? null,
    busyAction: current?.operation?.action ?? null,
    surfaceStarting,
    error: current?.error ?? null,
    retryBlocked,
    actionAvailable:
      (terminalId === undefined ? registered.start : registered.restart) ===
      panelId,
    appName,
    canPurchase,
  });
  const action = planned?.action;
  const view: TerminalRecoveryView | null = planned
    ? {
        ...planned,
        action: action
          ? {
              kind: action.kind,
              label: action.label,
              disabled: action.disabled,
              onSelect: (): void => {
                if (action.path) run(action.kind, action.path);
              },
            }
          : null,
      }
    : null;
  return { view, hostOptions };
}
