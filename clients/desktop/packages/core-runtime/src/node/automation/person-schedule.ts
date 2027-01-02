import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { stableStringify } from '@canopy/protocol/plans';
import { isRecord } from '../type-guards';
import type { StoredActivity } from './scheduler';

const digest = (value: unknown): string =>
  createHash('sha256').update(stableStringify(value)).digest('hex');

interface ScheduleContent {
  readonly action?: unknown;
  readonly ifCommand?: unknown;
  readonly schedule?: unknown;
}

export function savedScheduleDigest(
  saved: ScheduleContent | StoredActivity,
): string {
  const { action, ifCommand, schedule } = saved;
  const stored: unknown = JSON.parse(
    JSON.stringify({
      action,
      ifCommand: ifCommand ?? null,
      schedule: schedule ?? null,
    }),
  );
  return digest(stored);
}

export function savedWorkflowDigest(pipeline: object): string {
  const { name: _name, ...content } = pipeline as Readonly<
    Record<string, unknown>
  >;
  void _name;
  return digest(JSON.parse(JSON.stringify(content)));
}

export interface SchedulePersonSave {
  readonly recordedAt: string;
  readonly saved: string;
  readonly workflow?: string;
}

export function schedulePersonSave(
  activity: StoredActivity,
): SchedulePersonSave | 'none' | 'changed' {
  const { personAuthor } = activity;
  if (!isRecord(personAuthor) || activity.agentAuthor !== undefined)
    return 'none';
  const { recordedAt, saved, workflow, starterRecorded } = personAuthor;
  if (
    starterRecorded !== true ||
    typeof recordedAt !== 'string' ||
    !Number.isFinite(Date.parse(recordedAt)) ||
    typeof saved !== 'string' ||
    (workflow !== undefined && typeof workflow !== 'string')
  )
    return 'none';
  if (saved !== savedScheduleDigest(activity)) return 'changed';
  return { recordedAt, saved, ...(workflow !== undefined && { workflow }) };
}

export interface ScheduledChatMessage {
  readonly projectId: string;
  readonly taskId: string;
  readonly chatId: string;
  readonly text: string;
  readonly inputMode: 'typed' | 'voice';
}

const SEND_ACTION = 'builtin/send-agent-message';
const REPLY_ACTION = 'builtin/wait-for-agent-reply';
const STEP_FIELDS: ReadonlySet<string> = new Set(['id', 'uses', 'with']);
const SEND_INPUTS: ReadonlySet<string> = new Set([
  'project_id',
  'task_id',
  'chat_id',
  'text',
  'literal_text',
  'input_mode',
]);
const SCHEDULE_INPUTS: ReadonlySet<string> = new Set([
  'project_id',
  'task_id',
  'chat_id',
  'purpose',
  'input_mode',
]);

const fromInput = (name: string): string => `\${{ inputs.${name} }}`;

const holdsOnly = (value: object, names: ReadonlySet<string>): boolean =>
  Object.keys(value).every((name) => names.has(name));

function chatSteps(
  pipeline: object,
): readonly Readonly<Record<string, unknown>>[] | undefined {
  const jobs: unknown = Reflect.get(pipeline, 'jobs');
  if (!isRecord(jobs)) return undefined;
  const [job, ...others] = Object.values(jobs);
  if (others.length > 0 || !isRecord(job) || !Array.isArray(job.steps))
    return undefined;
  const steps = job.steps.filter(isRecord);
  return steps.length === job.steps.length ? steps : undefined;
}

export function scheduledSendStep(
  pipeline: object,
): { readonly jobId: string; readonly stepId: string } | undefined {
  const jobs: unknown = Reflect.get(pipeline, 'jobs');
  const [jobId, ...others] = isRecord(jobs) ? Object.keys(jobs) : [];
  const stepId = chatSteps(pipeline)?.find(
    ({ uses }) => uses === SEND_ACTION,
  )?.id;
  return jobId !== undefined &&
    others.length === 0 &&
    typeof stepId === 'string'
    ? { jobId, stepId }
    : undefined;
}

export function sendsChatMessage(pipeline: object): boolean {
  const jobs: unknown = Reflect.get(pipeline, 'jobs');
  return (
    isRecord(jobs) &&
    Object.values(jobs).some(
      (job) =>
        isRecord(job) &&
        Array.isArray(job.steps) &&
        job.steps.some(
          (step) =>
            isRecord(step) &&
            typeof step.uses === 'string' &&
            step.uses.trim() === SEND_ACTION,
        ),
    )
  );
}

export function scheduledChatMessage(
  { action }: StoredActivity,
  pipeline: object,
): ScheduledChatMessage | undefined {
  if (!isRecord(action) || action.type !== 'worktree_pipeline')
    return undefined;
  const { inputs } = action;
  const steps = chatSteps(pipeline);
  const [send, reply] = steps ?? [];
  if (
    !isRecord(inputs) ||
    !holdsOnly(inputs, SCHEDULE_INPUTS) ||
    steps?.length !== 2 ||
    !send ||
    !reply ||
    !holdsOnly(send, STEP_FIELDS) ||
    !holdsOnly(reply, STEP_FIELDS) ||
    send.uses !== SEND_ACTION ||
    reply.uses !== REPLY_ACTION ||
    !isRecord(send.with) ||
    !holdsOnly(send.with, SEND_INPUTS)
  )
    return undefined;
  const { text, literal_text: literal, input_mode: mode } = send.with;
  const { project_id: projectId, task_id: taskId, chat_id: chatId } = inputs;
  const inputMode = inputs.input_mode ?? 'typed';
  if (
    ['project_id', 'task_id', 'chat_id'].some(
      (name) => Reflect.get(Object(send.with), name) !== fromInput(name),
    ) ||
    typeof projectId !== 'string' ||
    typeof taskId !== 'string' ||
    typeof chatId !== 'string' ||
    typeof text !== 'string' ||
    text.trim() === '' ||
    String(literal) !== 'true' ||
    (inputMode !== 'typed' && inputMode !== 'voice') ||
    (mode === undefined
      ? inputs.input_mode !== undefined
      : mode !== fromInput('input_mode'))
  )
    return undefined;
  return { projectId, taskId, chatId, text, inputMode };
}

export function isSameScheduledMessage(
  before: StoredActivity,
  after: StoredActivity,
  { projectId, taskId, chatId, text }: ScheduledChatMessage,
): boolean {
  const { action } = before;
  return (
    isRecord(action) &&
    action.type === 'worktree_session_prompt' &&
    action.workspaceId === projectId &&
    action.worktreeId === taskId &&
    action.chatId === chatId &&
    action.prompt === text &&
    before.enabled === after.enabled &&
    isDeepStrictEqual(before.schedule, after.schedule) &&
    (before.ifCommand ?? null) === (after.ifCommand ?? null)
  );
}
