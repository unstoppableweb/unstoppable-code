import { createAppError } from '@canopy/protocol/app-errors';
import { reportMainAppError } from '@canopy/desktop-instrumentation/node';
import type { SecureStorageFailure } from '@canopy/execution-engine/types/secure-storage';

const KNOWN_BACKENDS: ReadonlySet<string> = new Set([
  'basic_text',
  'gnome_libsecret',
  'kwallet',
  'kwallet5',
  'kwallet6',
  'unknown',
]);

function backendToken(backend: string | null): string {
  if (backend === null) return 'none';
  return KNOWN_BACKENDS.has(backend) ? backend : 'other';
}

function sourceToken(token: string): string {
  return token.toLowerCase().replace(/_/g, '-');
}

export function reportSecureStorageFailure(
  store: 'github-pat' | 'linear-token',
  failure: SecureStorageFailure,
): void {
  try {
    reportMainAppError(
      createAppError('external.service_unavailable', {
        source: [
          'secure-storage',
          store,
          failure.operation,
          failure.code,
          failure.state,
          backendToken(failure.backend),
          failure.retryable ? 'retryable' : 'final',
        ]
          .map(sourceToken)
          .join('.'),
      }),
    );
  } catch {}
}
