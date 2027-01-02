import {
  GatewayHttpError,
  GatewayRequestTimeoutError,
  GatewayTransportError,
} from '@/lib/ai-gateway/gateway';
import { LlmCompletionError } from '@/lib/ai-gateway/llm';
import { DigestNarrativeGenerationError } from './digest-narrative';

export function digestModelFailureRootCause(error: unknown): unknown {
  if (
    error instanceof DigestNarrativeGenerationError ||
    error instanceof LlmCompletionError
  ) {
    return digestModelFailureRootCause(error.cause);
  }
  return error;
}

export function isRetryableDigestModelFailure(error: unknown): boolean {
  const cause = digestModelFailureRootCause(error);
  return (
    cause instanceof GatewayRequestTimeoutError ||
    cause instanceof GatewayTransportError ||
    cause instanceof TypeError ||
    (cause instanceof GatewayHttpError &&
      (cause.status === 429 || cause.status >= 500))
  );
}
