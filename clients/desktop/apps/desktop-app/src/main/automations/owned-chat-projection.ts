/**
 * The renderer's view of automations (CAN-4551, 7b): an automation that owns
 * its pipeline shows as the chat action the pipeline stands for, so the edit
 * form keeps one model, and names the pipeline. Main still runs, shares and
 * reports the stored action; only the automations list and its push are
 * projected.
 *
 * CAN-5782: given every activity, it also marks each record that runs a
 * user workflow as one of its schedules (`workflowSchedule`), and an owner
 * whose pipeline other schedules
 * share is not chat-editable: one record's chat action would regenerate the
 * steps the others run.
 *
 * CAN-6183: a cloud schedule's stub shows the values of its server record,
 * so desktop and web show one schedule.
 *
 * CAN-8150: a workflow schedule also says when its fires on this computer
 * are skipped because of its workflow's triggers (`triggerStop`).
 */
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

/** What a projection reads whatever the context (CAN-7087). */
interface ProjectionBase {
  readonly activity: ScheduledActivity;
  readonly pipeline?: {
    readonly action: PipelineAction;
    readonly scheduled: string | undefined;
    readonly metadata: PipelineLocalMetadata | undefined;
    readonly pipelineId: string | undefined;
    readonly triggerStop: ScheduleTriggerStop | undefined;
    /** Undefined when the owned pipeline can't be read. */
    readonly owned?: {
      readonly chatAction: ReturnType<typeof ownedPipelineToChatAction>;
      readonly agentGranted: boolean;
    };
  };
}

function projectionBase(record: ScheduledActivity): ProjectionBase {
  // CAN-6183: a cloud stub shows its server record's values.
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

/**
 * Why a fire of `activity` on this computer is skipped for its workflow's
 * triggers (CAN-8150), by the rule the fire applies: an agent's schedule
 * needs Manual, and no schedule runs a workflow with neither trigger. Its
 * stored switch is left as the person set it. A cloud schedule is fired by
 * the cloud runner, so it is left out.
 */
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

/**
 * Whose restrictions a run of `activity` keeps now (CAN-8149), as the run
 * resolves them: the pipeline's agent author, else the schedule's unless a
 * person's later save of the pipeline took its runs over. A workflow
 * assistant author is the person's.
 */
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

/**
 * `activities` is every stored activity; without it, nothing is marked a
 * workflow schedule and an owner is never counted as shared.
 */
export function projectOwnedChatAutomation(
  record: ScheduledActivity,
  activities?: readonly ScheduledActivity[],
): ScheduledActivity {
  return finishProjection(projectionBase(record), activities);
}

/**
 * The action an agent's access and policy checks see. A converted chat
 * automation (CAN-4551) is checked as the chat action its owned pipeline
 * stands for, so converting it changes neither.
 */
export function agentPolicyAction(
  activity: ScheduledActivity,
): ScheduledActivity['action'] {
  const projected = projectOwnedChatAutomation(activity);
  // CAN-5782: an owner whose pipeline other schedules share still stands
  // for its chat action, so the session-prompt checks still apply.
  return projected.ownedPipeline?.chatAction ?? projected.action;
}

/**
 * CAN-9953: the settings an agent's update without an action would save back
 * into the workflow `projected` owns. The update reads them the same way
 * (`updateAutomationForAgent`), so a check made on them is a check of what is
 * written: settings given for other content are not kept (CAN-9959). None
 * for a record that owns no workflow it can show as a chat: its stored action
 * is then what stays saved.
 */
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

/** A schedule as it stands, in the fields a change and its Undo compare. */
interface ScheduleState {
  schedule: AutomationTrigger;
  action: AutomationAction;
  enabled?: boolean;
  ifCommand?: string;
}

/**
 * The schedule an agent's change was judged against (CAN-7370's snapshot,
 * kept for CAN-9953's Undo and the write's staleness check now that no card
 * asks).
 */
export interface ScheduleApprovalConfiguration {
  /** The schedule's own fields. */
  details: ScheduleState & { name: string; enabled: boolean } & Record<
      string,
      unknown
    >;
  /** Host-only bindings, compared all the same. */
  binding: {
    action: AutomationAction;
    /** The settings an update without an action would save back. */
    keptSettings: PipelineNativeGrantAuthority | undefined;
  } & Record<string, unknown>;
}

// Compare the material configuration, not the scheduler's cursor, result,
// or timestamps. Give the person the same configuration in the card, but
// keep the host-only authority and grant bindings out of its details.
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
      // The record written is the one the card named.
      id: activity.id,
      // CAN-9953: a routine installed, shared or made remote meanwhile is
      // no longer the one the card or the Always allow rule saw.
      markers: BOT_ROUTINE_EXTRA_KEYS.filter(
        (key) => activity[key] !== undefined,
      ),
      action: activity.action,
      // CAN-9953: what the write saves back, not what the workflow shows.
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

// Saved worktree references resolve first: a write that only rewrote a legacy
// worktree name to its UUID leaves the approved schedule as it was.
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

/**
 * Projects like {@link projectOwnedChatAutomation}, reading each record's
 * pipeline once however many contexts it is projected against (CAN-7087).
 * It caches what it read, so use one only within a single synchronous pass.
 */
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

/** Runs one projection pass; its pipeline lookups share one index read. */
export function withOwnedChatProjectionPass<T>(run: () => T): T {
  return withStoredPipelineIndexSnapshot(run);
}

/** `activities` defaults to the snapshot's own. */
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
