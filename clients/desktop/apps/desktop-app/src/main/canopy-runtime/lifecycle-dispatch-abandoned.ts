import { toCanopyClientError } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';

export function abandonedAfterDispatch(
  error: unknown,
  signal: AbortSignal,
): boolean {
  if (error instanceof CanopyOutcomeUnknownError) return false;
  const { kind } = toCanopyClientError(error).payload;
  return signal.aborted || kind === 'cancelled' || kind === 'deadline_exceeded';
}
