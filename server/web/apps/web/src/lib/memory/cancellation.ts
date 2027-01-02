import { GatewayRequestCancelledError } from '@/lib/ai-gateway/gateway';

export function isMemoryCancellation(
  error: unknown,
  signal?: AbortSignal,
): boolean {
  return (
    error instanceof GatewayRequestCancelledError ||
    (signal?.aborted === true && error === signal.reason)
  );
}
