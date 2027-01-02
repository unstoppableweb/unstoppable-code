import type { AppDiagnosticRecord } from '../observability/service';
import type { RendererOriginDiagnostic } from './renderer-origin-controller';

export interface RendererOriginDiagnosticRecorder {
  recordAppDiagnostic(event: AppDiagnosticRecord): void;
}

function formatRendererOriginDiagnostic(
  event: RendererOriginDiagnostic,
): AppDiagnosticRecord {
  const timestamp = new Date().toISOString();
  if (event.kind === 'migrated') {
    return {
      version: 1,
      timestamp,
      kind: 'renderer_origin_storage_migrated',
      reason: `${event.from}->${event.to}:${event.outcome}:keys=${String(
        event.keyCount,
      )}:indexeddb=${String(event.indexedDbCount)}`,
    };
  }
  if (event.kind === 'migration-failed') {
    return {
      version: 1,
      timestamp,
      kind: 'renderer_origin_storage_migration_failed',
      reason: `${event.from}->${event.to}`,
      error: event.error,
    };
  }
  return {
    version: 1,
    timestamp,
    kind: 'renderer_code_cache_scheme_fallback',
    reason: `${event.reason}:storage_migrated=${String(event.storageMigrated)}`,
    ...(event.detail ? { error: event.detail } : {}),
  };
}

export function recordRendererOriginDiagnostic(
  recorder: RendererOriginDiagnosticRecorder,
  event: RendererOriginDiagnostic,
): void {
  recorder.recordAppDiagnostic(formatRendererOriginDiagnostic(event));
  if (event.kind === 'fallback') {
    // eslint-disable-next-line no-console
    console.warn(
      `Renderer scheme fell back to file:// (${event.reason}); the experiment was turned off.`,
    );
  }
}
