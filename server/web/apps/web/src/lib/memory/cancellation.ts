import { GatewayRequestCancelledError } from './gateway';

/** Only cancellation evidence, never an unrelated failure racing shutdown. */
export function isMemoryCancellation(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  return (
    error instanceof GatewayRequestCancelledError ||
    (signal?.aborted === true && error === signal.reason)
  );
}
