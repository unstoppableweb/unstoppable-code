import {
  WORKER_AGENT_SIGN_IN_FAILED_CODE,
  WORKER_AGENT_SIGN_IN_FAILED_MESSAGE,
  providerCredentialEffects,
  type WorkerAgentSignInRunParams,
  type WorkerAgentSignInRunResult,
} from '@canopy/protocol/canopy-core';
import {
  signInLaunchUnavailableError,
  type SignInExecutionWorker,
} from '@canopy/core-runtime/node/agent/sign-in';
import { hostOperatingSystem } from '@canopy/core-platform/host-platform';
import { recordSignInStartRefusal } from './daemon-sign-in-hooks';

export interface SignInLaunchOutcome {
  status: 'succeeded' | 'failed' | 'cancelled';
  exitCode: number | null;
  signal: string | null;
  /**
   * `required` when the account still needs the daemon's check (Codex,
   * CAN-9909 codex-login flip): the provider step ended, whatever its status.
   */
  verification?: 'none' | 'required';
}
// Only a terminal launch gets this port. Terminal bytes stay behind apply.
export type SignInTerminalControl = (
  request: { length: number } | { cols: number; rows: number },
  stillOwned: () => boolean,
  apply: () => void,
) => Promise<void>;
export type SignInLaunch = (
  signal: AbortSignal,
  control?: SignInTerminalControl,
) => Promise<SignInLaunchOutcome>;

interface StagedLaunch {
  launch: SignInLaunch;
  redeemed(): void;
}
const stagedLaunches = new Map<string, StagedLaunch>();

export function stageSignInLaunch(
  signInRunId: string,
  launch: SignInLaunch,
): { take(): { ran: boolean } } {
  let ran = false;
  stagedLaunches.set(signInRunId, {
    launch,
    redeemed: () => {
      ran = true;
    },
  });
  return {
    take: (): { ran: boolean } => {
      stagedLaunches.delete(signInRunId);
      return { ran };
    },
  };
}

function result(
  params: WorkerAgentSignInRunParams,
  credentialEffects: WorkerAgentSignInRunResult['credentialEffects'],
  outcome: SignInLaunchOutcome,
): WorkerAgentSignInRunResult {
  const base = {
    signInRunId: params.signInRunId,
    provider: params.provider,
    credentialEffects,
    exitCode: outcome.exitCode,
    signal: outcome.signal,
  };
  if (outcome.status === 'failed')
    return {
      ...base,
      status: 'failed',
      error: {
        code: WORKER_AGENT_SIGN_IN_FAILED_CODE,
        message: WORKER_AGENT_SIGN_IN_FAILED_MESSAGE,
      },
    };
  return { ...base, status: outcome.status };
}

export const desktopSignInWorker: SignInExecutionWorker = {
  run: async (params, signal): Promise<WorkerAgentSignInRunResult> => {
    const staged = stagedLaunches.get(params.signInRunId);
    if (!staged) {
      recordSignInStartRefusal(params.signInRunId, { step: 'not-staged' });
      throw signInLaunchUnavailableError();
    }
    stagedLaunches.delete(params.signInRunId);
    const os = hostOperatingSystem();
    const notLaunched = { exitCode: null, signal: null };
    if (os === null)
      return result(params, [], { status: 'failed', ...notLaunched });
    const effects = providerCredentialEffects(params.provider, os);
    if (signal.aborted)
      return result(params, effects, { status: 'cancelled', ...notLaunched });
    // CAN-9909 codex-login and auth-terminal flip: core-daemon owns every
    // provider's sign-in attempt and redeems this launch over its sign-in
    // host channel; it fails closed with no in-process fallback.
    const route = await import('./daemon-sign-in-route');
    return route.runSignInOnDaemon(params, signal, staged);
  },
};
