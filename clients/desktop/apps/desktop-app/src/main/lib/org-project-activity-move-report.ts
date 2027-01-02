import { getObservabilityService } from '../observability';
import { logMainProcessInfo, logMainProcessWarn } from './main-process-logging';
import type { ActivityMoveReport } from './org-project-materialization';

export function reportActivityMove(report: ActivityMoveReport): void {
  if (report.result === 'answered') {
    logMainProcessInfo('Activity move to the organization answered', {
      projectId: report.projectId,
      outcome: report.outcome,
      transferId: report.transferId,
      counts: report.counts,
    });
    return;
  }
  logMainProcessWarn('Activity move to the organization failed', {
    projectId: report.projectId,
    status: report.status,
    serverCode: report.serverCode,
    error: report.error,
  });
  getObservabilityService().recordAppDiagnostic({
    version: 1,
    timestamp: new Date().toISOString(),
    kind: 'org_project_activity_move_failed',
    reason:
      report.serverCode ??
      (report.status === null ? 'network' : `http_${report.status}`),
    error: report.error,
  });
}
