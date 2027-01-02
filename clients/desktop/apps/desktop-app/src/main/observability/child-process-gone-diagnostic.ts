import type { AppDiagnosticRecord } from './service';

export interface ChildProcessGoneDiagnosticDetails {
  reason: string;
  exitCode: number;
  type: string;
  serviceName?: string;
  name?: string;
}

export function buildChildProcessGoneDiagnostic(
  details: ChildProcessGoneDiagnosticDetails,
): AppDiagnosticRecord {
  return {
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'child_process_gone',
    reason: details.reason,
    exitCode: details.exitCode,
    processType: details.type,
    ...(details.serviceName ? { serviceName: details.serviceName } : {}),
    ...(details.name ? { processName: details.name } : {}),
  };
}
