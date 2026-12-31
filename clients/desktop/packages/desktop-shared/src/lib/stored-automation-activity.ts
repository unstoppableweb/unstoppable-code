import { AGENT_MODEL_PREFIX } from '@canopy/protocol/agents';
import type { ScheduledActivity } from '../types';

export function storedAutomationActivity(
  activity: ScheduledActivity,
): ScheduledActivity {
  const { ownedPipeline, ...stored } = activity;
  return ownedPipeline
    ? { ...stored, action: ownedPipeline.storedAction }
    : activity;
}

export function workflowScheduleDiscardSnapshot(activity: ScheduledActivity): {
  id: string;
  updatedAt: string;
  enabled: boolean;
  executionLocation: string;
  cloudScheduleId: string | null;
  cloudRevision: number | null;
  inputs: Readonly<Record<string, string>>;
} {
  const { action } = storedAutomationActivity(activity);
  return {
    id: activity.id,
    updatedAt: activity.updatedAt,
    enabled: activity.enabled,
    executionLocation: activity.executionLocation ?? 'local',
    cloudScheduleId: activity.cloudSchedule?.scheduleId ?? null,
    cloudRevision: activity.cloudRecord?.revision ?? null,
    inputs: action.type === 'worktree_pipeline' ? (action.inputs ?? {}) : {},
  };
}

export function sharedAutomationActivity(
  activity: ScheduledActivity,
): ScheduledActivity {
  const { ownedPipeline, ...shown } = activity;
  return ownedPipeline?.chatEditable === true &&
    activity.installedFrom?.bundledPipelineLocalId !==
      ownedPipeline.pipelineId &&
    (activity.installedFrom?.capabilityPackage !== undefined ||
      ('model' in activity.action &&
        activity.action.model?.startsWith(AGENT_MODEL_PREFIX) === true))
    ? shown
    : storedAutomationActivity(activity);
}

export function installedPackageWorkflowActivity(
  activity: ScheduledActivity,
): ScheduledActivity | null {
  if (
    activity.ownedPipeline?.chatEditable !== true ||
    activity.installedFrom?.capabilityPackage === undefined ||
    ('model' in activity.action &&
      activity.action.model?.startsWith(AGENT_MODEL_PREFIX) === true)
  )
    return null;
  const stored = storedAutomationActivity(activity);
  return stored.action.type === 'worktree_pipeline' &&
    stored.action.pipelineSource === 'user'
    ? stored
    : null;
}
