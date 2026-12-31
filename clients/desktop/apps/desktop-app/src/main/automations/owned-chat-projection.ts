import { BOT_ROUTINE_EXTRA_KEYS } from '@canopy/desktop-shared/lib/bot-always-allow';
import { ownedPipelineToChatAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import {
  scheduleTriggerStop,
  type ScheduleTriggerStop,
} from '@canopy/desktop-shared/lib/schedule-run-event';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import type {
  AutomationAction,
  AutomationsListResponse,
  AutomationTrigger,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  getStoredPipelineBySource,
  withStoredPipelineIndexSnapshot,
} from '../pipelines/pipeline-service';
import type {
  PipelineLocalMetadata,
  PipelineNativeGrantAuthority,
} from '../pipelines/pipeline-local-metadata-store';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { ownedChatPipelineState, ownedPipelineId } from './owned-pipeline';
import { ownedPipelineAuthority } from './chat-automation-native-grant';
import { cachedCloudRecord, projectCloudScheduleStub } from './cloud-schedules';
import {
  isAgentGrantedPipeline,
  isSharedByOtherSchedules,
  ownedPipelineFacts,
  scheduleRunAgentAuthor,
  scheduledUserPipelineId,
  userPipelineMetadata,
} from './workflow-schedules';

type PipelineAction = Extract<
  ScheduledActivity['action'],
  { type: 'worktree_pipeline' }
>;

interface ProjectionBase {
  readonly activity: ScheduledActivity;
  readonly pipeline?: {
    readonly action: PipelineAction;
    readonly scheduled: string | undefined;
    readonly metadata: PipelineLocalMetadata | undefined;
    readonly pipelineId: string | undefined;
    readonly triggerStop: ScheduleTriggerStop | undefined;
    readonly owned?: {
      readonly chatAction: ReturnType<typeof ownedPipelineToChatAction>;
      readonly agentGranted: boolean;
    };
  };
}

function projectionBase(record: ScheduledActivity): ProjectionBase {
  const activity = projectCloudScheduleStub(record, cachedCloudRecord(record));
  const { action } = activity;
  if (action.type !== 'worktree_pipeline') return { activity };
  const scheduled = scheduledUserPipelineId(activity);
  const metadata =
    scheduled === undefined ? undefined : userPipelineMetadata(scheduled);
  const pipelineId = ownedPipelineId(activity);
  const triggerStop =
    scheduled === undefined
      ? undefined
      : scheduledTriggerStop(activity, scheduled);
  const pipeline = { action, scheduled, metadata, pipelineId, triggerStop };
  if (pipelineId === undefined) return { activity, pipeline };
  const stored = getStoredPipelineBySource('user', pipelineId);
  if (!stored.success || !stored.data) return { activity, pipeline };
  const chatAction = ownedPipelineToChatAction(
    stored.data.content,
    action.inputs ?? {},
    isCoworkWorkspace,
    ownedChatPipelineState(action, pipelineId),
  );
  const agentGranted =
    metadata !== undefined && isAgentGrantedPipeline(metadata);
  return {
    activity,
    pipeline: { ...pipeline, owned: { chatAction, agentGranted } },
  };
}

function scheduledTriggerStop(
  activity: ScheduledActivity,
  pipelineId: string,
): ScheduleTriggerStop | undefined {
  if (activity.executionLocation === 'cloud') return undefined;
  const stored = getStoredPipelineBySource('user', pipelineId);
  if (!stored.success || !stored.data) return undefined;
  return scheduleTriggerStop(
    getTriggerTypes(stored.data.content.on),
    activity.agentAuthor !== undefined,
  );
}

function scheduleAgentOrigin(
  activity: ScheduledActivity,
  metadata: PipelineLocalMetadata,
): { agentOrigin: boolean; agentOriginScope?: 'workflow' | 'schedule' } {
  if (runAgentAuthor(metadata.agentAuthor) !== undefined)
    return { agentOrigin: true, agentOriginScope: 'workflow' };
  return scheduleRunAgentAuthor(activity) === undefined
    ? { agentOrigin: false }
    : { agentOrigin: true, agentOriginScope: 'schedule' };
}

function finishProjection(
  { activity, pipeline }: ProjectionBase,
  activities: readonly ScheduledActivity[] | undefined,
): ScheduledActivity {
  if (pipeline === undefined) return activity;
  const { action, scheduled, metadata, pipelineId, owned, triggerStop } =
    pipeline;
  const schedule =
    activities !== undefined &&
    scheduled !== undefined &&
    metadata !== undefined
      ? {
          workflowSchedule: {
            pipelineId: scheduled,
            owner: pipelineId !== undefined,
            ...scheduleAgentOrigin(activity, metadata),
            ...(triggerStop !== undefined ? { triggerStop } : {}),
          },
        }
      : {};
  if (pipelineId === undefined || owned === undefined)
    return { ...activity, ...schedule };
  const { chatAction, agentGranted } = owned;
  const shared =
    activities !== undefined &&
    isSharedByOtherSchedules(activities, activity, pipelineId);
  return chatAction && !shared
    ? {
        ...activity,
        ...schedule,
        action: chatAction,
        ownedPipeline: {
          pipelineId,
          chatEditable: true,
          storedAction: action,
          chatAction,
          agentGranted,
        },
      }
    : {
        ...activity,
        ...schedule,
        ownedPipeline: {
          pipelineId,
          chatEditable: false,
          storedAction: action,
          ...(chatAction ? { chatAction } : {}),
          agentGranted,
        },
      };
}

export function projectOwnedChatAutomation(
  record: ScheduledActivity,
  activities?: readonly ScheduledActivity[],
): ScheduledActivity {
  return finishProjection(projectionBase(record), activities);
}

export function agentPolicyAction(
  activity: ScheduledActivity,
): ScheduledActivity['action'] {
  const projected = projectOwnedChatAutomation(activity);
  return projected.ownedPipeline?.chatAction ?? projected.action;
}

export function keptRoutineSettings(
  projected: ScheduledActivity,
): PipelineNativeGrantAuthority | undefined {
  const owned = projected.ownedPipeline;
  if (!owned?.chatAction) return undefined;
  const stored = getStoredPipelineBySource('user', owned.pipelineId);
  return stored.success && stored.data
    ? ownedPipelineAuthority(
        projected.id,
        ownedPipelineFacts(owned.pipelineId, stored.data.content),
        owned.chatAction,
      )
    : undefined;
}

interface ScheduleState {
  schedule: AutomationTrigger;
  action: AutomationAction;
  enabled?: boolean;
  ifCommand?: string;
}

export interface ScheduleApprovalConfiguration {
  details: ScheduleState & { name: string; enabled: boolean } & Record<
      string,
      unknown
    >;
  binding: {
    action: AutomationAction;
    keptSettings: PipelineNativeGrantAuthority | undefined;
  } & Record<string, unknown>;
}

export function scheduleApprovalConfiguration(
  activity: ScheduledActivity,
): ScheduleApprovalConfiguration {
  const shown = projectOwnedChatAutomation(activity);
  const republish = activity.artifactRepublish;
  const installed = activity.installedFrom;
  return {
    details: {
      name: shown.name,
      enabled: shown.enabled,
      schedule: shown.schedule,
      action: shown.ownedPipeline?.chatAction ?? shown.action,
      ifCommand: activity.ifCommand,
      dependencies: activity.dependencies,
      targetRequirement: activity.targetRequirementCleared
        ? null
        : activity.targetRequirement,
      executionLocation: activity.executionLocation,
      artifactRepublish: republish && { artifactId: republish.artifactId },
    },
    binding: {
      id: activity.id,
      markers: BOT_ROUTINE_EXTRA_KEYS.filter(
        (key) => activity[key] !== undefined,
      ),
      action: activity.action,
      keptSettings: keptRoutineSettings(shown),
      executionContext: activity.executionContext,
      cloudSchedule: activity.cloudSchedule,
      targetRequirement: activity.targetRequirement,
      publicInstallContext: activity.publicInstallContext,
      agentAuthor: activity.agentAuthor,
      agentScheduledSend: activity.agentScheduledSend,
      source: installed && {
        remoteId: installed.remoteId,
        contentHash: installed.contentHash,
        sourceKind: installed.sourceKind,
        bundledPipelineLocalId: installed.bundledPipelineLocalId,
        bundledPipelineContentHash: installed.bundledPipelineContentHash,
        pipelineDependencies: installed.pipelineDependencies,
        capabilityPackage: installed.capabilityPackage,
        approvedRunCondition: installed.approvedRunCondition,
      },
      artifactGrant: republish && {
        accountId: republish.accountId,
        grantId: republish.grantId,
        workflowContentHash: republish.workflowContentHash,
      },
    },
  };
}

export function withResolvedWorktreeReferences(
  configuration: ScheduleApprovalConfiguration,
  resolve: (action: AutomationAction) => AutomationAction,
): ScheduleApprovalConfiguration {
  return {
    details: {
      ...configuration.details,
      action: resolve(configuration.details.action),
    },
    binding: {
      ...configuration.binding,
      action: resolve(configuration.binding.action),
    },
  };
}

export type OwnedChatProjector = (
  record: ScheduledActivity,
  activities?: readonly ScheduledActivity[],
) => ScheduledActivity;

export function ownedChatProjector(): OwnedChatProjector {
  const bases = new Map<ScheduledActivity, ProjectionBase>();
  return (record, activities) => {
    let base = bases.get(record);
    if (base === undefined) {
      base = projectionBase(record);
      bases.set(record, base);
    }
    return finishProjection(base, activities);
  };
}

export function withOwnedChatProjectionPass<T>(run: () => T): T {
  return withStoredPipelineIndexSnapshot(run);
}

export function projectOwnedChatAutomations(
  snapshot: AutomationsListResponse,
  activities: readonly ScheduledActivity[] = snapshot.activities,
  project: OwnedChatProjector = projectOwnedChatAutomation,
): AutomationsListResponse {
  return withOwnedChatProjectionPass(() => ({
    ...snapshot,
    activities: snapshot.activities.map((activity) =>
      project(activity, activities),
    ),
  }));
}
