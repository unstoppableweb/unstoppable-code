import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { WorkOwnershipReader } from '@canopy/core-runtime/node/agent/host-requests';
import type { AutomationStore } from '@canopy/core-runtime/node/automation/module';
import {
  scheduledChatMessage,
  scheduledSendStep,
  sendsChatMessage,
  type ScheduledChatMessage,
} from '@canopy/core-runtime/node/automation/person-schedule';
import {
  storedActivities,
  type StoredActivity,
} from '@canopy/core-runtime/node/automation/scheduler';
import {
  scheduledRunId,
  type OccurrenceRun,
} from '@canopy/core-runtime/node/automation/occurrences';
import { SCHEDULE_FAIL_CLOSED_RUN_MESSAGE } from '@canopy/core-runtime/node/automation/rollback-holds';
import { scheduleNextRun } from '@canopy/core-runtime/node/automation/supported-kind';
import type { ReplySource } from '@canopy/core-runtime/node/chat/reply-wait';
import { pipelineAgentStepsRefusedError } from '@canopy/core-runtime/node/pipeline';
import type {
  PipelineHostLaunch,
  PipelineNoAppRun,
} from '@canopy/core-runtime/node/pipeline/host';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import { worktreeIdForSavedReference } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import { FIRST_JOB_ITERATION } from '@canopy/protocol/pipelines';
import type {
  CanopyCallerDescriptor,
  WorkerPipelineExecutionStartParams,
  WorkerPipelineHostLaunch,
  WorkerPipelineHostRequest,
  WorkerPipelineHostResult,
} from '@canopy/protocol/canopy-core';
import { classifyChatScopeProject } from '@canopy/protocol/chat-targets';
import { isNativeClaudeModel } from './agent-host-worker';
import type { DaemonStandInSender } from './agent-stand-in-sender';
import type { PersistedChatTab } from './chat-host-ports';
import { rollbackHoldsAny } from './chat-queued-row-sender';
import { canShowReplyWithoutApp } from './chat-reply-secrets';
import {
  SCHEDULED_SEND_UNSURE,
  SCHEDULED_SENDER_CHANGED,
  type ScheduledChatSend,
  type ScheduledChatSendRequest,
  type ScheduledChatTarget,
} from './chat-scheduled-send';
import {
  SCHEDULE_ENDS,
  type ScheduledStandingReader,
} from './chat-scheduled-standing';
import { PipelineNoAppRefusal as Refusal } from './pipeline-no-app-refusal';
import { savedScheduleText, type ScheduleSenders } from './schedule-senders';
import { readWorkspaceConfigDetailedFromDataRoot } from './telemetry-sync/data-root-readers';

const SAVE_AGAIN =
  'Open the schedule in the app on this computer and save it again.';
const KEEP_OPEN = 'Keep the app open when this is due.';

const REASONS = {
  message_unsupported: `The background service can send a scheduled message only as plain text to a chat that already exists, with the chat's own settings. ${KEEP_OPEN}`,
  not_due: `While the app is closed, only a schedule that is due on this computer can send this message. Open the app to run it now.`,
  sender_missing: `Nothing shows who saved this schedule, so its message can't be sent while the app is closed. ${SAVE_AGAIN}`,
  schedule_changed: `This schedule or its message changed after it was saved in the app, so its message wasn't sent. ${SAVE_AGAIN}`,
  schedule_unreadable:
    "The saved schedules can't be read, so this message wasn't sent. Try again later.",
  schedule_held: SCHEDULE_FAIL_CLOSED_RUN_MESSAGE,
  sender_changed: SCHEDULED_SENDER_CHANGED,
  app_connected: `This message wasn't sent, because an app is open, or the background service can't tell that it closed. Run the schedule again in the app.`,
  project_unsupported: `While the app is closed, a scheduled message can only go to a chat in a repository project of your own. ${KEEP_OPEN}`,
  chat_missing:
    'This chat is gone or archived. Choose another chat for the schedule.',
  chat_unreadable:
    "This chat can't be read right now, so the message wasn't sent. Try again later.",
  chat_mode: `While the app is closed, a scheduled message can only go to a chat set to Ask. Set the chat to Ask, or keep the app open when this is due.`,
  chat_agent: `While the app is closed, a scheduled message can only go to a chat with a Claude model that is chosen in the chat. Choose one, or keep the app open when this is due.`,
  reply_hidden: `This computer has saved secrets, or they can't be checked, so the background service can't show the reply to this message. The message wasn't sent. ${KEEP_OPEN}`,
  chat_settings: `This chat is in plan mode, in a terminal view or works for an organization. ${KEEP_OPEN}`,
} as const;

export type ScheduledSendRefusalCode = keyof typeof REASONS;

const NO_SENDER = {
  missing: 'sender_missing',
  changed: 'schedule_changed',
  unread: 'schedule_unreadable',
} as const;

export const scheduledSendReason = (code: ScheduledSendRefusalCode): string =>
  REASONS[code];

const RECORDS_LIMIT_MS = 10_000;

const NO_OUTPUTS = {
  chat_id: '',
  state: '',
  project_id: '',
  bot_id: '',
  task_id: '',
  chat_created: 'false',
  message_id: '',
  queued_message_id: '',
  turn_id: '',
  accepted_at: '',
  steer_unavailable_reason: '',
};

class SendRefused extends Error {
  readonly code: string;
  constructor(code: ScheduledSendRefusalCode);
  constructor(code: 'schedule_ended', reason: string);
  constructor(code: ScheduledSendRefusalCode | 'schedule_ended', reason = '') {
    super(code === 'schedule_ended' ? reason : REASONS[code]);
    this.name = 'SendRefused';
    this.code = code;
  }
}

type SendAction = Extract<
  WorkerPipelineHostRequest['request'],
  { action: 'send-agent-message' }
>;
type FailureReason = Extract<
  WorkerPipelineHostResult,
  { status: 'failure' }
>['failureReason'];

export type ScheduledSendOutcome =
  | { readonly ok: true; readonly outputs: Record<string, string> }
  | {
      readonly ok: false;
      readonly reason: FailureReason;
      readonly message: string;
      readonly outputs: Record<string, string>;
    };

export interface NoAppChatSend {
  mayAdmit(
    params: Pick<WorkerPipelineExecutionStartParams, 'initiationSource'>,
    launch: WorkerPipelineHostLaunch,
  ): boolean;
  admit(
    start: PipelineHostLaunch,
    phase: 'start' | 'retained',
    signal: AbortSignal,
  ): Promise<void>;
  send(
    run: PipelineNoAppRun,
    request: WorkerPipelineHostRequest,
    action: SendAction,
    signal: AbortSignal,
    authorize: (projectId: string, taskId: string) => Promise<void>,
  ): Promise<ScheduledSendOutcome | undefined>;
  isCanceling(executionId: string): boolean;
  beginCancel(executionId: string): (canceled: boolean) => Promise<void>;
  forget(executionId: string): void;
}

export interface NoAppChatSendOptions {
  readonly dataRoot: string;
  readonly automations: Pick<AutomationStore, 'get'>;
  readonly senders: Pick<ScheduleSenders, 'find'>;
  readonly sender: () =>
    | Pick<DaemonStandInSender, 'active' | 'isStillSender'>
    | undefined;
  readonly standing: ScheduledStandingReader;
  readonly workOwnership: WorkOwnershipReader;
  readonly chats: () => ReplySource | undefined;
  readonly chatSend: () => ScheduledChatSend | undefined;
  readonly caller: Omit<CanopyCallerDescriptor, 'grants'>;
  readonly onHeld?: (automationId: string, reason: string) => void;
  readonly onUnread?: (executionId: string, error: unknown) => void;
  readonly now?: () => number;
}

interface CheckedSend {
  readonly activity: StoredActivity;
  readonly message: ScheduledChatMessage;
  readonly signIn: string;
  readonly run: ScheduledChatSendRequest['run'];
  readonly target: ScheduledChatTarget;
  readonly tab: PersistedChatTab;
}

interface AdmittedRun {
  readonly launch: WorkerPipelineHostLaunch;
  readonly target: ScheduledChatTarget;
  sending?: Promise<unknown>;
}

function automationIdOf({
  initiator,
}: Pick<WorkerPipelineHostLaunch, 'initiator'>): string | undefined {
  return isRecord(initiator) &&
    initiator.kind === 'automation' &&
    initiator.pairedDeviceId === undefined &&
    typeof initiator.automationId === 'string'
    ? initiator.automationId
    : undefined;
}

const isRecordedAndStillOpen = (
  rows: readonly unknown[],
  executionId: string,
  activityId: string,
): boolean =>
  rows.some(
    (row) =>
      isRecord(row) &&
      row.id === executionId &&
      row.activityId === activityId &&
      row.status === 'running' &&
      row.manual === false,
  );

const isOccurrenceRun = (row: unknown): row is OccurrenceRun =>
  isRecord(row) &&
  typeof row.activityId === 'string' &&
  typeof row.scheduledFor === 'string' &&
  typeof row.status === 'string';

function isDueNow(
  activity: StoredActivity,
  rows: readonly unknown[],
  executionId: string,
  now: number,
): boolean {
  const due = scheduleNextRun(
    activity,
    rows.filter(isOccurrenceRun),
    new Date(now),
  );
  return (
    due !== undefined &&
    Date.parse(due) <= now &&
    scheduledRunId(activity.id, due) === executionId
  );
}

export function chatRefusal(
  tab: PersistedChatTab | undefined,
): ScheduledSendRefusalCode | undefined {
  if (!tab || tab.kind === 'file' || tab.readOnly) return 'chat_missing';
  if (tab.approvalMode !== undefined && tab.approvalMode !== 'ask')
    return 'chat_mode';
  if (
    tab.providerType !== 'claude' ||
    (tab.executionHarness !== undefined && tab.executionHarness !== 'claude') ||
    !tab.model ||
    !isNativeClaudeModel(tab.model)
  )
    return 'chat_agent';
  const { interfaceMode, executionContext } = tab;
  return tab.planMode === true ||
    (interfaceMode !== undefined && interfaceMode !== 'canopy') ||
    (executionContext !== undefined && executionContext !== 'personal')
    ? 'chat_settings'
    : undefined;
}

const plainSend = (
  action: SendAction,
  message: ScheduledChatMessage,
): boolean =>
  isDeepStrictEqual(
    { ...action, inputMode: action.inputMode ?? 'typed' },
    {
      action: 'send-agent-message',
      target: {
        kind: 'project',
        projectId: message.projectId,
        taskId: message.taskId,
        chatId: message.chatId,
      },
      text: message.text,
      mode: 'queue',
      settings: {},
      inputMode: message.inputMode,
      literalText: true,
    },
  );

const messageIdOf = (
  request: Pick<
    WorkerPipelineHostRequest,
    'executionId' | 'jobId' | 'stepId' | 'iteration'
  >,
): string =>
  `automation-${createHash('sha256')
    .update(
      JSON.stringify([
        request.executionId,
        request.jobId,
        request.stepId,
        request.iteration,
      ]),
    )
    .digest('hex')
    .slice(0, 40)}`;

export function createNoAppChatSend(
  options: NoAppChatSendOptions,
): NoAppChatSend {
  const admitted = new Map<string, AdmittedRun>();
  const canceling = new Set<string>();
  const told = new Map<string, string>();
  const now = options.now ?? Date.now;

  const isActive = (): boolean => options.sender()?.active() === true;

  const isInChat = async (
    target: ScheduledChatTarget,
    messageId: string,
  ): Promise<boolean> => {
    try {
      const chatSend = options.chatSend();
      if (!chatSend) throw new Error('No chats are served here.');
      return await chatSend.isInChat(target, messageId);
    } catch {
      throw new SendRefused('chat_unreadable');
    }
  };

  const whyNotNow = async (
    scheduleId: string,
    run: CheckedSend['run'],
  ): Promise<SendRefused | undefined> => {
    const stands = await options.standing(scheduleId, run);
    if (canceling.has(run.runId))
      return new SendRefused('schedule_ended', SCHEDULE_ENDS.canceled);
    if (!isActive()) return new SendRefused('app_connected');
    if (typeof stands === 'object')
      return new SendRefused('schedule_ended', stands.ends);
    return stands === 'unread'
      ? new SendRefused('schedule_unreadable')
      : undefined;
  };

  const check = async (
    launch: WorkerPipelineHostLaunch,
    executionId: string,
    mayBeUnrecorded: boolean,
    messageId: string | undefined,
    signal: AbortSignal,
  ): Promise<CheckedSend> => {
    const automationId = automationIdOf(launch);
    if (automationId === undefined) throw new SendRefused('not_due');
    let state: Awaited<ReturnType<AutomationStore['get']>>['state'];
    try {
      ({ state } = await options.automations.get(signal));
    } catch {
      signal.throwIfAborted();
      throw new SendRefused('schedule_unreadable');
    }
    const activity =
      state && storedActivities(state).find(({ id }) => id === automationId);
    if (!state || !activity) throw new SendRefused('schedule_changed');
    const { recentRuns } = state;
    if (
      !isRecordedAndStillOpen(recentRuns, executionId, activity.id) &&
      !(mayBeUnrecorded && isDueNow(activity, recentRuns, executionId, now()))
    )
      throw new SendRefused('not_due');
    const pipelineId: unknown = Reflect.get(
      Object(activity.action),
      'pipelineId',
    );
    if (await rollbackHoldsAny(options.dataRoot, activity.id, pipelineId))
      throw new SendRefused('schedule_held');
    const message = scheduledChatMessage(activity, launch.pipeline);
    if (!message) throw new SendRefused('message_unsupported');
    const inputs: unknown = Reflect.get(Object(activity.action), 'inputs');
    if (
      launch.inputs !== undefined &&
      !isDeepStrictEqual(launch.inputs, inputs)
    )
      throw new SendRefused('schedule_changed');
    const { projectId, taskId, chatId } = message;
    if (classifyChatScopeProject(projectId) !== 'workspace')
      throw new SendRefused('project_unsupported');
    const found = await options.senders.find(activity, launch.pipeline);
    if (found.kind !== 'sender') throw new SendRefused(NO_SENDER[found.kind]);
    const [config, owner] = await Promise.all([
      readWorkspaceConfigDetailedFromDataRoot(options.dataRoot, projectId),
      options.workOwnership(projectId),
    ]);
    if (
      config.authority !== 'ok' ||
      config.type === 'cowork' ||
      owner.kind !== 'personal'
    )
      throw new SendRefused('project_unsupported');
    const target = {
      projectId,
      worktreeId: worktreeIdForSavedReference(projectId, taskId),
      chatId,
    };
    let tab: PersistedChatTab | undefined;
    try {
      const chats = options.chats();
      if (!chats) throw new Error('No chats are served here.');
      const { tabsFile } = await chats.repository.getState(
        target,
        { chatIds: [chatId] },
        { initializeIfMissing: false },
      );
      tab = tabsFile.tabs.find(({ id }) => id === chatId);
    } catch {
      signal.throwIfAborted();
      throw new SendRefused('chat_unreadable');
    }
    const refusal = chatRefusal(tab);
    if (refusal !== undefined || !tab)
      throw new SendRefused(refusal ?? 'chat_missing');
    const inChat =
      messageId !== undefined && (await isInChat(target, messageId));
    if (!inChat) {
      if (!isActive()) throw new SendRefused('app_connected');
      if (!(await canShowReplyWithoutApp(options.dataRoot, target)))
        throw new SendRefused('reply_hidden');
    }
    if (
      !(await options.sender()?.isStillSender({
        kind: 'personal',
        signIn: found.signIn,
      }))
    )
      throw new SendRefused('sender_changed');
    const text = savedScheduleText(activity, launch.pipeline);
    if (text?.workflow === undefined) throw new SendRefused('schedule_changed');
    const run = {
      runId: executionId,
      saved: text.saved,
      workflow: text.workflow,
    };
    if (!inChat && !mayBeUnrecorded) {
      const refused = await whyNotNow(activity.id, run);
      if (refused) throw refused;
    }
    return {
      activity,
      message,
      signIn: found.signIn,
      run,
      target,
      tab,
    };
  };

  const isRecordedRun = async (executionId: string): Promise<boolean> => {
    const { state } = await options.automations.get(
      AbortSignal.timeout(RECORDS_LIMIT_MS),
    );
    const rows: readonly unknown[] = state?.recentRuns ?? [];
    return rows.some(
      (row) => isRecord(row) && row.id === executionId && row.manual === false,
    );
  };
  const mayBeRecordedRun = (executionId: string): Promise<boolean> =>
    isRecordedRun(executionId).catch((error: unknown) => {
      options.onUnread?.(executionId, error);
      return true;
    });

  return {
    mayAdmit: ({ initiationSource }, launch) =>
      initiationSource === 'automation' && automationIdOf(launch) !== undefined,

    async admit({ params, launch }, phase, signal) {
      if (!sendsChatMessage(launch.pipeline)) return;
      const automationId = automationIdOf(launch) ?? params.executionId;
      let checked: CheckedSend;
      try {
        const { executionId } = params;
        const step = scheduledSendStep(launch.pipeline);
        checked = await check(
          launch,
          executionId,
          phase === 'start',
          step &&
            messageIdOf({
              executionId,
              ...step,
              iteration: FIRST_JOB_ITERATION,
            }),
          signal,
        );
      } catch (error) {
        if (!(error instanceof SendRefused)) throw error;
        if (told.get(automationId) !== error.code)
          options.onHeld?.(automationId, error.message);
        told.set(automationId, error.code);
        throw pipelineAgentStepsRefusedError(
          { code: error.code, reason: error.message },
          phase,
        );
      }
      told.delete(automationId);
      admitted.set(params.executionId, { launch, target: checked.target });
    },

    async send(run, request, action, signal, authorize) {
      const { executionId } = run.identity;
      const running = admitted.get(executionId);
      if (!running) return undefined;
      const { launch } = running;
      const base = {
        ...NO_OUTPUTS,
        ...(action.target.kind === 'project' && {
          project_id: action.target.projectId,
          task_id: action.target.taskId,
          chat_id: action.target.chatId ?? '',
        }),
      };
      const failed = (
        reason: FailureReason,
        message: string,
        outputs: Record<string, string> = { state: 'not_sent' },
      ): ScheduledSendOutcome => ({
        ok: false,
        reason,
        message,
        outputs: { ...base, ...outputs },
      });
      const messageId = messageIdOf(request);
      try {
        if (action.target.kind !== 'project')
          return failed(null, REASONS.project_unsupported);
        await authorize(action.target.projectId, action.target.taskId);
        const checked = await check(
          launch,
          executionId,
          false,
          messageId,
          signal,
        );
        const { activity, message } = checked;
        if (!plainSend(action, message))
          return failed(null, REASONS.schedule_changed);
        const chatSend = options.chatSend();
        if (!chatSend)
          return failed('target_not_ready', REASONS.chat_unreadable);
        signal.throwIfAborted();
        const sending = chatSend({
          target: checked.target,
          tab: checked.tab,
          messageId,
          text: message.text,
          inputMode: message.inputMode,
          schedule: {
            id: activity.id,
            ...(typeof activity.name === 'string' && { name: activity.name }),
          },
          signIn: checked.signIn,
          run: checked.run,
          whyNotNow: async () =>
            (await whyNotNow(activity.id, checked.run))?.message,
          isCanceled: () => canceling.has(executionId),
          caller: options.caller,
          signal,
        });
        running.sending = sending;
        const state = await sending;
        return {
          ok: true,
          outputs: {
            ...base,
            state,
            message_id: messageId,
            accepted_at: new Date().toISOString(),
          },
        };
      } catch (error) {
        if (signal.aborted) throw error;
        const text =
          error instanceof Error && error.message
            ? error.message
            : REASONS.chat_unreadable;
        if (text === SCHEDULED_SEND_UNSURE)
          return failed(null, text, {
            state: 'unconfirmed',
            message_id: messageId,
          });
        return failed(error instanceof Refusal ? error.reason : null, text);
      }
    },

    isCanceling: (executionId) => canceling.has(executionId),

    beginCancel(executionId) {
      const running = admitted.get(executionId);
      canceling.add(executionId);
      return async (canceled) => {
        try {
          if (!canceled) return;
          await running?.sending?.catch(() => undefined);
          if (running || (await mayBeRecordedRun(executionId)))
            await options.chatSend()?.endWaiting(executionId, running?.target);
        } finally {
          canceling.delete(executionId);
        }
      };
    },

    forget: (executionId) => void admitted.delete(executionId),
  };
}
