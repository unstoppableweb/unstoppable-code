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
import { ownedPipelineToChatAction } from '@canopy/desktop-shared/lib/chat-automation-conversion';
import {
  scheduleTriggerStop,
  type ScheduleTriggerStop,
} from '@canopy/desktop-shared/lib/schedule-run-event';
import { getTriggerTypes } from '@canopy/execution-engine/types/pipeline';
import type {
  AutomationsListResponse,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  getStoredPipelineBySource,
  withStoredPipelineIndexSnapshot,
} from '../pipelines/pipeline-service';
import type { PipelineLocalMetadata } from '../pipelines/pipeline-local-metadata-store';
import { runAgentAuthor } from '../lib/workflow-assistant-authorship';
import { ownedChatPipelineState, ownedPipelineId } from './owned-pipeline';
import { cachedCloudRecord, projectCloudScheduleStub } from './cloud-schedules';
import {
  isAgentGrantedPipeline,
  isSharedByOtherSchedules,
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
