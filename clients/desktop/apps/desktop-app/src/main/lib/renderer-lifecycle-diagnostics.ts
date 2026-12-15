import type { AppDiagnosticRecord } from '../observability/service';

export interface RendererConsoleMessageDetails {
  level: string;
  message: string;
  sourceId: string;
  lineNumber: number;
}

export interface RendererConsoleLogResult {
  diagnostic: AppDiagnosticRecord | null;
  logLevel: 'error' | 'warn';
  logMessage: string;
}

export function buildRendererDidFailLoadDiagnostic(
  errorCode: number,
  errorDescription: string,
  isMainFrame: boolean,
  timestamp?: string,
): AppDiagnosticRecord | null {
  if (!isMainFrame || errorCode === -3) {
    return null;
  }
  return {
    version: 1,
    timestamp: timestamp ?? new Date().toISOString(),
    kind: 'renderer_did_fail_load',
    reason: `${errorDescription} (code ${String(errorCode)})`,
  };
}

export function formatRendererDidFailLoadErrorMessage(
  errorCode: number,
  errorDescription: string,
): string {
  return `Renderer failed to load: ${errorDescription} (code ${String(errorCode)})`;
}

export function classifyRendererConsoleMessage(
  details: RendererConsoleMessageDetails,
  timestamp?: string,
): RendererConsoleLogResult | null {
  if (
    details.level !== 'error' &&
    details.level !== 'warning' &&
    !details.message.startsWith('[renderer]')
  ) {
    return null;
  }

  const location =
    details.sourceId && details.lineNumber > 0
      ? ` (${details.sourceId}:${String(details.lineNumber)})`
      : '';
  const diagnostic: AppDiagnosticRecord | null =
    details.level === 'error' || details.level === 'warning'
      ? {
          version: 1,
          timestamp: timestamp ?? new Date().toISOString(),
          kind:
            details.level === 'error'
              ? 'renderer_console_error'
              : 'renderer_console_warning',
          reason: details.message,
          ...(details.sourceId ? { sourceId: details.sourceId } : {}),
          ...(details.lineNumber > 0 ? { lineNumber: details.lineNumber } : {}),
        }
      : null;

  return {
    diagnostic,
    logLevel: details.level === 'error' ? 'error' : 'warn',
    logMessage: `[renderer:${details.level}] ${details.message}${location}`,
  };
}
