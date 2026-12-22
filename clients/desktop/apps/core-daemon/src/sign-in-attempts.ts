import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import {
  signInLaunchUnavailableError,
  type SignInExecutionWorker,
} from '@canopy/core-runtime/node/agent/sign-in';
import { createWorkerAgentHandlers } from '@canopy/core-runtime/node/agent/worker-handlers';
import {
  CORE_AGENT_SIGN_IN_HOST_GRANT,
  CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS,
  CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS,
  WORKER_AGENT_GRANTS,
  WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS,
  WORKER_AGENT_SIGN_IN_FAILED_CODE,
  WORKER_AGENT_SIGN_IN_FAILED_MESSAGE,
  WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
  providerCredentialEffects,
  type SignInOperatingSystem,
  type WorkerAgentSignInCancelResult,
  type WorkerAgentSignInProvider,
  type WorkerAgentSignInRetryVerificationResult,
  type WorkerAgentSignInRunParams,
  type WorkerAgentSignInRunResult,
} from '@canopy/protocol/canopy-core';
import {
  createSignInHostChannel,
  SIGN_IN_HOST_CANCEL_TIMEOUT_MS,
  type SignInHostChannel,
  type SignInHostChannelOptions,
} from './sign-in-host-channel';

/*
 * CAN-9909: `worker.agent.signIn.run` served by core-daemon, for every
 * provider. The daemon owns each sign-in attempt: its phase, its time limits,
 * cancellation and expiry. The provider steps (launch, account check, stop)
 * go to the owner over the core-plane sign-in host channel
 * (`core.agent.signInHost.*`), which keeps every credential, token, URL and
 * code. Fail closed: with no owner subscribed, or an owner that holds no
 * launch for the run, the run is refused before anything starts; a launch or
 * check whose answer is lost never reads as a success.
 *
 * Time limits match the in-process desktop flows (sign-in-runs.ts,
 * auth/codex-login.ts), so the route flip is a swap: a Codex sign-in has 10
 * minutes from start until the provider step ends, and its account check and
 * retries are not timed; a terminal sign-in (Claude, GitHub, OpenCode,
 * Antigravity) is not timed. Where desktop has no limit the daemon applies
 * only a 2-hour leak guard (SIGN_IN_ATTEMPT_HARD_CAP_MS), and each account
 * check is bounded by SIGN_IN_VERIFY_TIMEOUT_MS.
 *
 * Credentials are never disowned: a cancel or expiry asks the owner to stop
 * and then waits (bounded) for the launch or check already under way, so an
 * attempt whose provider step or check committed an account settles
 * `succeeded`, never `cancelled` or `failed`.
 *
 * `worker.agent.signIn.cancel` is the owner's Cancel, in desktop's two steps
 * (codex-login flip): while the provider step runs it only stops it, and a
 * launch answered `verification: 'required'` is still checked whatever its
 * outcome, since a stopped or expired step may have written the account. A
 * failed check then waits for a retry or a second cancel. A cancel during a
 * check, or while a failed check waits, ends the attempt. Aborting the run
 * itself stops the attempt without a check, as before.
 */

/** Codex: start to the end of the provider step, as desktop's attempt timer. */
export const SIGN_IN_CODEX_LAUNCH_WINDOW_MS = 10 * 60_000;
/** Leak guard where desktop sets no limit: launch, or waiting for a retry. */
export const SIGN_IN_ATTEMPT_HARD_CAP_MS = 2 * 60 * 60_000;
/** How long one account check may take (leak guard; desktop is untimed). */
export const SIGN_IN_VERIFY_TIMEOUT_MS = 10 * 60_000;
/** At most this many attempts are open at once. */
export const SIGN_IN_ATTEMPTS_MAX = 16;

/** The owner's grants: answer the host channel and retry a failed check. */
export const DAEMON_SIGN_IN_OWNER_GRANTS = [
  CORE_AGENT_SIGN_IN_HOST_GRANT,
  WORKER_AGENT_GRANTS.auth,
] as const;

/** The core-plane host channel operations, lease-bound to the owner. */
export const DAEMON_SIGN_IN_HOST_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS),
  ...Object.keys(CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS),
];

export interface SignInWindows {
  /** From start until the provider step ends. */
  readonly launchMs: number;
  /** How long a failed account check waits for a retry. */
  readonly retryMs: number;
}

/**
 * The time limits of one provider, as desktop applies them; both Codex
 * methods (browser and device code) share the same limits.
 */
export function signInWindows(
  provider: WorkerAgentSignInProvider,
): SignInWindows {
  return provider === 'codex'
    ? {
        launchMs: SIGN_IN_CODEX_LAUNCH_WINDOW_MS,
        retryMs: SIGN_IN_ATTEMPT_HARD_CAP_MS,
      }
    : {
        launchMs: SIGN_IN_ATTEMPT_HARD_CAP_MS,
        retryMs: SIGN_IN_ATTEMPT_HARD_CAP_MS,
      };
}

export type SignInAttemptPhase =
  | 'launching'
  | 'verifying'
  | 'verificationFailed';

export interface DaemonSignInAttemptsOptions {
  /** The daemon host's OS; `null` fails every run before it launches. */
  readonly os: SignInOperatingSystem | null;
  readonly channel?: SignInHostChannelOptions;
  /** Tests: replaces the per-provider limits. */
  readonly windows?: (params: WorkerAgentSignInRunParams) => SignInWindows;
  readonly verifyTimeoutMs?: number;
  /** How long a stopped launch may still answer before it is given up. */
  readonly stopGraceMs?: number;
  readonly maxAttempts?: number;
}

export interface DaemonSignInAttempts {
  /** Core plane: the host channel the owner answers. */
  readonly coreModule: RuntimeModule;
  /** Worker plane: `signIn.run`, `signIn.retryVerification` and `signIn.cancel`. */
  readonly workerModule: RuntimeModule;
  readonly channel: SignInHostChannel;
  readonly worker: SignInExecutionWorker;
  retryVerification(
    signInRunId: string,
    signal?: AbortSignal,
  ): Promise<WorkerAgentSignInRetryVerificationResult>;
  /** The owner's Cancel on an open attempt (`worker.agent.signIn.cancel`). */
  cancel(signInRunId: string): Promise<WorkerAgentSignInCancelResult>;
  /** The phase of an open attempt, or `null` when none is open. */
  phase(signInRunId: string): SignInAttemptPhase | null;
  close(): void;
}

type Ending = 'verified' | 'cancelled' | 'expired' | 'closed';

interface Attempt {
  phase: SignInAttemptPhase;
  /** Wakes a run waiting on a failed check; the first ending wins. */
  wake: ((ending: Ending) => void) | null;
  /** The account check under way, which an ending waits for. */
  checking: Promise<boolean> | null;
  retry: Promise<WorkerAgentSignInRetryVerificationResult> | null;
  /** Stops the provider step while it runs; `null` once it ended. */
  stopLaunch: (() => void) | null;
  /** A cancel landed during the first check: end once it settles. */
  endAfterCheck: boolean;
}

export function signInAttemptNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'worker.agent.signInAttemptNotFound',
    message: 'No sign-in is waiting for its account check.',
    retry: { kind: 'never' },
  });
}

function signInAttemptsBusyError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'unavailable',
    message: 'Too many sign-ins are open.',
    retry: { kind: 'never' },
  });
}

export function createDaemonSignInAttempts(
  options: DaemonSignInAttemptsOptions,
): DaemonSignInAttempts {
  const channel = createSignInHostChannel(options.channel);
  const windowsFor =
    options.windows ??
    ((params: WorkerAgentSignInRunParams): SignInWindows =>
      signInWindows(params.provider));
  const verifyTimeoutMs = options.verifyTimeoutMs ?? SIGN_IN_VERIFY_TIMEOUT_MS;
  const stopGraceMs = options.stopGraceMs ?? SIGN_IN_HOST_CANCEL_TIMEOUT_MS;
  const maxAttempts = options.maxAttempts ?? SIGN_IN_ATTEMPTS_MAX;
  const attempts = new Map<string, Attempt>();
  /** Daemon shutdown: every host request under way stops waiting. */
  const shutdown = new AbortController();

  /** Best effort: the owner stops what it started. */
  const stop = async (signInRunId: string): Promise<void> => {
    await channel.send(
      'cancel',
      {},
      { signInRunId, timeoutMs: SIGN_IN_HOST_CANCEL_TIMEOUT_MS },
    );
  };

  /**
   * One account check. Only shutdown or its own timeout cuts it short: a
   * cancel or expiry waits for it, since the owner may be committing an
   * account. Anything but a verified answer is a failed check.
   */
  const verify = (signInRunId: string, attempt: Attempt): Promise<boolean> => {
    attempt.phase = 'verifying';
    const checking = channel
      .send(
        'verify',
        {},
        { signInRunId, timeoutMs: verifyTimeoutMs, signal: shutdown.signal },
      )
      .then((checked) => {
        const verified = checked.ok && checked.result.verified;
        // A retry's failed check: the run already waits on it. The first
        // check's failure is marked where the run starts waiting, so a cancel
        // or retry never sees a failed check nothing waits on yet.
        if (!verified && attempt.wake) attempt.phase = 'verificationFailed';
        return verified;
      })
      .finally(() => {
        if (attempt.checking === checking) attempt.checking = null;
      });
    attempt.checking = checking;
    return checking;
  };

  const run = async (
    params: WorkerAgentSignInRunParams,
    signal: AbortSignal,
  ): Promise<WorkerAgentSignInRunResult> => {
    const { signInRunId, provider, method } = params;
    const base = { signInRunId, provider };
    const notLaunched = { exitCode: null, signal: null };
    const failed = (
      credentialEffects: WorkerAgentSignInRunResult['credentialEffects'],
      exit: { exitCode: number | null; signal: string | null } = notLaunched,
    ): WorkerAgentSignInRunResult => ({
      ...base,
      credentialEffects,
      ...exit,
      status: 'failed',
      error: {
        code: WORKER_AGENT_SIGN_IN_FAILED_CODE,
        message: WORKER_AGENT_SIGN_IN_FAILED_MESSAGE,
      },
    });
    if (options.os === null) return failed([]);
    const effects = providerCredentialEffects(provider, options.os);
    const cancelled = (
      exit: { exitCode: number | null; signal: string | null } = notLaunched,
    ): WorkerAgentSignInRunResult => ({
      ...base,
      credentialEffects: effects,
      ...exit,
      status: 'cancelled',
    });
    if (signal.aborted) return cancelled();
    // Nothing is sent unless an owner can launch it.
    if (
      shutdown.signal.aborted ||
      attempts.has(signInRunId) ||
      !channel.responding()
    )
      throw signInLaunchUnavailableError();
    if (attempts.size >= maxAttempts) throw signInAttemptsBusyError();

    const windows = windowsFor(params);
    const attempt: Attempt = {
      phase: 'launching',
      wake: null,
      checking: null,
      retry: null,
      stopLaunch: null,
      endAfterCheck: false,
    };
    attempts.set(signInRunId, attempt);
    // A stopped launch may still answer for a short grace, then is given up.
    const giveUp = new AbortController();
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let expired = false;
    const stopLaunch = (): void => {
      if (graceTimer !== undefined || giveUp.signal.aborted) return;
      graceTimer = setTimeout(() => giveUp.abort(), stopGraceMs);
      void stop(signInRunId);
      graceTimer.unref?.();
    };
    attempt.stopLaunch = stopLaunch;
    const launchWindow = setTimeout(() => {
      expired = true;
      stopLaunch();
    }, windows.launchMs);
    launchWindow.unref?.();
    const onAbort = (): void => {
      if (attempt.phase === 'launching') stopLaunch();
      attempt.wake?.('cancelled');
    };
    signal.addEventListener('abort', onAbort, { once: true });
    try {
      const launched = await channel.send(
        'launch',
        { provider, method },
        {
          signInRunId,
          timeoutMs: windows.launchMs + stopGraceMs,
          ...(method === 'terminal' &&
            provider !== 'codex' && {
              terminal: {
                windowMs: windows.launchMs,
                live: (): boolean =>
                  attempts.get(signInRunId) === attempt &&
                  attempt.phase === 'launching' &&
                  attempt.stopLaunch !== null &&
                  graceTimer === undefined &&
                  !expired &&
                  !signal.aborted &&
                  !shutdown.signal.aborted,
              },
            }),
          signal: AbortSignal.any([giveUp.signal, shutdown.signal]),
        },
      );
      clearTimeout(launchWindow);
      attempt.stopLaunch = null;
      if (!launched.ok) {
        if (launched.reason !== 'outcomeUnknown') {
          // The owner never started it.
          if (signal.aborted) return cancelled();
          if (expired) return failed(effects);
          throw signInLaunchUnavailableError();
        }
        // Sent, then lost or given up: the owner stops it (once).
        if (graceTimer === undefined) await stop(signInRunId);
        return signal.aborted ? cancelled() : failed(effects);
      }
      const { outcome, exitCode, verification } = launched.result;
      const exit = { exitCode, signal: launched.result.signal };
      const succeeded: WorkerAgentSignInRunResult = {
        ...base,
        credentialEffects: effects,
        ...exit,
        status: 'succeeded',
      };
      // The provider wrote its account: that stands, whatever came after.
      if (outcome === 'succeeded' && verification === 'none') return succeeded;
      // A step answered `required` may have written an account however it
      // ended (an owner's cancel or the window stopped it), so it is checked;
      // only aborting the run skips the check.
      if (verification === 'none' || signal.aborted) {
        if (outcome === 'failed') return failed(effects, exit);
        // Stopped by its window (not the caller): the attempt failed.
        if (expired && !signal.aborted) {
          if (outcome !== 'cancelled') await stop(signInRunId);
          return failed(effects, exit);
        }
        if (outcome !== 'cancelled') await stop(signInRunId);
        return cancelled(exit);
      }

      // The owner commits the account in the check, so nothing cuts it short.
      if (await verify(signInRunId, attempt)) return succeeded;
      if (shutdown.signal.aborted) return failed(effects, exit);
      if (signal.aborted || attempt.endAfterCheck) {
        await stop(signInRunId);
        return cancelled(exit);
      }
      // The check failed: wait for a retry to verify it, a cancel, the retry
      // window to close, or shutdown.
      const ending = await new Promise<Ending>((resolve) => {
        const retryWindow = setTimeout(
          () => attempt.wake?.('expired'),
          windows.retryMs,
        );
        retryWindow.unref?.();
        attempt.phase = 'verificationFailed';
        attempt.wake = (next): void => {
          attempt.wake = null;
          clearTimeout(retryWindow);
          resolve(next);
        };
      });
      if (ending === 'verified') return succeeded;
      // A retry's check under way may be committing the account.
      if (attempt.checking && (await attempt.checking)) return succeeded;
      await stop(signInRunId);
      return ending === 'cancelled' ? cancelled(exit) : failed(effects, exit);
    } finally {
      clearTimeout(launchWindow);
      clearTimeout(graceTimer);
      signal.removeEventListener('abort', onAbort);
      attempt.wake = null;
      attempts.delete(signInRunId);
    }
  };

  const retryVerification = (
    signInRunId: string,
    signal?: AbortSignal,
  ): Promise<WorkerAgentSignInRetryVerificationResult> => {
    const attempt = attempts.get(signInRunId);
    if (attempt?.retry) return attempt.retry;
    if (
      !attempt ||
      attempt.phase !== 'verificationFailed' ||
      !attempt.wake ||
      signal?.aborted
    )
      return Promise.reject(signInAttemptNotFoundError());
    const retry =
      (async (): Promise<WorkerAgentSignInRetryVerificationResult> => {
        try {
          const verified = await verify(signInRunId, attempt);
          if (verified) {
            // The run settles `succeeded`, or already did through its ending.
            attempt.wake?.('verified');
            return { signInRunId, verification: 'verified' };
          }
          return { signInRunId, verification: 'failed' };
        } finally {
          attempt.retry = null;
        }
      })();
    attempt.retry = retry;
    return retry;
  };

  const cancel = (
    signInRunId: string,
  ): Promise<WorkerAgentSignInCancelResult> => {
    const attempt = attempts.get(signInRunId);
    if (!attempt) return Promise.reject(signInAttemptNotFoundError());
    // Waiting after a failed check, perhaps with a retry checking: end it.
    if (attempt.wake) {
      if (attempt.phase === 'verifying') void stop(signInRunId);
      attempt.wake('cancelled');
      return Promise.resolve({ signInRunId, cancel: 'ending' });
    }
    // The provider step runs: stop it; its account is still checked.
    if (attempt.phase === 'launching' && attempt.stopLaunch) {
      attempt.stopLaunch();
      return Promise.resolve({ signInRunId, cancel: 'stopping' });
    }
    // The first check is under way: the owner abandons it unless it is
    // committing, and the run ends once the check settles.
    attempt.endAfterCheck = true;
    void stop(signInRunId);
    return Promise.resolve({ signInRunId, cancel: 'ending' });
  };

  const worker: SignInExecutionWorker = { run };
  // Built through the agent-run handler factory, as agent-turn-runs.ts
  // does; only the sign-in run is served from it here.
  const unserved = (): Promise<never> =>
    Promise.reject(canopyCapabilityUnavailableError());
  const { instructions: agentInstructions } = createWorkerAgentHandlers({
    loadHelpers: unserved,
    loadSignInWorker: () => Promise.resolve(worker),
    loadRuns: unserved,
    sinkFor: () => null,
  });
  // Only the sign-in run is served here; the other runs stay with their
  // own modules, as agent-turn-runs.ts leaves the sign-in run out.
  const {
    'worker.agent.helper.run': otherHelper,
    'worker.agent.turn.run': otherTurn,
    'worker.agent.subagent.run': otherSubagent,
    'worker.agent.turn.steer': otherSteer,
    'worker.agent.turn.control': otherControl,
    ...signInRun
  } = agentInstructions;
  void [otherHelper, otherTurn, otherSubagent, otherSteer, otherControl];
  const workerModule = defineRuntimeModule({
    name: 'worker.agent.signIn',
    plane: 'worker',
    definitions: {
      queries: {},
      instructions: {
        ...WORKER_AGENT_SIGN_IN_INSTRUCTION_DEFINITIONS,
        ...WORKER_AGENT_SIGN_IN_ATTEMPT_INSTRUCTION_DEFINITIONS,
      },
      streams: {},
    },
    handlers: {
      queries: {},
      instructions: {
        ...signInRun,
        'worker.agent.signIn.retryVerification': ({ signInRunId }, context) =>
          retryVerification(signInRunId, context.signal),
        'worker.agent.signIn.cancel': ({ signInRunId }) => cancel(signInRunId),
      },
      streams: {},
    },
  });
  const coreModule = defineRuntimeModule({
    name: 'core.agent.signInHost',
    plane: 'core',
    definitions: {
      queries: {},
      instructions: CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS,
      streams: CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS,
    },
    handlers: {
      queries: {},
      instructions: channel.handlers.instructions,
      streams: channel.handlers.streams,
    },
  });

  return {
    coreModule,
    workerModule,
    channel,
    worker,
    retryVerification,
    cancel,
    phase: (signInRunId) => attempts.get(signInRunId)?.phase ?? null,
    close() {
      shutdown.abort();
      for (const attempt of attempts.values()) attempt.wake?.('closed');
      channel.close();
    },
  };
}
