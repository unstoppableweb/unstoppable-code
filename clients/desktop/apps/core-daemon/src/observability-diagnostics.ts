import type { RuntimeModule } from '@canopy/core-runtime';
import {
  createCoreObservabilityDiagnosticsModule,
  type DiagnosticsLog,
} from '@canopy/core-runtime/node/observability/diagnostics-log';
import { CORE_OBSERVABILITY_GRANTS } from '@canopy/protocol/canopy-core';
import {
  readAuditRetentionDays,
  type DaemonObservabilityReadHost,
} from './observability-reads';

export const CORE_OBSERVABILITY_DIAGNOSTICS_CALLER_GRANTS = [
  CORE_OBSERVABILITY_GRANTS.diagnosticsWrite,
] as const;

export function createDaemonObservabilityDiagnostics(
  host: DaemonObservabilityReadHost,
  log: DiagnosticsLog,
): RuntimeModule {
  return createCoreObservabilityDiagnosticsModule({
    log,
    readRetentionDays: () => readAuditRetentionDays(host),
  });
}
