import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';

export async function preserveRuntimeCauseError<Result>(
  operation: Promise<Result>,
): Promise<Result> {
  try {
    return await operation;
  } catch (error) {
    if (
      error instanceof CanopyOperationError &&
      error.runtimeCause instanceof Error
    )
      throw error.runtimeCause;
    throw error;
  }
}
