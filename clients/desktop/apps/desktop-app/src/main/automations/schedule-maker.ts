import { createHash } from 'node:crypto';
import { savedScheduleDigest } from '@canopy/core-runtime/node/automation/person-schedule';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import type {
  ChatSendMessageRequest,
  ScheduledActivity,
} from '@canopy/desktop-shared/types';
import {
  normalizeWorkflowProvenanceLog,
  type WorkflowChange,
} from '@canopy/protocol/pipelines';
import { sendingAutomationId } from '../canopy-runtime/agent-chat-send-attempt';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  hasCurrentPersonSave,
  isPersonSavedSchedule,
} from './schedule-person-author';

const KEEPS_CONTENT: ReadonlySet<WorkflowChange> = new Set<WorkflowChange>([
  'renamed',
  'schedule_switched_on',
  'schedule_switched_off',
]);

export type MadeSchedule = Pick<
  ScheduledActivity,
  'action' | 'agentAuthor' | 'agentScheduledSend' | 'ifCommand' | 'personAuthor'
> &
  Partial<
    Pick<
      ScheduledActivity,
      | 'schedule'
      | 'workflowProvenance'
      | 'installedFrom'
      | 'sharedBotImport'
      | 'sharedBotImportUnread'
    >
  >;

function isLoggedByPerson(schedule: MadeSchedule): boolean {
  if (
    schedule.personAuthor !== undefined ||
    schedule.agentAuthor !== undefined ||
    schedule.agentScheduledSend !== undefined ||
    schedule.installedFrom !== undefined ||
    schedule.sharedBotImport !== undefined ||
    schedule.sharedBotImportUnread !== undefined
  )
    return false;
  const log = normalizeWorkflowProvenanceLog(schedule.workflowProvenance);
  if (!log || log.dropped) return false;
  const changes = log.events.filter(
    ({ change, actor }) =>
      !KEEPS_CONTENT.has(change) && actor.kind !== 'system',
  );
  return (
    changes[0]?.change === 'created' &&
    changes.every(
      ({ actor, via }) => actor.kind === 'person' && via === 'desktop',
    ) &&
    log.events.every(
      ({ actor }) => actor.kind === 'person' || actor.kind === 'system',
    )
  );
}

export function isPersonsSchedule(schedule: MadeSchedule): boolean {
  const { action } = schedule;
  return (
    isPersonSavedSchedule(schedule) ||
    (isLoggedByPerson(schedule) &&
      action.type !== 'pipeline_execution_resume' &&
      !(
        action.type === 'worktree_session_prompt' &&
        action.purpose === 'usage_limit_resume'
      ))
  );
}

export function onlyPersonWrote(value: unknown): boolean {
  const log = normalizeWorkflowProvenanceLog(value);
  return (
    log !== undefined &&
    !log.dropped &&
    log.events.length > 0 &&
    log.events.every(
      ({ actor, via }) =>
        via === 'desktop' &&
        (actor.kind === 'person' ||
          (actor.kind === 'system' && actor.reason === 'conversion')),
    )
  );
}

export type ScheduledWorkflow =
  | {
      readonly hash: string;
      readonly savedByPerson: boolean;
      readonly agentSavedAt?: number;
    }
  | 'none'
  | 'unread';

function isPersonsWorkflow(
  schedule: ScheduledActivity,
  workflow: ScheduledWorkflow,
): boolean {
  if (workflow === 'none') return true;
  if (workflow === 'unread') return false;
  const save = hasCurrentPersonSave(schedule) ? schedule.personSave : undefined;
  if (save?.workflow === workflow.hash) return true;
  if (workflow.agentSavedAt === undefined)
    return workflow.savedByPerson || save === undefined;
  return (
    save === undefined &&
    workflow.agentSavedAt <= Date.parse(schedule.createdAt)
  );
}

export function startsForPerson(
  schedule: ScheduledActivity,
  workflow: ScheduledWorkflow,
): boolean {
  return isPersonsSchedule(schedule) && isPersonsWorkflow(schedule, workflow);
}

export const startProof = (
  schedule: ScheduledActivity,
  executionId: string,
  workflows: Readonly<Record<string, string | null>>,
): string =>
  createHash('sha256')
    .update(
      stableStringify({
        executionId,
        scheduleId: schedule.id,
        saved: savedScheduleDigest(schedule),
        workflows,
      }),
    )
    .digest('hex');

type SentMessage = Pick<
  ChatSendMessageRequest,
  'automationDispatch' | 'agentSenderProvenance'
>;

export const executionOf = ({
  agentSenderProvenance: provenance,
}: SentMessage): string | undefined =>
  provenance?.sender.kind === 'pipeline'
    ? provenance.sender.executionId
    : undefined;

export async function withoutUnseenStartClaim<T extends SentMessage>(
  message: T,
): Promise<T> {
  const { agentSenderProvenance: provenance } = message;
  const scheduleId = sendingAutomationId(message);
  if (
    provenance?.sender.kind !== 'pipeline' ||
    scheduleId === undefined ||
    provenance.botModeOrigins?.length !== 0
  )
    return message;
  try {
    const { getAutomationsService } = await import('./service');
    if (
      await getAutomationsService().claimsNoBotRightly(
        scheduleId,
        executionOf(message),
      )
    )
      return message;
  } catch (error) {
    logMainProcessWarn(
      `[schedule] Couldn't read who made schedule ${scheduleId}, so its message keeps what its run said`,
      error,
    );
    return message;
  }
  const { botModeOrigins: _unproven, ...rest } = provenance;
  void _unproven;
  return { ...message, agentSenderProvenance: rest };
}
