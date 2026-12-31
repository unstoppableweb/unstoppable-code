import { createHash } from 'node:crypto';
import type { BotAction, ProjectAction } from '@canopy/agent-actions';
import type {
  AcceptedInputReceipt,
  AgentSendRefusalCode,
  CreatedTaskChatReceipt,
} from '@canopy/desktop-shared/lib/chat-send-actions';
import {
  STANDALONE_CHAT_PROJECT_ID,
  type AgentProviderType,
  type AutomationAction,
  type AutomationFailureReason,
  type ChatSendMessageRequest,
  type ProjectOwnerContext,
  type ScheduledActivity,
} from '@canopy/desktop-shared/types';
import type {
  PipelineAgentAuthor,
  PipelineTurnOrigin,
} from '@canopy/execution-engine/types/pipeline';
import type { ModelHarness } from '@canopy/execution-engine/types/model-harnesses';
import type {
  AgentSendFixedIds,
  TrustedSendCaller,
} from '../agent-messaging/send-orchestration';
import type { PipelineProjectBotOptions } from '../agent-actions/desktop-project-bot-port';
import { backgroundExecutionContextEnabled } from '../services/background-execution-context';
import { pipelineHostCallerOwner } from '../pipelines/pipeline-owner-policy';
import { resolveProjectSavedOwner } from '../lib/project-owner';
import {
  authorBotModeOrigins,
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isPersonSavedSchedule } from './schedule-person-author';
import { scheduleRunAgentAuthor } from './workflow-schedules';

type AutomationSendCaller = Extract<TrustedSendCaller, { kind: 'pipeline' }>;

export const AUTOMATION_OWNER_MISMATCH_MESSAGE =
  'This workflow can no longer reach that chat. Edit this workflow and pick another destination.';

export class AutomationRunFailure extends Error {
  constructor(
    message: string,
    readonly reason: AutomationFailureReason,
  ) {
    super(message);
    this.name = 'AutomationRunFailure';
  }
}

export const AUTOMATION_WORK_ENTRY_UNAVAILABLE_MESSAGE =
  'The selected work entry is no longer available. Choose another work entry and try again.';

export const AUTOMATION_SEND_REFUSED_MESSAGE =
  'The workflow could not send its message.';

export interface AgentRunNow {
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly starterRecorded?: true;
  readonly turnOrigin?: PipelineTurnOrigin;
}

function provesNoBot(
  agent: Pick<AgentRunNow, 'botModeOrigins' | 'starterRecorded'> | undefined,
): boolean {
  return agent?.botModeOrigins !== undefined && agent.starterRecorded === true;
}

type RunBotRecord = Pick<
  ChatSendMessageRequest,
  'botModeOrigins' | 'botModeOriginsUnrecorded'
>;

export function agentRunBotRecord(
  author: PipelineAgentAuthor | undefined,
  agentRunNow?: AgentRunNow,
): RunBotRecord {
  const botModeOrigins = unionStoredBotModeOrigins(
    authorBotModeOrigins(author),
    agentRunNow?.botModeOrigins,
  );
  if (botModeOrigins === undefined) return {};
  const checked =
    provesNoBot(author) &&
    (agentRunNow === undefined || provesNoBot(agentRunNow));
  return checked || botModeOrigins.length > 0
    ? { botModeOrigins }
    : { botModeOriginsUnrecorded: true };
}

type ScheduleAuthorFacts = Pick<
  ScheduledActivity,
  'action' | 'agentAuthor' | 'agentScheduledSend' | 'ifCommand' | 'personAuthor'
> &
  Partial<Pick<ScheduledActivity, 'schedule'>>;

export function isScheduleStarterProven(
  activity: ScheduleAuthorFacts,
  agentRunNow?: AgentRunNow,
): boolean {
  const author = scheduleRunAgentAuthor(activity);
  return (
    (author === undefined
      ? isPersonSavedSchedule(activity)
      : provesNoBot(author)) &&
    (agentRunNow === undefined || provesNoBot(agentRunNow))
  );
}

export function scheduleRunBotRecord(
  activity: ScheduleAuthorFacts,
  agentRunNow?: AgentRunNow,
): RunBotRecord {
  const record = agentRunBotRecord(
    scheduleRunAgentAuthor(activity),
    agentRunNow,
  );
  if (record.botModeOrigins !== undefined) return record;
  if (isScheduleStarterProven(activity, agentRunNow))
    return { botModeOrigins: [] };
  return Object.keys(record).length === 0 &&
    agentRunNow &&
    activity.agentScheduledSend
    ? { botModeOriginsUnrecorded: true }
    : record;
}

export async function automationSendCaller(
  activity: ScheduleAuthorFacts &
    Pick<ScheduledActivity, 'id' | 'name' | 'executionContext'>,
  target: { projectId: string; worktreeId?: string },
  agentRunNow?: AgentRunNow,
): Promise<AutomationSendCaller> {
  return {
    kind: 'pipeline',
    source: {
      kind: 'automation',
      automationId: activity.id,
      automationName: activity.name,
      owner: await automationSendOwner(activity.executionContext, target),
      botModeOrigins: scheduleRunBotRecord(activity, agentRunNow)
        .botModeOrigins,
    },
  };
}

async function automationSendOwner(
  executionContext: string | undefined,
  target: { projectId: string; worktreeId?: string },
): Promise<ProjectOwnerContext> {
  const bound = backgroundExecutionContextEnabled()
    ? executionContext
    : undefined;
  const owner =
    bound !== undefined
      ? pipelineHostCallerOwner(bound)
      : await resolveProjectSavedOwner(target);
  if (owner.kind === 'unknown')
    throw new Error(AUTOMATION_OWNER_MISMATCH_MESSAGE);
  return owner.kind === 'none' ? { kind: 'personal' } : owner;
}

const AUTOMATION_SEND_NAMESPACE = Buffer.from(
  '6f1d8a52c3b94e07a5d2e4b19c7f3a60',
  'hex',
);

function automationSendUuid(name: string): string {
  const bytes = createHash('sha1')
    .update(AUTOMATION_SEND_NAMESPACE)
    .update(name, 'utf8')
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function automationSendIds(
  runId: string,
  kind: 'session' | 'create',
  harness: ModelHarness | AgentProviderType | undefined,
): AgentSendFixedIds &
  Required<Pick<AgentSendFixedIds, 'tabId' | 'createTabCommandId'>> & {
    taskId: string;
  } {
  const id = (purpose: string): string =>
    automationSendUuid(`${runId}\n${kind}\n${purpose}`);
  return {
    commandId: id('command'),
    userMessageId:
      kind === 'session'
        ? harness === 'opencode'
          ? runId
          : `automation-${runId}`
        : id('message'),
    tabId: id('tab'),
    createTabCommandId: id('create-tab'),
    taskId: id('task'),
  };
}

const OWNER_MISMATCH_CODES: ReadonlySet<AgentSendRefusalCode> =
  new Set<AgentSendRefusalCode>([
    'not_found',
    'owner_boundary',
    'owner_context_unavailable',
    'authorization_conflict',
  ]);

export function automationRefusalError(
  _action: AutomationAction['type'],
  refusal: { code: AgentSendRefusalCode; message: string },
): Error {
  if (OWNER_MISMATCH_CODES.has(refusal.code))
    return new AutomationRunFailure(
      AUTOMATION_OWNER_MISMATCH_MESSAGE,
      'access_removed',
    );
  const message = `${AUTOMATION_SEND_REFUSED_MESSAGE} ${refusal.message}`;
  return refusal.code === 'advisor_access_disabled'
    ? new AutomationRunFailure(message, 'access_removed')
    : new Error(message);
}

export function staysNativeAutomationSend(
  activity: Pick<ScheduledActivity, 'action' | 'agentScheduledSend'>,
): boolean {
  const action = activity.action;
  if (action.type === 'worktree_session_prompt')
    return (
      action.purpose !== undefined ||
      activity.agentScheduledSend !== undefined ||
      action.workspaceId === STANDALONE_CHAT_PROJECT_ID
    );
  if (action.type === 'worktree_prompt')
    return action.purpose === 'scheduled_task';
  return false;
}

export async function dispatchAutomationAction(
  action: ProjectAction | BotAction,
  caller: AutomationSendCaller,
  options: PipelineProjectBotOptions & { actionType: AutomationAction['type'] },
): Promise<AcceptedInputReceipt | CreatedTaskChatReceipt> {
  const { actionType, ...portOptions } = options;
  const [{ runPipelineProjectBotAction }, { isAgentChatSendError }] =
    await Promise.all([
      import('../agent-actions/desktop-project-bot-port'),
      import('../agent-messaging/send-orchestration'),
    ]);
  let receipt: Awaited<ReturnType<typeof runPipelineProjectBotAction>>;
  try {
    receipt = await runPipelineProjectBotAction(action, caller, portOptions);
  } catch (error) {
    if (isAgentChatSendError(error))
      throw automationRefusalError(actionType, error);
    throw error;
  }
  if ('steeredAt' in receipt)
    throw automationRefusalError(actionType, {
      code: 'unsupported_action',
      message: `A workflow cannot run ${action.type}.`,
    });
  return receipt;
}

export async function dispatchAutomationCreation(
  action:
    | Extract<
        ProjectAction,
        { type: 'projects.create_task' | 'projects.create_task_chat' }
      >
    | Extract<
        BotAction,
        { type: 'bots.create_task' | 'bots.create_task_chat' }
      >,
  caller: AutomationSendCaller,
  options: PipelineProjectBotOptions & { actionType: AutomationAction['type'] },
): Promise<CreatedTaskChatReceipt & { input: AcceptedInputReceipt }> {
  const receipt = await dispatchAutomationAction(action, caller, options);
  if (!('taskCreated' in receipt) || !receipt.input)
    throw new Error(AUTOMATION_SEND_REFUSED_MESSAGE);
  return { ...receipt, input: receipt.input };
}
