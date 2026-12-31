import { childRunLineage } from '@canopy/execution-engine/node/pipelines/executor/child-run-lineage';
import type { ExecutionState } from '@canopy/execution-engine/types/pipeline';
import type { DaemonRunMark, readDaemonRunMark } from './daemon-pipeline-route';
import { hasActiveExecution } from './pipeline-execution-registry';

const CHILD_RUN_MARK: DaemonRunMark = {
  ownerBound: false,
  modelSteps: false,
  commitHooks: false,
};

export async function daemonChildRunMark(
  child: ExecutionState,
  executionsDir: string,
  readMark: typeof readDaemonRunMark,
): Promise<DaemonRunMark | null> {
  if (
    child.status === 'running' ||
    child.status === 'pending' ||
    hasActiveExecution(child.id)
  )
    return null;
  const lineage = await childRunLineage(child, executionsDir);
  if (!lineage || lineage.ancestorIds.length === 0) return null;
  const rootId = lineage.ancestorIds[lineage.ancestorIds.length - 1];
  const root = await readMark(executionsDir, rootId);
  return root && !root.damaged ? CHILD_RUN_MARK : null;
}
