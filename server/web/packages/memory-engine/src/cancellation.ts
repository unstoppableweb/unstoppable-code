export function isCancellation(error: unknown, signal?: AbortSignal): boolean {
  return (
    (signal?.aborted === true && error === signal.reason) ||
    (error instanceof Error && error.name === 'GatewayRequestCancelledError')
  );
}
