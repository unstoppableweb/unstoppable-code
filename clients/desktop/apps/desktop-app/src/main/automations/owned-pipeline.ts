import type { OwnedChatPipelineState } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import { loadPipelinePluginCollectionPreferences } from '@canopy/execution-engine/node/pipelines/plugin-collection-store';
import type {
  AutomationAction,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type { PipelinePreferenceLocator } from '@canopy/execution-engine/types/pipeline';
import { sharedWorkflowInputKinds } from '@canopy/desktop-shared/lib/shared-workflow-inputs';
import { logMainProcessError } from '../lib/main-process-logging';
import {
  readPipelineLocalMetadata,
  readUserPipelineMetadata,
  readUserPipelineMetadataEntries,
  type PipelineLocalMetadata,
} from '../pipelines/pipeline-local-metadata-store';
import { getStoredPipelineBySource } from '../pipelines/pipeline-service';

export function ownedPipelineId(
  activity: Pick<ScheduledActivity, 'id' | 'action'>,
  metadata?: PipelineLocalMetadata,
): string | undefined {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline' || action.pipelineSource !== 'user')
    return undefined;
  const { ownerAutomationId } =
    metadata ??
    readPipelineLocalMetadata({
      type: 'stored',
      source: 'user',
      value: action.pipelineId,
    });
  return ownerAutomationId === activity.id ? action.pipelineId : undefined;
}

export function ownedChatPipelineState(
  action: Extract<AutomationAction, { type: 'worktree_pipeline' }>,
  pipelineId: string,
): OwnedChatPipelineState {
  const locator: PipelinePreferenceLocator = {
    type: 'stored',
    source: 'user',
    value: pipelineId,
  };
  const { chatPluginDefaults } = readPipelineLocalMetadata(locator);
  return {
    ...(action.modelAliasPreferences !== undefined
      ? { modelAliasPreferences: action.modelAliasPreferences }
      : {}),
    pluginCollectionPreferences:
      action.pluginCollectionPreferences ??
      loadPipelinePluginCollectionPreferences(locator),
    ...(chatPluginDefaults !== undefined
      ? { pluginDefaults: chatPluginDefaults }
      : {}),
  };
}

export function ownsOrchestratorPromptPipeline(
  activity: Pick<ScheduledActivity, 'id' | 'action'> &
    Partial<Pick<ScheduledActivity, 'installedFrom'>>,
  metadata?: PipelineLocalMetadata,
): boolean {
  const { action } = activity;
  if (
    action.type !== 'worktree_pipeline' ||
    action.inputs?.bot_id === undefined ||
    action.inputs.chat_id !== undefined
  )
    return false;
  const pipelineId = ownedPipelineId(activity, metadata);
  if (pipelineId === undefined) return false;
  if (activity.installedFrom?.bundledPipelineLocalId !== pipelineId)
    return true;
  const rawPipeline = getStoredPipelineBySource('user', pipelineId).data
    ?.rawContent;
  return (
    rawPipeline === undefined ||
    sharedWorkflowInputKinds(rawPipeline, ['bot_id']).bot_id?.kind ===
      'orchestrator'
  );
}

export async function deleteOwnedPipeline(
  activity: Pick<ScheduledActivity, 'id' | 'action'>,
  expectedRevision: number | null = null,
): Promise<void> {
  const { action } = activity;
  if (action.type !== 'worktree_pipeline' || action.pipelineSource !== 'user')
    return;
  const metadata = await readUserPipelineMetadata(
    action.pipelineId,
    'ownership',
  );
  if (!metadata) {
    logMainProcessError(
      'Failed to read the deleted automation’s workflow owner',
      {
        operation: 'delete-owned-pipeline',
      },
    );
    return;
  }
  if (metadata.ownerAutomationId !== activity.id) return;
  const pipelineId = action.pipelineId;
  const [{ getAutomationsService }, schedules] = await Promise.all([
    import('./service'),
    import('./workflow-schedules'),
  ]);
  const activities = await getAutomationsService().allActivities();
  if (schedules.isSharedByOtherSchedules(activities, activity, pipelineId)) {
    if (!(await schedules.releaseOwnedPipeline(activity, pipelineId)))
      logMainProcessError('Failed to keep a shared workflow', {
        operation: 'release-owned-pipeline',
      });
    return;
  }
  const [{ deleteUserPipeline }, { AUTOMATION_PIPELINE_CALLER }] =
    await Promise.all([
      import('../canopy-runtime/pipeline-definition-dispatch'),
      import('./chat-automation-conversion'),
    ]);
  const deleted = await deleteUserPipeline(
    pipelineId,
    expectedRevision,
    AUTOMATION_PIPELINE_CALLER,
  );
  if (!deleted.success)
    logMainProcessError('Failed to delete an automation’s own workflow', {
      operation: 'delete-owned-pipeline',
    });
}

export async function automationOwnedPipelineIds(): Promise<
  ReadonlySet<string>
> {
  const { getAutomationsService } = await import('./service');
  const { activities } = await getAutomationsService().list();
  const candidates = activities.flatMap(({ id, action }) =>
    action.type === 'worktree_pipeline' && action.pipelineSource === 'user'
      ? [{ id, pipelineId: action.pipelineId }]
      : [],
  );
  const entries = await readUserPipelineMetadataEntries(
    candidates.map(({ pipelineId }) => pipelineId),
    'ownership',
  );
  if (!entries) throw new Error('Workflow owners are unreadable.');
  return new Set(
    candidates.flatMap(({ id, pipelineId }) =>
      entries.get(pipelineId)?.ownerAutomationId === id ? [pipelineId] : [],
    ),
  );
}

export async function agentHiddenOwnedPipelineIds(
  pipelineIds: readonly string[],
  caller: { projectId: string; worktreeId: string },
): Promise<ReadonlySet<string>> {
  const entries = await readUserPipelineMetadataEntries(
    pipelineIds,
    'ownership',
  );
  if (!entries) return new Set(pipelineIds);
  const metadataOf = (pipelineId: string): PipelineLocalMetadata =>
    entries.get(pipelineId) ?? {};
  const flagged = pipelineIds.filter(
    (pipelineId) => metadataOf(pipelineId).agentHidden === true,
  );
  const marked = new Set(
    pipelineIds.filter(
      (pipelineId) =>
        !flagged.includes(pipelineId) &&
        metadataOf(pipelineId).ownerAutomationId !== undefined,
    ),
  );
  if (marked.size === 0 && flagged.length === 0) return new Set();
  const advisorOwned: string[] = [];
  if (marked.size > 0) {
    const [
      { getAutomationsService },
      { projectOwnedChatAutomation, withOwnedChatProjectionPass },
    ] = await Promise.all([
      import('./service'),
      import('./owned-chat-projection'),
    ]);
    const activities = await getAutomationsService().allActivities();
    withOwnedChatProjectionPass(() => {
      for (const activity of activities) {
        if (activity.action.type !== 'worktree_pipeline') continue;
        const pipelineId = ownedPipelineId(
          activity,
          metadataOf(activity.action.pipelineId),
        );
        if (pipelineId === undefined || !marked.delete(pipelineId)) continue;
        if (
          ownsOrchestratorPromptPipeline(activity, metadataOf(pipelineId)) ||
          projectOwnedChatAutomation(activity).action.type ===
            'app_advisor_prompt'
        )
          advisorOwned.push(pipelineId);
      }
    });
  }
  const hidden = [...flagged, ...advisorOwned, ...marked];
  if (hidden.length === 0) return new Set();
  const { decideAppAdvisorAccessForCaller } =
    await import('../lib/app-advisor-project-agent-access');
  return (await decideAppAdvisorAccessForCaller(caller)).allowed
    ? new Set()
    : new Set(hidden);
}

export async function isOwnedPipelineHiddenFromAgent(
  pipelineId: string,
  caller: { projectId: string; worktreeId: string },
): Promise<boolean> {
  return (await agentHiddenOwnedPipelineIds([pipelineId], caller)).has(
    pipelineId,
  );
}
