import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export const PIPELINE_CONTROL_UNCONFIRMED_MESSAGE =
  "Couldn't confirm whether the workflow run changed. Check the run, then try again.";

export class PipelineControlUnconfirmedError extends CanopyOperationError {
  constructor(cause: unknown) {
    super(
      {
        kind: 'failed_precondition',
        code: 'worker.pipeline.controlFailed',
        message: PIPELINE_CONTROL_UNCONFIRMED_MESSAGE,
        retry: { kind: 'never' },
      },
      cause,
    );
    this.name = 'Error';
  }
}
