import { codeGraphGenerationIoFacts } from '@canopy/core-runtime/node/code-graph';
import type { WorkerCodeGraphGenerationReport } from '@canopy/protocol/canopy-core';
import { recordCodeGraphBuildDiagnostic } from './code-graph-build-diagnostics';

export function recordCodeGraphGenerationReport(input: {
  projectId: string;
  worktreeId: string;
  report: WorkerCodeGraphGenerationReport;
}): void {
  const { projectId, worktreeId, report } = input;
  recordCodeGraphBuildDiagnostic({
    projectId,
    worktreeId,
    detail: {
      scope: 'worktree',
      trigger: report.trigger,
      ...report.diagnostic,
      ...codeGraphGenerationIoFacts(report),
    },
  });
}
