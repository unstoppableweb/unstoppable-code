import type {
  WorkerAgentCopilotSignInAnswer,
  WorkerAgentCopilotSignInRefusal,
  WorkerAgentCopilotSignInRequest,
} from '@canopy/protocol/canopy-core';
import {
  checkCopilotSignIn,
  holdCopilotSignIn,
  lendCopilotSignIn,
} from '../copilot/connection';
import {
  CopilotSignInExpiredError,
  CopilotSignInMovingError,
} from '../copilot/credential-broker';

function refusalFrom(error: unknown): WorkerAgentCopilotSignInRefusal {
  if (error instanceof CopilotSignInMovingError) return 'moving';
  return error instanceof CopilotSignInExpiredError ? 'expired' : 'unread';
}

export async function copilotSignInForDaemon(
  call: WorkerAgentCopilotSignInRequest['call'],
  signal: AbortSignal,
): Promise<WorkerAgentCopilotSignInAnswer> {
  if (call.op === 'hold') {
    await holdCopilotSignIn(call.generation, signal);
    return { state: 'ended' };
  }
  try {
    if (call.op === 'lend') return await lendCopilotSignIn(signal);
    const state = await checkCopilotSignIn();
    return state === 'ready'
      ? { state }
      : { state: 'unavailable', reason: state };
  } catch (error) {
    signal.throwIfAborted();
    return { state: 'unavailable', reason: refusalFrom(error) };
  }
}
