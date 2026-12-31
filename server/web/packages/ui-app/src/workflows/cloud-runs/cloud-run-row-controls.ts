import type { CloudPipelineRunSession } from '@canopy/app-state/cloud-pipeline-runs';
import type { WorkflowRunAction } from '../workflow-run-model';

export type CloudRunRowControl = 'cancel' | 'retry' | 'rerun';

export function isCloudRunRowControl(
  action: WorkflowRunAction,
): action is CloudRunRowControl {
  return action === 'cancel' || action === 'retry' || action === 'rerun';
}

export async function sendCloudRunRowControl(
  session: CloudPipelineRunSession,
  control: CloudRunRowControl,
): Promise<void> {
  try {
    if (control === 'cancel') await session.cancel();
    else if (control === 'retry') await session.retry();
    else await session.rerun();
  } finally {
    session.close();
  }
}
