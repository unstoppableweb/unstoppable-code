import 'server-only';

import type { WebLogger } from '@/lib/logger';
import { getRequestLog } from '@/lib/observability/request-context';

type DesktopOAuthDiagnosticLevel = 'info' | 'warn';

export function recordDesktopOAuthDiagnostic(
  logger: Pick<WebLogger, DesktopOAuthDiagnosticLevel>,
  level: DesktopOAuthDiagnosticLevel,
  message: string,
  meta?: Record<string, unknown>,
): void {
  try {
    if (level === 'warn') {
      if (meta) {
        logger.warn(message, meta);
      } else {
        logger.warn(message);
      }
    } else {
      if (meta) {
        logger.info(message, meta);
      } else {
        logger.info(message);
      }
    }
  } catch {}
}

export function recordDesktopOAuthRequestDiagnostic(
  level: DesktopOAuthDiagnosticLevel,
  message: string,
  meta?: Record<string, unknown>,
): void {
  try {
    recordDesktopOAuthDiagnostic(getRequestLog(), level, message, meta);
  } catch {}
}

export function recordDesktopOAuthRouteDiagnostic(
  message: string,
  meta: { outcome: 'success' | 'failed' } & Record<string, unknown>,
): void {
  recordDesktopOAuthRequestDiagnostic(
    meta.outcome === 'failed' ? 'warn' : 'info',
    message,
    meta,
  );
}
