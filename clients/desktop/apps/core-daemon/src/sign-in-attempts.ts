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

export const SIGN_IN_CODEX_LAUNCH_WINDOW_MS = 10 * 60_000;
export const SIGN_IN_ATTEMPT_HARD_CAP_MS = 2 * 60 * 60_000;
export const SIGN_IN_VERIFY_TIMEOUT_MS = 10 * 60_000;
export const SIGN_IN_ATTEMPTS_MAX = 16;

export const DAEMON_SIGN_IN_OWNER_GRANTS = [
  CORE_AGENT_SIGN_IN_HOST_GRANT,
  WORKER_AGENT_GRANTS.auth,
] as const;

export const DAEMON_SIGN_IN_HOST_OPERATIONS: readonly string[] = [
  ...Object.keys(CORE_AGENT_SIGN_IN_HOST_STREAM_DEFINITIONS),
  ...Object.keys(CORE_AGENT_SIGN_IN_HOST_INSTRUCTION_DEFINITIONS),
];

export interface SignInWindows {
  readonly launchMs: number;
  readonly retryMs: number;
}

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
  readonly os: SignInOperatingSystem | null;
  readonly channel?: SignInHostChannelOptions;
  readonly windows?: (params: WorkerAgentSignInRunParams) => SignInWindows;
  readonly verifyTimeoutMs?: number;
  readonly stopGraceMs?: number;
  readonly maxAttempts?: number;
}

export interface DaemonSignInAttempts {
  readonly coreModule: RuntimeModule;
  readonly workerModule: RuntimeModule;
  readonly channel: SignInHostChannel;
  readonly worker: SignInExecutionWorker;
  retryVerification(
    signInRunId: string,
    signal?: AbortSignal,
  ): Promise<WorkerAgentSignInRetryVerificationResult>;
  cancel(signInRunId: string): Promise<WorkerAgentSignInCancelResult>;
  phase(signInRunId: string): SignInAttemptPhase | null;
  close(): void;
}

type Ending = 'verified' | 'cancelled' | 'expired' | 'closed';

interface Attempt {
  phase: SignInAttemptPhase;
  wake: ((ending: Ending) => void) | null;
  checking: Promise<boolean> | null;
  retry: Promise<WorkerAgentSignInRetryVerificationResult> | null;
  stopLaunch: (() => void) | null;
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
  const shutdown = new AbortController();

  const stop = async (signInRunId: string): Promise<void> => {
    await channel.send(
      'cancel',
      {},
      { signInRunId, timeoutMs: SIGN_IN_HOST_CANCEL_TIMEOUT_MS },
    );
  };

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
          if (signal.aborted) return cancelled();
          if (expired) return failed(effects);
          throw signInLaunchUnavailableError();
        }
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
      if (outcome === 'succeeded' && verification === 'none') return succeeded;
      if (verification === 'none' || signal.aborted) {
        if (outcome === 'failed') return failed(effects, exit);
        if (expired && !signal.aborted) {
          if (outcome !== 'cancelled') await stop(signInRunId);
          return failed(effects, exit);
        }
        if (outcome !== 'cancelled') await stop(signInRunId);
        return cancelled(exit);
      }

      if (await verify(signInRunId, attempt)) return succeeded;
      if (shutdown.signal.aborted) return failed(effects, exit);
      if (signal.aborted || attempt.endAfterCheck) {
        await stop(signInRunId);
        return cancelled(exit);
      }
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
    if (attempt.wake) {
      if (attempt.phase === 'verifying') void stop(signInRunId);
      attempt.wake('cancelled');
      return Promise.resolve({ signInRunId, cancel: 'ending' });
    }
    if (attempt.phase === 'launching' && attempt.stopLaunch) {
      attempt.stopLaunch();
      return Promise.resolve({ signInRunId, cancel: 'stopping' });
    }
    attempt.endAfterCheck = true;
    void stop(signInRunId);
    return Promise.resolve({ signInRunId, cancel: 'ending' });
  };

  const worker: SignInExecutionWorker = { run };
  const unserved = (): Promise<never> =>
    Promise.reject(canopyCapabilityUnavailableError());
  const { instructions: agentInstructions } = createWorkerAgentHandlers({
    loadHelpers: unserved,
    loadSignInWorker: () => Promise.resolve(worker),
    loadRuns: unserved,
    sinkFor: () => null,
  });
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
