import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';

export class ExecutionRunChangedError extends Error {
  public readonly code = 'EXECUTION_RUN_CHANGED' as const;
  public constructor(public readonly executionId: string) {
    super('This workflow run changed, so nothing was started.');
    this.name = 'ExecutionRunChangedError';
  }
}

export class ExecutionControlAlreadyAppliedError extends Error {
  public readonly code = 'EXECUTION_CONTROL_ALREADY_APPLIED' as const;
  public constructor(public readonly state: ExecutionState) {
    super('This workflow run already acted on this request.');
    this.name = 'ExecutionControlAlreadyAppliedError';
  }
}
