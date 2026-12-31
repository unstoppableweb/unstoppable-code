import type { AppDiagnosticRecord } from '../observability/service';
import type { RendererOriginDiagnostic } from './renderer-origin-controller';

export interface RendererOriginDiagnosticRecorder {
  recordAppDiagnostic(event: AppDiagnosticRecord): void;
}

export interface RecordRendererOriginDiagnosticOptions {
  timestamp?: string;
  warn?: (message: string) => void;
}

export function formatRendererOriginDiagnostic(
  event: RendererOriginDiagnostic,
  timestamp: string = new Date().toISOString(),
): AppDiagnosticRecord {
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
  options?: RecordRendererOriginDiagnosticOptions,
): void {
  recorder.recordAppDiagnostic(
    formatRendererOriginDiagnostic(event, options?.timestamp),
  );
  if (event.kind === 'fallback') {
    const message = `Renderer scheme fell back to file:// (${event.reason}); the experiment was turned off.`;
    if (options?.warn) {
      options.warn(message);
    } else {
      // eslint-disable-next-line no-console
      console.warn(message);
    }
  }
}
