import { setTimeout as pause } from 'node:timers/promises';
import { recordedTurnEnd } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-ends';
import { isRootUserTurnBoundary } from '@canopy/core-runtime/node/chat/state/lib/chat-turn-succession';
import type {
  ChatSendAutomationDispatch,
  ChatSendMessageRequest,
  PersistedChatTab,
} from '@canopy/desktop-shared/types';
import { revalidateAgentSenderRequest } from '../agent-messaging/sender-context';
import type * as AutomationChatSend from '../automations/automation-chat-send';
import { executionOf, isPersonsSchedule } from '../automations/schedule-maker';
import { isPersonSavedSchedule } from '../automations/schedule-person-author';
import {
  AgentTurnUnconfirmedError,
  type AgentChatSendAttempt,
} from '../canopy-runtime/agent-chat-send-attempt';
import type { AcceptedChatMessage } from '../canopy-runtime/daemon-chat-message-lookup';
import { readRepeatingWhileBusy } from '../canopy-runtime/service-overload-repeat';
import type { ChatTurnLaunchAttemptRecord } from '../lib/chat-turn-launch-attempts';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  daemonChatQueue,
  daemonChatTurnActive,
  readSessionChatScope,
} from './session-chat-scope-reads';

type Target = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId' | 'userMessageId'
>;

export interface ScheduleMessage {
  readonly scheduleId: string;
  readonly dispatch: ChatSendAutomationDispatch;
}

export function scheduleMessageOf({
  automationDispatch: dispatch,
  agentSenderProvenance: provenance,
}: Pick<
  ChatSendMessageRequest,
  'automationDispatch' | 'agentSenderProvenance'
>): ScheduleMessage | undefined {
  if (!dispatch || !provenance) return undefined;
  const { sender } = provenance;
  if (
    sender.kind !== 'pipeline' ||
    sender.automationId === undefined ||
    ('agentOrigin' in provenance && provenance.agentOrigin !== undefined) ||
    provenance.botModeOrigins?.length !== 0 ||
    dispatch.packageOverlay !== undefined ||
    dispatch.artifactRepublishAutomationId !== undefined ||
    Object.keys(dispatch.sharedConnectionWrites ?? {}).length > 0
  )
    return undefined;
  return { scheduleId: sender.automationId, dispatch };
}

export async function isProvenNow(
  scheduleId: string,
  message: Pick<ChatSendMessageRequest, 'agentSenderProvenance'>,
): Promise<boolean> {
  const [{ getAutomationsService }, { isScheduleStarterProven }] =
    await Promise.all([
      import('../automations/service'),
      import('../automations/automation-send'),
    ]);
  const service = getAutomationsService();
  const schedule = (await service.allActivities({ withChangeLog: true })).find(
    ({ id }) => id === scheduleId,
  );
  if (
    !schedule ||
    (isPersonsSchedule(schedule) && !isPersonSavedSchedule(schedule))
  )
    return service.startedForPerson(scheduleId, executionOf(message));
  return (
    isScheduleStarterProven(schedule) ||
    schedule.agentScheduledSend?.botModeOriginsChecked === true
  );
}

async function findInChat(
  target: Target,
  beforeSend = false,
): Promise<AcceptedChatMessage | 'no' | 'unread'> {
  try {
    const { findDaemonChatMessage } =
      await import('../canopy-runtime/daemon-chat-message-lookup');
    const find = (): ReturnType<typeof findDaemonChatMessage> =>
      findDaemonChatMessage(target, target.userMessageId);
    return (await (beforeSend ? readRepeatingWhileBusy(find) : find())) ?? 'no';
  } catch (error) {
    logMainProcessWarn(
      `[schedule-send] Couldn't check whether chat ${target.chatId} already has message ${target.userMessageId}`,
      error,
    );
    return 'unread';
  }
}

export async function chatHoldsMessage(
  target: Target,
): Promise<'yes' | 'no' | 'unread'> {
  const found = await findInChat(target);
  return typeof found === 'string' ? found : 'yes';
}

const NOT_STARTED =
  'The background service has no record that its turn started, so this run did not finish.';

function acceptedAs(
  attempt: AgentChatSendAttempt,
  found: AcceptedChatMessage,
): void {
  attempt.acceptance = {
    acceptedInputId: attempt.userMessageId,
    disposition: found.kind === 'queued' ? 'queued' : 'started',
    ...(found.kind === 'queued' && {
      queuedMessageId: found.queuedMessageId,
    }),
    acceptedAt: new Date().toISOString(),
  };
}

export const SCHEDULE_SEND_CHECKS = {
  startPausesMs: [250, 750, 1_000, 3_000, 5_000, 10_000],
  queuePausesMs: [250, 1_000, 3_000],
};

function agentHasPrompt({
  promptAcceptedKey,
  claim,
  acceptedRevision,
  state,
  outcome,
}: ChatTurnLaunchAttemptRecord): boolean {
  const ranInTheApp = claim?.host !== undefined;
  return (
    promptAcceptedKey !== undefined ||
    (!ranInTheApp &&
      (acceptedRevision !== undefined ||
        (state === 'ended' && outcome === 'completed')))
  );
}

type TurnStart = 'began' | 'starting' | 'not_known';

async function turnStart({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: Target): Promise<TurnStart> {
  const { readCommittedChatTurns } =
    await import('../lib/committed-chat-scope');
  const saved = await readCommittedChatTurns({ projectId, worktreeId });
  const runs = (saved?.launchAttempts ?? [])
    .filter(
      (attempt) =>
        attempt.chatId === chatId && attempt.messageId === userMessageId,
    )
    .sort((a, b) => b.admissionGeneration - a.admissionGeneration);
  if (runs.some(agentHasPrompt)) return 'began';
  const tab = saved?.tabsFile.tabs.find(({ id }) => id === chatId);
  if (
    tab?.lastAcceptedUserMessageId === userMessageId ||
    recordedTurnEnd(tab?.turnEnds, userMessageId) === 'completed'
  )
    return 'began';
  const { electronDaemonTurnReads } =
    await import('./daemon-chat-turn-outcome');
  const messages = await electronDaemonTurnReads.transcript(
    { projectId, worktreeId },
    chatId,
  );
  const prompt = messages.findIndex(({ id }) => id === userMessageId);
  const after = prompt < 0 ? [] : messages.slice(prompt + 1);
  const next = after.findIndex(isRootUserTurnBoundary);
  const replied = after
    .slice(0, next < 0 ? undefined : next)
    .some(({ role, blocks }) => role === 'assistant' && blocks.length > 0);
  if (replied) return 'began';
  return runs[0]?.state === 'claimed' || runs[0]?.state === 'accepted'
    ? 'starting'
    : 'not_known';
}

async function turnBegan(
  target: Target,
  attempt: AgentChatSendAttempt,
): Promise<boolean> {
  let start = await turnStart(target);
  for (const pauseMs of SCHEDULE_SEND_CHECKS.startPausesMs) {
    if (start !== 'starting' || attempt.cancelled) break;
    await pause(pauseMs);
    start = await turnStart(target);
  }
  return start === 'began';
}

async function settleInChat(
  target: Target,
  attempt: AgentChatSendAttempt,
  found: AcceptedChatMessage,
): Promise<'already_there'> {
  if (found.kind === 'saved') {
    const { endUnstartedSend } =
      await import('../canopy-runtime/unstarted-send');
    const unknown = (error: unknown): undefined => {
      logMainProcessWarn(
        `[schedule-send] Couldn't settle message ${target.userMessageId} in chat ${target.chatId}`,
        error,
      );
    };
    const end = await endUnstartedSend(target).catch(unknown);
    const began =
      end !== 'ended' && (await turnBegan(target, attempt).catch(unknown));
    if (!began) {
      attempt.reached = 'saved';
      throw new Error(NOT_STARTED);
    }
  }
  acceptedAs(attempt, found);
  return 'already_there';
}

export async function settleHeldMessage(
  target: Target,
  attempt: AgentChatSendAttempt,
): Promise<'already_there' | undefined> {
  const held = await findInChat(target);
  return typeof held === 'string'
    ? undefined
    : settleInChat(target, attempt, held);
}

async function chatIsBusy({
  projectId,
  worktreeId,
  chatId,
}: Target): Promise<boolean> {
  const { daemon } = await readSessionChatScope(projectId, worktreeId);
  return (
    daemon !== undefined &&
    (daemonChatTurnActive(daemon, chatId) ||
      (daemonChatQueue(daemon, chatId)?.queue.length ?? 0) > 0)
  );
}

function schedulesRequest(
  message: ChatSendMessageRequest,
  scheduleId: string,
  { sessionApprovalRules }: Pick<PersistedChatTab, 'sessionApprovalRules'>,
): Parameters<typeof AutomationChatSend.sendAutomationInCoreDaemon>[0] {
  const {
    agentSent: _sent,
    agentSenderProvenance: _provenance,
    hiddenContext: _hidden,
    automationDispatch: _dispatch,
    agentSendSetup: _setup,
    turnOverride: _override,
    admittedApproval: _approval,
    ...own
  } = message;
  void _sent;
  void _provenance;
  void _hidden;
  void _dispatch;
  void _setup;
  void _override;
  void _approval;
  return {
    ...own,
    ...(sessionApprovalRules?.length && { sessionApprovalRules }),
    nativeAutomationScheduleId: scheduleId,
    nativeAutomationRunInputId: message.userMessageId,
    botModeOrigins: [],
  };
}

async function placeInQueue(
  target: Target,
  attempt: AgentChatSendAttempt,
): Promise<void> {
  let row = await findInChat(target);
  for (const pauseMs of SCHEDULE_SEND_CHECKS.queuePausesMs) {
    if (typeof row !== 'string') break;
    await pause(pauseMs);
    row = await findInChat(target);
  }
  if (typeof row === 'string') throw new AgentTurnUnconfirmedError();
  await settleInChat(target, attempt, row);
}

export type ScheduleMessageOutcome = 'sent' | 'already_there' | 'busy' | 'app';

export async function sendScheduleMessageInCoreDaemon(
  message: ChatSendMessageRequest,
  { scheduleId, dispatch }: ScheduleMessage,
  tab: PersistedChatTab,
  attempt: AgentChatSendAttempt,
  asks: boolean,
): Promise<ScheduleMessageOutcome> {
  const held = await findInChat(message, true);
  if (held === 'unread') return 'app';
  if (held !== 'no') return settleInChat(message, attempt, held);
  const proven = await isProvenNow(scheduleId, message).catch(
    (error: unknown) => {
      logMainProcessWarn(
        `[schedule-send] Couldn't read schedule ${scheduleId}`,
        error,
      );
      return false;
    },
  );
  if (!proven) return 'app';
  const busy = await chatIsBusy(message).catch((error: unknown) => {
    logMainProcessWarn(
      `[schedule-send] Couldn't check whether chat ${message.chatId} is free`,
      error,
    );
    return undefined;
  });
  if (busy !== false) return busy ? 'busy' : 'app';
  const [{ sendAutomationInCoreDaemon }, plugins] = await Promise.all([
    import('../automations/automation-chat-send'),
    import('../plugins/global-plugin-overlay'),
  ]);
  const pluginsInUse = await plugins.resolveBackgroundChatPluginSelections(
    message.pluginSelections,
    {
      projectId: message.projectId,
      worktreeId: message.worktreeId,
      chatId: message.chatId,
      accountResolution: 'unattended',
    },
  );
  await attempt.assertReady();
  await revalidateAgentSenderRequest(message);
  const sent = await sendAutomationInCoreDaemon(
    schedulesRequest(message, scheduleId, tab),
    {
      executionContext: dispatch.executionContext ?? 'personal',
      beforeCommit: () => attempt.assertCurrent(),
      watch: attempt.watch,
    },
    {
      pluginsInUse,
      changesChatSettings: false,
      authorStarterRecorded: true,
      asks,
    },
  ).catch(async (error: unknown) => {
    if (attempt.reached !== 'asked') throw error;
    const arrived = await findInChat(message);
    if (typeof arrived === 'string') throw error;
    return settleInChat(message, attempt, arrived);
  });
  if (sent === 'already_there') return sent;
  if (attempt.acceptance?.disposition === 'queued')
    await placeInQueue(message, attempt);
  return sent ? 'sent' : 'app';
}
