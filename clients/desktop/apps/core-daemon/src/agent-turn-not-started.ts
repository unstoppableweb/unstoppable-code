import { CanopyOperationError } from '@canopy/core-runtime';

export class AgentTurnNotStartedError extends CanopyOperationError {
  constructor(message: string, cause?: unknown) {
    super(
      {
        kind: 'failed_precondition',
        code: 'worker.agent.turnNotStarted',
        message,
        retry: { kind: 'never' },
      },
      cause === undefined ? undefined : { cause },
    );
  }
}
