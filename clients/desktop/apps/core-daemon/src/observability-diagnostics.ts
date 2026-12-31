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

/*
 * CAN-9905: the daemon is the one writer of the diagnostics log
 * (`agent-observability/diagnostics/{app-events,session-events}`). Electron
 * main sanitizes and sends each record; the daemon appends it, prunes day
 * files past the audit retention it reads from preferences.json, and purges a
 * deleted worktree's session records. Only the launching desktop's proven peer
 * holds the grant; windows, the CLI, the bridge and other peers never do.
 */

/** The grant a daemon client needs to append to or purge the diagnostics log. */
export const CORE_OBSERVABILITY_DIAGNOSTICS_CALLER_GRANTS = [
  CORE_OBSERVABILITY_GRANTS.diagnosticsWrite,
] as const;

export function createDaemonObservabilityDiagnostics(
  host: DaemonObservabilityReadHost,
  /** The daemon's one log, which its own records share (CAN-10301 A2). */
  log: DiagnosticsLog,
): RuntimeModule {
  return createCoreObservabilityDiagnosticsModule({
    log,
    readRetentionDays: () => readAuditRetentionDays(host),
  });
}
