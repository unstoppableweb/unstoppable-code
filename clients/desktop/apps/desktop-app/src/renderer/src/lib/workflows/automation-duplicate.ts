import type {
  AutomationCreateRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';

export function canDuplicateAutomation(activity: ScheduledActivity): boolean {
  if (activity.action.type === 'pipeline_execution_resume') return false;
  if (activity.installedFrom?.capabilityPackage !== undefined) return false;
  return activity.ownedPipeline?.chatEditable !== false;
}

export function automationDuplicateRequest(
  activity: ScheduledActivity,
): AutomationCreateRequest {
  const action = { ...activity.action };
  if (action.type === 'worktree_session_prompt')
    delete action.usageResumeArmedBy;
  return {
    name: `${activity.name} (Copy)`,
    schedule: activity.schedule,
    action,
    enabled: false,
    ...(activity.ifCommand !== undefined
      ? { ifCommand: activity.ifCommand }
      : {}),
    ...(activity.dependencies !== undefined
      ? { dependencies: activity.dependencies }
      : {}),
    ...(activity.targetRequirement !== undefined &&
    activity.targetRequirementCleared !== true
      ? { targetRequirement: activity.targetRequirement }
      : {}),
  };
}
