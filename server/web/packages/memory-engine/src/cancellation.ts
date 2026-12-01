/**
 * Only cancellation evidence, never an unrelated failure racing shutdown: the
 * caller's own abort reason, or the gateway adapters' cancellation error. The
 * latter is matched by name because this package cannot import the web
 * adapters that define `GatewayRequestCancelledError`.
 */
export function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return (
    (signal?.aborted === true && error === signal.reason) ||
    (error instanceof Error && error.name === 'GatewayRequestCancelledError')
  );
}
