import { ShareFailureError } from '@canopy/ui-app/sharing';
import {
  parseShareFailure,
  type ShareOperationResult,
} from '@canopy/protocol/sharing';

const MALFORMED_FAILURE_MESSAGE = "Couldn't share. Try again.";

export function unwrapShareOperationResult<T>(
  result: ShareOperationResult<T>,
): T {
  if (result.ok) return result.value;
  throw new ShareFailureError(
    parseShareFailure(result.failure) ?? {
      version: 1,
      kind: 'unknown',
      stage: 'publish',
      message: MALFORMED_FAILURE_MESSAGE,
      commitState: 'unknown',
      retryable: false,
    },
  );
}
