import path from 'node:path';
import { CHAT_AUTOMATION_JOB } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { hashPipelinePackageYaml } from '@canopy/execution-engine/node/pipelines/package-contract';
import type { PipelineHostActionCaller } from '@canopy/execution-engine/node/pipelines/executor/types';
import type { ScheduledActivity } from '@canopy/desktop-shared/types';
import type { PipelinePackageCapabilityOverlay } from '@canopy/execution-engine/types/pipeline';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  scheduledUserPipelineId,
  scheduleInstall,
  type ScheduleInstall,
} from './workflow-schedules';

export const CHAT_AUTOMATION_SEND_STEP = 'send';

function ownedPipelinePackage(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): ScheduleInstall | undefined {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    action.inputs?.chat_id !== undefined
  )
    return undefined;
  return scheduleInstall(activities, activity);
}

export async function verifyOwnedPipelinePackage(
  activities: readonly ScheduledActivity[],
  activity: ScheduledActivity,
): Promise<void> {
  const install = ownedPipelinePackage(activities, activity);
  if (install === undefined) return;
  const { resolveInstalledAutomationPackageOverlay } =
    await import('../pipelines/pipeline-package-service');
  await resolveInstalledAutomationPackageOverlay(
    install.holder.id,
    install.required,
  );
}

export type OwnedPipelineSendCaller = Pick<
  PipelineHostActionCaller,
  'executionId' | 'pipelineId' | 'jobId' | 'stepId' | 'childId' | 'initiator'
>;

async function runLineage(
  executionId: string,
): Promise<'top-level' | 'nested' | 'unreadable'> {
  const { loadExecutionState } =
    await import('@canopy/execution-engine/node/pipelines/executor/execution-state');
  const { getDataDir } = await import('../lib/paths');
  const state = await loadExecutionState(
    executionId,
    path.join(getDataDir(), 'pipeline-executions'),
  ).catch(() => null);
  if (state === null) return 'unreadable';
  return state.parent_execution_id === undefined ? 'top-level' : 'nested';
}

export async function ownedPipelineSendPackageOverlay(
  caller: OwnedPipelineSendCaller,
): Promise<PipelinePackageCapabilityOverlay | undefined> {
  const { initiator } = caller;
  if (
    initiator?.kind !== 'automation' ||
    caller.jobId !== CHAT_AUTOMATION_JOB ||
    caller.stepId !== CHAT_AUTOMATION_SEND_STEP ||
    caller.childId !== undefined ||
    caller.pipelineId === undefined
  )
    return undefined;
  const { getAutomationsService } = await import('./service');
  const service = getAutomationsService();
  const activity = await service.findActivityForBackgroundAuthorization(
    initiator.automationId,
  );
  if (activity === undefined) return undefined;
  const install = ownedPipelinePackage(await service.allActivities(), activity);
  if (
    install === undefined ||
    scheduledUserPipelineId(activity) !== caller.pipelineId
  )
    return undefined;
  const lineage = await runLineage(caller.executionId);
  if (lineage === 'nested') return undefined;
  if (lineage === 'unreadable')
    throw new Error(
      'This workflow’s run could not be read to apply its capability package. Run it again.',
    );
  const { resolveInstalledAutomationPackageOverlay } =
    await import('../pipelines/pipeline-package-service');
  return resolveInstalledAutomationPackageOverlay(
    install.holder.id,
    install.required,
  );
}

function shareContentHash(activity: ScheduledActivity): string {
  return hashPipelinePackageYaml(
    JSON.stringify({ name: activity.name, action: activity.action }),
  );
}

export async function repinConvertedPackageInstall(
  native: ScheduledActivity,
  converted: ScheduledActivity,
): Promise<void> {
  if (native.installedFrom?.capabilityPackage === undefined) return;
  try {
    const { projectOwnedChatAutomation } =
      await import('./owned-chat-projection');
    const shown = projectOwnedChatAutomation(converted);
    if (shown.action.type === 'worktree_pipeline') return;
    const expected = shareContentHash(native);
    const next = shareContentHash(shown);
    if (expected === next) return;
    const { repinAutomationCapabilityPackageContent } =
      await import('../pipelines/pipeline-package-service');
    await repinAutomationCapabilityPackageContent(native.id, expected, next);
  } catch {
    logMainProcessWarn('Kept an automation’s package pin; it could not move', {
      operation: 'repin-converted-package-install',
    });
  }
}
