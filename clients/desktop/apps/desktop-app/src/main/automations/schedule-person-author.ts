import {
  savedScheduleDigest,
  savedWorkflowDigest,
} from '@canopy/core-runtime/node/automation/person-schedule';
import type {
  AutomationUpdateRequest,
  ScheduledActivity,
  SchedulePersonAuthor,
} from '@canopy/desktop-shared/types';
import type {
  Pipeline,
  PipelineAgentAuthor,
} from '@canopy/execution-engine/types/pipeline';
import { isRecord } from '../lib/type-guards';

interface PersonSave {
  readonly personEditor?: true;
  readonly agentAuthor?: PipelineAgentAuthor | null;
  readonly sharedBotImport?: unknown;
  readonly sharedBotUpdate?: true;
}

type SavedFacts = Pick<ScheduledActivity, 'action' | 'ifCommand'> &
  Partial<Pick<ScheduledActivity, 'schedule'>>;

export const personsWorkflowHash = (pipeline: Pipeline): string =>
  savedWorkflowDigest(pipeline);

export function isSchedulePersonAuthor(
  value: unknown,
): value is SchedulePersonAuthor {
  return (
    isRecord(value) &&
    typeof value.recordedAt === 'string' &&
    value.starterRecorded === true &&
    typeof value.saved === 'string' &&
    (value.workflow === undefined || typeof value.workflow === 'string')
  );
}

export function isPersonSavedSchedule(
  activity: SavedFacts &
    Pick<ScheduledActivity, 'agentAuthor' | 'personAuthor'>,
): boolean {
  return (
    activity.agentAuthor === undefined &&
    isSchedulePersonAuthor(activity.personAuthor) &&
    activity.personAuthor.saved === savedScheduleDigest(activity)
  );
}

function recordPerson(
  activity: ScheduledActivity,
  recordedAt: string,
  workflow?: string,
): void {
  activity.personAuthor = {
    recordedAt,
    starterRecorded: true,
    saved: savedScheduleDigest(activity),
    ...(workflow !== undefined && { workflow }),
  };
}

function keptWorkflow(
  before: ScheduledActivity,
  { action }: ScheduledActivity,
): string | undefined {
  return action.type === 'worktree_pipeline' &&
    before.action.type === 'worktree_pipeline' &&
    action.pipelineId === before.action.pipelineId &&
    isPersonSavedSchedule(before)
    ? before.personAuthor?.workflow
    : undefined;
}

function isPersonsSave(
  trusted: PersonSave,
  { action, installedFrom, agentScheduledSend }: ScheduledActivity,
): boolean {
  return (
    trusted.personEditor === true &&
    !trusted.agentAuthor &&
    trusted.sharedBotImport === undefined &&
    trusted.sharedBotUpdate !== true &&
    installedFrom === undefined &&
    agentScheduledSend === undefined &&
    action.type !== 'pipeline_execution_resume' &&
    !(
      action.type === 'worktree_session_prompt' &&
      action.purpose === 'usage_limit_resume'
    )
  );
}

const isPersonsOwn = (
  trusted: PersonSave,
  activity: ScheduledActivity,
): boolean =>
  activity.agentAuthor === undefined && isPersonsSave(trusted, activity);

export const hasCurrentPersonSave = (activity: ScheduledActivity): boolean =>
  isSchedulePersonAuthor(activity.personSave) &&
  activity.personSave.saved === savedScheduleDigest(activity);

export type SavedWorkflow = { readonly hash: string } | 'none' | 'unread';

function recordPersonSave(
  activity: ScheduledActivity,
  recordedAt: string,
  workflow: SavedWorkflow,
): void {
  if (workflow === 'unread') delete activity.personSave;
  else
    activity.personSave = {
      recordedAt,
      starterRecorded: true,
      saved: savedScheduleDigest(activity),
      ...(workflow !== 'none' && { workflow: workflow.hash }),
    };
}

export function notePersonSave(
  before: ScheduledActivity,
  activity: ScheduledActivity,
  request: AutomationUpdateRequest,
  trusted: PersonSave,
  {
    byAgent,
    workflow,
  }: { readonly byAgent: boolean; readonly workflow: SavedWorkflow },
): void {
  const { personSave } = before;
  if (
    byAgent ||
    trusted.sharedBotImport !== undefined ||
    trusted.sharedBotUpdate === true ||
    activity.installedFrom !== undefined
  )
    delete activity.personSave;
  else if (trusted.personEditor && request.action !== undefined) {
    if (isPersonsSave(trusted, activity))
      recordPersonSave(activity, activity.updatedAt, workflow);
    else delete activity.personSave;
  } else if (trusted.personEditor && personSave && hasCurrentPersonSave(before))
    activity.personSave = {
      ...personSave,
      saved: savedScheduleDigest(activity),
    };
  else if (!hasCurrentPersonSave(activity)) delete activity.personSave;
}

export function carryPersonSave(
  before: ScheduledActivity,
  converted: ScheduledActivity,
  workflowHash: string | undefined,
): void {
  if (
    before.action.type !== 'worktree_pipeline' &&
    before.personSave &&
    hasCurrentPersonSave(before)
  )
    recordPersonSave(
      converted,
      before.personSave.recordedAt,
      workflowHash === undefined ? 'unread' : { hash: workflowHash },
    );
  else delete converted.personSave;
}

export function notePersonCreatedSave(
  activity: ScheduledActivity,
  trusted: PersonSave,
  workflow: SavedWorkflow,
): void {
  if (isPersonsOwn(trusted, activity))
    recordPersonSave(activity, activity.updatedAt, workflow);
}

export function notePersonCreated(
  activity: ScheduledActivity,
  trusted: PersonSave,
): void {
  if (isPersonsOwn(trusted, activity))
    recordPerson(activity, activity.updatedAt);
}

export function notePersonUpdated(
  before: ScheduledActivity,
  activity: ScheduledActivity,
  request: Pick<AutomationUpdateRequest, 'action'>,
  trusted: PersonSave,
  savedWorkflow?: string,
): void {
  if (
    isPersonsOwn(trusted, activity) &&
    (request.action !== undefined || isPersonSavedSchedule(before))
  )
    recordPerson(
      activity,
      activity.updatedAt,
      savedWorkflow ?? keptWorkflow(before, activity),
    );
  else if (!isPersonSavedSchedule(activity)) delete activity.personAuthor;
}

export function carryPersonAuthor(
  before: ScheduledActivity,
  converted: ScheduledActivity,
  savedWorkflow?: string,
): void {
  if (isPersonSavedSchedule(before) && before.personAuthor)
    recordPerson(converted, before.personAuthor.recordedAt, savedWorkflow);
  else delete converted.personAuthor;
}
