import { createHash } from 'node:crypto';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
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

function savedDigest({ action, ifCommand, schedule }: SavedFacts): string {
  const stored: unknown = JSON.parse(
    JSON.stringify({
      action,
      ifCommand: ifCommand ?? null,
      schedule: schedule ?? null,
    }),
  );
  return createHash('sha256').update(stableStringify(stored)).digest('hex');
}

export function personsWorkflowHash(pipeline: Pipeline): string {
  const { name: _name, ...content } = pipeline;
  void _name;
  return createHash('sha256').update(stableStringify(content)).digest('hex');
}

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
    activity.personAuthor.saved === savedDigest(activity)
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
    saved: savedDigest(activity),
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

function isPersonsOwn(
  trusted: PersonSave,
  { action, installedFrom, agentAuthor, agentScheduledSend }: ScheduledActivity,
): boolean {
  return (
    trusted.personEditor === true &&
    !trusted.agentAuthor &&
    trusted.sharedBotImport === undefined &&
    trusted.sharedBotUpdate !== true &&
    installedFrom === undefined &&
    agentAuthor === undefined &&
    agentScheduledSend === undefined &&
    action.type !== 'pipeline_execution_resume' &&
    !(
      action.type === 'worktree_session_prompt' &&
      action.purpose === 'usage_limit_resume'
    )
  );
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
