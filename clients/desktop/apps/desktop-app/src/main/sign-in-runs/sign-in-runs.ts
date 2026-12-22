import type { AntigravitySignIn } from '../antigravity/sign-in';
import { randomUUID } from 'node:crypto';
import { IPC_CHANNELS } from '@canopy/desktop-shared/types';
import type {
  WorkerAgentSignInMethod,
  WorkerAgentSignInProvider,
} from '@canopy/protocol/canopy-core';
import type { CoreSignInRunResult } from '@canopy/core-runtime/node/agent/sign-in';
import { getActiveDesktopRuntimeIfAccepting } from '../canopy-runtime/desktop-runtime';
import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import { classifyError } from '@canopy/protocol/app-errors';
import type { AuthTerminalEventSender } from '../ipc/auth-terminal-events';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  describeSignInFailure,
  takeSignInStartRefusal,
  type SignInStartRefusal,
} from './daemon-sign-in-hooks';
import {
  SignInTerminal,
  type SignInTerminalOptions,
  type SignInTerminalProvider,
} from './sign-in-terminal';
import {
  stageSignInLaunch,
  type SignInLaunch,
  type SignInLaunchOutcome,
  type SignInTerminalControl,
} from './sign-in-worker-host';

/**
 * The login was refused before anything launched. CAN-10731: recoverable (a
 * new attempt may start), so it is classified rather than reported as a
 * defect; `cause` keeps the refusal underneath for the log.
 */
export class SignInWorkerUnavailableError extends Error {
  declare readonly cause?: unknown;

  constructor(options?: { cause?: unknown }) {
    super('Login could not start on the local worker.');
    this.name = 'SignInWorkerUnavailableError';
    if (options && 'cause' in options) this.cause = options.cause;
    classifyError(this, 'external.sign_in_start_unavailable');
  }
}

export type SignInRunSettlement =
  | { readonly ran: true }
  | { readonly ran: false; readonly error: SignInWorkerUnavailableError };

/** Logs the one warning for a login that did not start, and its error. */
function refuseSignInStart(
  provider: WorkerAgentSignInProvider,
  signInRunId: string | undefined,
  refusal: SignInStartRefusal,
): SignInWorkerUnavailableError {
  logMainProcessWarn('[login-runs] The login did not start', {
    provider,
    ...(signInRunId === undefined ? {} : { signInRunId }),
    step: refusal.step,
    ...(refusal.cause === undefined
      ? {}
      : { cause: describeSignInFailure(refusal.cause) }),
  });
  return new SignInWorkerUnavailableError(
    refusal.cause === undefined ? undefined : { cause: refusal.cause },
  );
}

export interface SignInTerminalStartRequest {
  provider: SignInTerminalProvider;
  /** Exact sender identity, including local windows. Never crosses the wire. */
  owner: object;
  cols: number;
  rows: number;
  verifiedOpenCodeExecutable?: string;
  /**
   * Another computer started this sign-in through Remote Control. Flows that
   * would open this computer's browser print their link and read a pasted
   * code instead, so the person at the other computer can finish.
   */
  remote?: boolean;
  /**
   * Called with the session id just before the sign-in is created, so the
   * caller knows whose session each output and exit event belongs to from
   * the first one.
   */
  onSessionId?: (sessionId: string) => void;
  /** Starts the bridge's input deadline once the Google CLI can accept a code. */
  onPasteCodeReady?: (sessionId: string) => void;
}

let sender: AuthTerminalEventSender = (): void => {};
let active: {
  sessionId: string;
  terminal: SignInTerminal | AntigravitySignIn;
  generation: number;
  owner: object;
  control: SignInTerminalControl | undefined;
} | null = null;
let latestStart = 0;
let terminalOptions: SignInTerminalOptions | null = null;
const liveRuns = new Map<string, AbortController>();

export function setSignInTerminalEventSender(
  next: AuthTerminalEventSender,
): void {
  sender = next;
}

/** Test-only: injects the PTY spawn and paths into new sign-in terminals. */
export function setSignInTerminalOptionsForTesting(
  options: SignInTerminalOptions | null,
): void {
  terminalOptions = options;
}

/** One recorded sign-in run around a staged launch (also used by PR3). */
export function beginSignInRun(request: {
  provider: WorkerAgentSignInProvider;
  method: WorkerAgentSignInMethod;
  launch: SignInLaunch;
}): { signInRunId: string; settled: Promise<SignInRunSettlement> } {
  const { provider, method } = request;
  const runtime = getActiveDesktopRuntimeIfAccepting();
  if (!runtime)
    throw refuseSignInStart(provider, undefined, {
      step: 'runtime-not-accepting',
    });
  const signInRunId = randomUUID();
  const staged = stageSignInLaunch(signInRunId, request.launch);
  const controller = new AbortController();
  liveRuns.set(signInRunId, controller);
  const settled = (async (): Promise<SignInRunSettlement> => {
    let record: CoreSignInRunResult | undefined;
    let recordThrew = false;
    let thrown: unknown;
    let ran: boolean;
    try {
      record = await runtime.signInRuns.run(
        {
          params: { signInRunId, provider, method },
          origin: { kind: 'client', sourceId: 'local-desktop-user' },
          owner: { kind: 'system', id: LOCAL_DESKTOP_AUTHORITY_ID },
        },
        { signal: controller.signal, cancelledBy: 'local-desktop-user' },
      );
    } catch (error) {
      recordThrew = true;
      thrown = error;
    } finally {
      ran = staged.take().ran;
      liveRuns.delete(signInRunId);
    }
    // Always taken, so a refusal recorded for a run that launched anyway
    // does not outlive it.
    const recorded = takeSignInStartRefusal(signInRunId);
    if (!ran) {
      const refusal: SignInStartRefusal =
        recorded ??
        (recordThrew
          ? {
              step: `run-rejected:${describeSignInRejection(thrown)}`,
              cause: thrown,
            }
          : { step: `not-launched:${record?.status ?? 'unknown'}` });
      return {
        ran: false,
        error: refuseSignInStart(provider, signInRunId, refusal),
      };
    }
    if (
      ran &&
      (recordThrew ||
        (record?.status !== 'succeeded' && record?.status !== 'cancelled'))
    )
      logMainProcessWarn('[login-runs] The login run record did not settle', {
        provider,
        signInRunId,
      });
    return { ran: true };
  })();
  return { signInRunId, settled };
}

function describeSignInRejection(error: unknown): string {
  const failure = describeSignInFailure(error);
  return failure.code ?? failure.kind ?? failure.name;
}

function outcomeOf(exit: {
  exitCode: number | null;
  signal: string | null;
}): SignInLaunchOutcome {
  const { exitCode, signal } = exit;
  const cancelled = exitCode === null || (signal !== null && signal !== '0');
  return {
    status: cancelled ? 'cancelled' : exitCode === 0 ? 'succeeded' : 'failed',
    exitCode,
    signal,
  };
}

export async function startSignInTerminal(
  request: SignInTerminalStartRequest,
): Promise<{ sessionId: string }> {
  if (active && !active.terminal.exited) {
    active.control = undefined;
    active.terminal.forceKill();
  }
  const generation = ++latestStart;
  let resolveSpawned: () => void = () => undefined;
  let rejectSpawned: (error: unknown) => void = () => undefined;
  const spawned = new Promise<void>((resolve, reject) => {
    resolveSpawned = resolve;
    rejectSpawned = reject;
  });
  const { signInRunId, settled } = beginSignInRun({
    provider: request.provider,
    method: 'terminal',
    launch: async (signal, control) => {
      // Before the sign-in exists, so its owner is known from its first event.
      request.onSessionId?.(signInRunId);
      let terminal: SignInTerminal | AntigravitySignIn;
      try {
        terminal =
          request.provider === 'antigravity'
            ? new (await import('../antigravity/sign-in')).AntigravitySignIn(
                signInRunId,
                {
                  output: (event): void =>
                    sender(IPC_CHANNELS.authTerminalOutput, event),
                  exit: (event): void =>
                    sender(IPC_CHANNELS.authTerminalExit, event),
                },
                request.remote === true ? 'paste-code' : 'browser',
                request.onPasteCodeReady,
              )
            : new SignInTerminal(
                {
                  sessionId: signInRunId,
                  provider: request.provider,
                  cols: request.cols,
                  rows: request.rows,
                  ...(request.remote === true ? { remote: true } : {}),
                  ...(request.verifiedOpenCodeExecutable !== undefined
                    ? {
                        verifiedOpenCodeExecutable:
                          request.verifiedOpenCodeExecutable,
                      }
                    : {}),
                  emitter: {
                    output: (event): void =>
                      sender(IPC_CHANNELS.authTerminalOutput, event),
                    exit: (event): void =>
                      sender(IPC_CHANNELS.authTerminalExit, event),
                  },
                },
                terminalOptions ?? undefined,
              );
      } catch (error) {
        rejectSpawned(error);
        throw error;
      }
      // Starts overlap while their runs are dispatched; the newest start
      // keeps the one live terminal, whichever PTY spawned first.
      if (active && !active.terminal.exited) {
        if (active.generation > generation) {
          resolveSpawned();
          terminal.forceKill();
          return outcomeOf(await terminal.exit);
        }
        active.terminal.forceKill();
      }
      active = {
        sessionId: signInRunId,
        terminal,
        generation,
        owner: request.owner,
        control,
      };
      resolveSpawned();
      if (signal.aborted) terminal.stop();
      else
        signal.addEventListener('abort', () => terminal.stop(), {
          once: true,
        });
      const exit = await terminal.exit;
      if (active?.sessionId === signInRunId) active = null;
      return outcomeOf(exit);
    },
  });
  void settled.then((settlement) => {
    if (!settlement.ran) rejectSpawned(settlement.error);
  });
  await spawned;
  return { sessionId: signInRunId };
}

export function controlSignInTerminal(
  sessionId: string,
  owner: object,
  stillOwned: () => boolean,
  request: { data: string } | { cols: number; rows: number },
): Promise<void> {
  const current = active;
  if (
    !current ||
    current.sessionId !== sessionId ||
    current.owner !== owner ||
    current.terminal.exited ||
    !current.control
  )
    return Promise.resolve();
  const control = current.control;
  const live = (): boolean =>
    active === current &&
    current.control === control &&
    !current.terminal.exited &&
    stillOwned();
  return 'data' in request
    ? control({ length: request.data.length }, live, () =>
        current.terminal.write(request.data),
      )
    : control({ cols: request.cols, rows: request.rows }, live, () =>
        current.terminal.resize(request.cols, request.rows),
      );
}

export function revokeSignInTerminalInput(sessionId: string): void {
  if (active?.sessionId === sessionId) active.control = undefined;
}

export function stopSignInTerminal(sessionId: string): void {
  revokeSignInTerminalInput(sessionId);
  if (active?.sessionId === sessionId && !active.terminal.exited)
    active.terminal.stop();
}

export function getActiveSignInTerminalSessionId(): string | null {
  return active && !active.terminal.exited ? active.sessionId : null;
}

export function shutdownSignInRuns(): void {
  if (active && !active.terminal.exited) active.terminal.forceKill();
  for (const controller of liveRuns.values()) controller.abort();
  active = null;
}
