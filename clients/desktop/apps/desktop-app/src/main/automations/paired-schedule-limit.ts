import {
  pairedRunRefusal,
  pairedScheduleRefusal,
  pairingResolver,
  pickedInputs,
  type PairedDeviceProjects,
} from '@canopy/core-runtime/node/automation/paired-schedule';
import { isPipelinePairedDeviceRefusal } from '@canopy/core-runtime/node/pipeline';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import { PairedRunRefusedError } from '@canopy/execution-engine/node/pipelines/executor/paired-run-continue';
import { savedPairedDeviceProjects } from '@canopy/execution-engine/node/pipelines/paired-device-projects';
import type {
  Pipeline,
  PipelineExecutionInitiator,
} from '@canopy/execution-engine/types/pipeline';
import { getDataDir } from '../lib/paths';

const pairedDeviceProjects: PairedDeviceProjects = (deviceId) =>
  savedPairedDeviceProjects(getDataDir())(deviceId);

async function taskChatIds(
  projectId: string,
  taskId: string,
): Promise<readonly string[]> {
  const { readSessionChatScope } =
    await import('../services/session-chat-scope-reads');
  const { tabsFile } = await readSessionChatScope(
    projectId,
    taskId,
    undefined,
    { askOnce: true },
  );
  return tabsFile.tabs.map(({ id }) => id);
}

export function pairedAppRunRefusal(
  schedule: Pick<ScheduledActivity, 'createdByDeviceId' | 'workflowProvenance'>,
  action: Extract<ScheduledActivity['action'], { type: 'worktree_pipeline' }>,
  pipeline: Pipeline,
): Promise<string | null> {
  return pairedScheduleRefusal(
    {
      createdByDeviceId: schedule.createdByDeviceId,
      workflowProvenance: schedule.workflowProvenance,
      action: { ...action, pipelineSource: 'user' },
    },
    {
      projects: pairedDeviceProjects,
      picked: () => pickedInputs(pipeline),
      resolve: pairingResolver(getDataDir(), taskChatIds),
    },
    new AbortController().signal,
  );
}

export async function pairedProjectRefusal(
  initiator: PipelineExecutionInitiator | undefined,
  projectId: string | undefined,
): Promise<string | null> {
  if (
    initiator?.kind !== 'automation' ||
    initiator.pairedDeviceId === undefined
  )
    return null;
  const refused = await pairedRunRefusal(
    initiator.pairedDeviceId,
    projectId,
    pairedDeviceProjects,
  );
  return refused && refused.message;
}

export function isPairedRunRefusal(error: unknown): boolean {
  return (
    error instanceof PairedRunRefusedError ||
    (error instanceof CanopyOperationError &&
      isPipelinePairedDeviceRefusal(error.payload))
  );
}
