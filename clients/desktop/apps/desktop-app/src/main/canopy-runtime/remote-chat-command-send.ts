import { randomUUID } from 'node:crypto';
import { getAppErrorDefinition } from '@canopy/protocol/app-errors';
import { readErrorClassification } from '@canopy/protocol/app-errors/classification';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  DEFAULT_CODEX_SPEED,
  mergeAgentModelConfig,
  readCodexSpeedRecord,
} from '@canopy/protocol/codex-speed';
import { isCodexPersistentComposerPrompt } from '@canopy/protocol/remote-control';
import {
  parseExternalAgentSender,
  type ExternalAgentSender,
} from '@canopy/protocol/remote-control/shell/external-agent-sender';
import {
  CORE_CHAT_MESSAGE_SEND_OUTSIDE_AGENT_REVISION,
  CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION,
  type CanopyCallerDescriptor,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { WORKSPACE_ROOT_REPO_ID } from '@canopy/protocol/ui-labels';
import {
  PIPELINE_EDITOR_PROJECT_ID,
  type ChatCommandRequest,
  type ChatCommandResult,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
  type ChatTabSettingsPatch,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
  LegacyEffortRefusal,
} from '../remote-control/host/persistent-effort-compatibility';
import {
  CHAT_COMMAND_KEY_REUSED_REASON,
  CHAT_REPOSITORY_REJECTION_REASONS,
  CHAT_SET_MODEL_REJECTION_REASONS,
} from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import { saysServiceBusy } from '../lib/chat-send-refusals';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { retiredChatScopeReason } from '../lib/retired-chat-scope-guard';
import type { ChatPairingCheck } from '../services/chat-dispatch-authorization';
import type { MainHostedDispatch } from '../services/chat-service';
import type {
  AgentStart,
  DaemonRoutedPlan,
} from '../services/plan-daemon-send';
import type { MainHostedTurn } from './daemon-chat-provider-event-route';
import {
  PAIRED_SEND_NOT_SENT_REASON,
  PAIRED_SEND_STARTING_REASON,
  PAIRED_SEND_UNCONFIRMED_REASON,
  isDefinite,
  pairedSendAnswer,
  pairedSendError,
  refusedSendAnswer,
} from './paired-send-answer';
import { heldAgentAnswer } from './agent-async-answer';
import { isKeyHeld } from './held-send-key';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import { PICKED_ROUTE } from './chat-send-route-facts';
import { PlanSendAttempt, runPlanSendAttempt } from './plan-send-attempt';
import {
  asOneSend,
  endedOnBusyStart,
  isServiceBusy,
  mayBeSavedBefore,
  SERVICE_BUSY_SEND_MESSAGE,
} from './service-overload-repeat';
import type {
  HostedTurnField,
  HostedTurnSettings,
  readHostedTurnSettings,
} from './daemon-chat-hosted-turn-settings';
import {
  remoteSettingsCallerOf,
  remoteSettingsRefusal,
} from './remote-chat-settings-dispatch';
import type { DispatchChatCommandOptions } from './core-chat-command-adapter';
import { REMOTE_SEND_FILE_REASON } from './paired-file-mentions';

export const REMOTE_SEND_GRANT_REASON =
  "This caller can't send messages to this chat.";
export const REMOTE_SEND_FIELD_REASON =
  "A message from another computer can't change this chat's model or settings. Change them first, then send.";
export const REMOTE_SEND_PLAN_MODE_REASON =
  "This chat's settings couldn't be changed, so the message didn't run.";
const SHOWN_SETTINGS_REASONS: ReadonlySet<string> = new Set([
  ...Object.values(CHAT_REPOSITORY_REJECTION_REASONS),
  CHAT_SET_MODEL_REJECTION_REASONS.persistentUnconfirmed,
]);
const shownSettingsReason = (
  saved: ChatCommandResult | undefined,
): string | undefined =>
  saved?.outcome === 'rejected' &&
  saved.reason !== undefined &&
  SHOWN_SETTINGS_REASONS.has(saved.reason)
    ? saved.reason
    : undefined;
const unsavedSettingsReason = (shown: string | undefined): string =>
  shown === undefined
    ? REMOTE_SEND_PLAN_MODE_REASON
    : `${shown} The message didn't run.`;
export const REMOTE_SEND_PLAN_REASON =
  "This chat's plan changed since it was approved, so it wasn't started. Review it again.";
export const REMOTE_SEND_PLAN_WAITING_REASON =
  "This plan is still waiting for approval, so it wasn't started. Approve it first.";
export const REMOTE_SEND_PLAN_DISMISSED_REASON =
  "This plan was dismissed, so it wasn't started.";
export const REMOTE_SEND_PLAN_NEVER_APPROVED_REASON =
  "This plan was never approved, so it wasn't started.";
export const REMOTE_SEND_PLAN_KIND_REASON =
  "This kind of plan can't be started from this device. Start it on the computer running the chat.";
export const REMOTE_SEND_OTHER_PLAN_REASON =
  'Another computer can implement only the plan this chat tracks.';
export const REMOTE_SEND_PLAN_IN_PLAN_MODE_REASON =
  "This chat is in plan mode, so its plan wasn't started. Turn plan mode off, then start the plan again.";
export const REMOTE_SEND_REVOKED_REASON =
  'The paired session no longer authorizes this message.';
export const REMOTE_SEND_CHAT_REASON =
  "This chat can't take a message from another computer.";
export const REMOTE_SEND_HOSTED_REASON =
  "Messages from this kind of session can't be sent to this computer yet.";
export const REMOTE_SEND_BOT_UNSERVED_REASON =
  "A Bot can't take this agent's message on the background service yet.";
export const REMOTE_SEND_SETTINGS_UNREAD_REASON =
  "This chat's settings couldn't be read. Try again.";
export const REMOTE_SEND_BUSY_REASON =
  'This chat is running a turn. Send your message again when it finishes.';
export const REMOTE_SEND_BACKGROUND_WORK_REASON =
  'This chat is still working in the background, so nothing was sent. Send your message again when that work is done.';
export const REMOTE_SEND_FOLDER_REASON =
  "This chat's folder can't be reached on the computer running the chat, so nothing was sent. Check the folder there, then send again.";
export const REMOTE_SEND_TERMINAL_REASON =
  'This chat runs in a terminal on the other computer. Send it there.';
export const REMOTE_SEND_TOOLS_OFF_REASON =
  "This chat has tools turned off, so it can't take a message from another computer yet.";
export const REMOTE_SEND_PERSISTENT_PROMPT_REASON =
  "A Persistent command can't be sent from another computer yet. Send it on the computer running the chat.";
export const REMOTE_SEND_NOT_SENT_REASON = PAIRED_SEND_NOT_SENT_REASON;
export const REMOTE_SEND_STARTING_REASON = PAIRED_SEND_STARTING_REASON;
export const REMOTE_SEND_UNCONFIRMED_REASON = PAIRED_SEND_UNCONFIRMED_REASON;
export const REMOTE_SEND_SETUP_FAILED_REASON =
  'The worktree could not be set up.';
export const REMOTE_SEND_NOT_RUN_REASON =
  "The message couldn't be run on this computer.";
export const REMOTE_SEND_TERMINAL_STARTED_REASON =
  'This chat started running in its terminal on this computer, so the message was not run.';
export const REMOTE_SEND_OLD_SERVICE_REASON =
  'The background service on this computer is an older version, so nothing was sent. Restart the app there, then send again.';
export const REMOTE_SEND_UNSERVED_REASON =
  "This chat can't take a message from another computer yet.";

const TURN_SETTINGS: readonly HostedTurnField[] = [
  'providerType',
  'deferredToolsAllowed',
  'pluginSelections',
  'selectedRepoId',
  'aiCreditsRouting',
  'subscriptionBillingOverride',
  'modelConfig',
];
const PLAN_SETTINGS: readonly HostedTurnField[] = [
  'planMode',
  'trackedPlanId',
  'trackedPlanSource',
  'trackedPlanReviewStatus',
  'latestRevisionNumber',
  'pendingPlanExit',
  'pendingPlanExitRequestId',
];
const SESSION_SETTINGS: readonly HostedTurnField[] = [
  'sdkSessionId',
  'globalInstructionsSnapshot',
  'codexReconstructionSeedId',
  'providerSwitchSeedPending',
  'forkedFrom',
  'claudeForkSessionOnNextSend',
];

async function namedRequest(
  send: ChatSendMessageRequest,
  settings: Extract<HostedTurnSettings, { status: 'read' }>,
): Promise<ChatSendMessageRequest | null> {
  const { stored, answered, unreadable } = settings;
  if (
    TURN_SETTINGS.some((field) => !answered.includes(field)) ||
    [...TURN_SETTINGS, ...SESSION_SETTINGS].some((field) =>
      unreadable.includes(field),
    )
  )
    return null;
  const { withChoicesOf } = await import('../lib/stored-send-settings');
  const modelConfig = mergeAgentModelConfig(
    stored.modelConfig,
    send.modelConfig ?? {},
  );
  try {
    return withChoicesOf(
      {
        ...send,
        ...(Object.keys(modelConfig).length > 0 && { modelConfig }),
        ...((send.selectedRepoId ?? stored.selectedRepoId) !== undefined && {
          selectedRepoId: send.selectedRepoId ?? stored.selectedRepoId,
        }),
      },
      settings,
    );
  } catch (error) {
    if (
      error instanceof Error &&
      error.name === 'MessageRefusedBeforeSaveError'
    )
      return null;
    throw error;
  }
}

type SendCommand = Extract<
  ChatCommandRequest['command'],
  { type: 'chat.send_message' }
>;

interface ChatTarget {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface RemoteSendHost {
  readonly runsInMain: (send: ChatSendMessageRequest) => Promise<boolean>;
  readonly attachmentRefusal: (
    send: ChatSendMessageRequest,
  ) => Promise<string | null>;
  readonly splitLocked: (
    projectId: string,
    worktreeId: string,
  ) => string | null | Promise<string | null>;
  readonly terminalDriven: (target: {
    readonly projectId: string;
    readonly worktreeId: string;
    readonly tab: PersistedChatTab;
  }) => Promise<boolean>;
  readonly withStoredSendSettings: (
    send: ChatSendMessageRequest,
  ) => Promise<ChatSendMessageRequest>;
  readonly onChatsAgent: (
    send: ChatSendMessageRequest,
  ) => Promise<ChatSendMessageRequest>;
  readonly folderAway: (
    projectId: string,
    worktreeId: string,
  ) => Promise<boolean>;
  readonly stopsBackgroundWork: (
    send: ChatSendMessageRequest,
  ) => Promise<boolean>;
  readonly prepareModel: (
    send: ChatSendMessageRequest,
    canCommit: ChatPairingCheck,
  ) => Promise<ChatSendMessageRequest>;
  readonly sentMessage: (
    target: ChatTarget,
    userMessageId: string,
  ) => Promise<'sent' | 'undecided' | 'none'>;
  readonly heldMessage: (
    target: ChatTarget,
    userMessageId: string,
  ) => Promise<boolean>;
  readonly mainHostedRunning: (target: ChatTarget) => Promise<boolean>;
  readonly waits: (send?: ChatSendMessageRequest) => Promise<boolean>;
  readonly sessionEnded: (bridge: VoiceBridgeIdentity) => Promise<boolean>;
  readonly agentPaired: (agent: ExternalAgentSender) => Promise<boolean>;
  readonly bridge: (
    canCommit: ChatPairingCheck,
  ) => Promise<VoiceBridgeIdentity>;
  readonly servesOutsideAgents: (answers: boolean) => Promise<boolean>;
  readonly routedToDaemon: (
    send: ChatSendMessageRequest,
  ) => Promise<DaemonRoutedPlan | undefined>;
  readonly botSend?: (
    send: ChatSendMessageRequest,
    canCommit: ChatPairingCheck,
  ) => Promise<'applied' | 'already_applied'>;
  readonly prepare: (
    send: ChatSendMessageRequest,
    options: {
      canCommit: ChatPairingCheck;
      onTurnAccepted: () => void;
      beforeWaiting: () => Promise<void>;
      behindTurn?: true;
    },
    bridge: VoiceBridgeIdentity | undefined,
  ) => Promise<MainHostedDispatch | ChatSendMessageResult>;
  readonly run: (
    dispatch: MainHostedDispatch,
    canCommit: ChatPairingCheck,
  ) => Promise<void>;
}

const sendsInFlight = new Map<string, Promise<ChatCommandResult>>();

type ModelPreparer = RemoteSendHost['prepareModel'];
let installedModelPreparer: ModelPreparer | null = null;

export function setRemoteChatSendModelPreparer(
  prepare: ModelPreparer | null,
): void {
  installedModelPreparer = prepare;
}

type BotSender = NonNullable<RemoteSendHost['botSend']>;
let installedBotSender: BotSender | null = null;

export function setRemoteChatBotSender(send: BotSender | null): void {
  installedBotSender = send;
}

const MAIN_HOST: RemoteSendHost = {
  botSend: (send, canCommit) =>
    installedBotSender
      ? installedBotSender(send, canCommit)
      : Promise.reject(
          canopyCapabilityUnavailableError(REMOTE_SEND_BOT_UNSERVED_REASON),
        ),
  runsInMain: async (send) =>
    (
      await import('./daemon-chat-provider-event-route')
    ).isMainHostedForwardRoute({ send }),
  attachmentRefusal: async (send) => {
    const { assertOpeningFiles } =
      await import('../services/main-hosted-send-checks');
    try {
      assertOpeningFiles(send);
      return null;
    } catch (error) {
      const reason = refusalReasonOf(error);
      if (reason === null) throw error;
      return reason;
    }
  },
  splitLocked: async (projectId, worktreeId) => {
    const { assertWorktreeChatSendNotSplitLocked } =
      await import('../services/chat-service');
    try {
      assertWorktreeChatSendNotSplitLocked(projectId, worktreeId);
      return null;
    } catch (error) {
      return error instanceof Error ? error.message : REMOTE_SEND_CHAT_REASON;
    }
  },
  terminalDriven: async (target) =>
    (await import('../lib/terminal-driven-chat')).doesTerminalHoldSend(target),
  withStoredSendSettings: async (send) =>
    (await import('../lib/stored-send-settings')).withStoredSendSettings(send),
  onChatsAgent: async (send) => {
    const { isCoworkWorkspace } = await import('../lib/workspace-registry');
    if (!isCoworkWorkspace(send.projectId)) return send;
    return (await import('../services/moved-cowork-chat')).onChatsAgent(send);
  },
  folderAway: async (projectId, worktreeId) => {
    const { assertCoworkChatRootPresent } =
      await import('../lib/cowork-folder-guard');
    try {
      await assertCoworkChatRootPresent(projectId, worktreeId);
      return false;
    } catch (error) {
      logMainProcessWarn(
        "[remote-chat-send] The folder of another computer's message can't be reached",
        error instanceof Error ? error.name : 'unknown error',
      );
      return true;
    }
  },
  stopsBackgroundWork: async (send) => {
    const [{ withMainHostedChatReads }, { sendStopsBackgroundWork }] =
      await Promise.all([
        import('../lib/chat-tabs-reader'),
        import('../lib/turn-session-reuse'),
      ]);
    return withMainHostedChatReads(send, () => sendStopsBackgroundWork(send));
  },
  prepareModel: (send, canCommit) =>
    installedModelPreparer
      ? installedModelPreparer(send, canCommit)
      : Promise.reject(canopyCapabilityUnavailableError()),
  heldMessage: async (target, userMessageId) => {
    const [{ mainHostedTurnFor }, { holdsDaemonLaunch }] = await Promise.all([
      import('./daemon-chat-provider-event-route'),
      import('./daemon-chat-send-launch'),
    ]);
    const turn = mainHostedTurnFor(target, userMessageId);
    return (
      (turn !== undefined && (turn.isClaimed || turn.promptSaved)) ||
      holdsDaemonLaunch(target, userMessageId)
    );
  },
  sentMessage: async (target, userMessageId) => {
    const [
      { mainHostedTurnFor, wasPairedMessageOpened, wasPairedMessageQueued },
      { holdsDaemonLaunch },
      { pairedMessageInChat },
    ] = await Promise.all([
      import('./daemon-chat-provider-event-route'),
      import('./daemon-chat-send-launch'),
      import('./paired-message-in-chat'),
    ]);
    const message = { ...target, userMessageId };
    const turn = mainHostedTurnFor(target, userMessageId);
    if (turn?.wasOpened || wasPairedMessageOpened(message)) return 'sent';
    const waits = async (): Promise<boolean> =>
      wasPairedMessageQueued(message) &&
      (await pairedMessageInChat(message)) === 'held';
    if (turn !== undefined) {
      if (turn.endedAs === 'withdrawn')
        return (await waits()) ? 'sent' : 'none';
      if (turn.handedOff || turn.endedAs !== undefined) return 'sent';
      if (turn.promptSaved || turn.isClaimed) return 'undecided';
    }
    return holdsDaemonLaunch(target, userMessageId) || (await waits())
      ? 'sent'
      : 'none';
  },
  mainHostedRunning: async (target) =>
    (await import('./daemon-chat-provider-event-route')).runningMainHostedTurn(
      target,
      { includePending: true },
    ) !== undefined,
  waits: async (send) =>
    send
      ? (await import('../services/chat-service')).waitsForOffer(send, true)
      : (await import('./daemon-chat-main-hosted-peer')).pairedSendsWait(),
  sessionEnded: async (bridge) =>
    (await import('../voice/voice-bridge')).pairingStateOf(bridge).state ===
    'other_run',
  agentPaired: async ({ connectionId }) =>
    (await import('../voice/voice-bridge')).agentPairingHolds(connectionId),
  bridge: async (canCommit) =>
    (await import('./daemon-chat-main-hosted-bridge')).initiatingBridge(
      canCommit,
    ),
  servesOutsideAgents: async (answers) => {
    const { daemonAnswersOlderThan, daemonSendsOlderThan } =
      await import('./settings-agent-variables');
    return !(await (answers
      ? daemonAnswersOlderThan(CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION)
      : daemonSendsOlderThan(CORE_CHAT_MESSAGE_SEND_OUTSIDE_AGENT_REVISION)));
  },
  routedToDaemon: async (send) => {
    const { isMemoryHoldActive } = await import('../lib/memory-hold');
    return isMemoryHoldActive()
      ? undefined
      : (
          await import('../services/plan-daemon-send')
        ).pairedMessageRoutedToDaemon(send);
  },
  prepare: async (send, options, bridge) =>
    (await import('../services/chat-service')).prepareMainHostedDispatch(
      send,
      options,
      bridge,
    ),
  run: async (dispatch, canCommit) => {
    await (
      await import('../services/chat-service')
    ).dispatchLocalWorktreeChatMessage(
      dispatch.request,
      canCommit,
      false,
      undefined,
      undefined,
      dispatch,
    );
  },
};

export async function wasRemoteMessageSent(
  send: ChatTarget & { readonly userMessageId: string },
): Promise<boolean> {
  return (
    (await deps.host.sentMessage(
      {
        projectId: send.projectId,
        worktreeId: send.worktreeId,
        chatId: send.chatId,
      },
      send.userMessageId,
    )) === 'sent'
  );
}

type SentMessage = ChatTarget & {
  readonly commandId: string;
  readonly userMessageId: string;
};

const sendKeyOf = (send: ChatTarget & { userMessageId: string }): string =>
  JSON.stringify([
    send.projectId,
    send.worktreeId,
    send.chatId,
    send.userMessageId,
  ]);

async function answerFromChat(
  send: SentMessage,
  canCommit: ChatPairingCheck,
  failure?: unknown,
): Promise<ChatCommandResult | null> {
  const { commandId, projectId, worktreeId, chatId, userMessageId } = send;
  const refused = (reason: string): ChatCommandResult => ({
    commandId,
    revision: 0,
    outcome: 'rejected',
    reason,
  });
  const found = await refusedSendAnswer(
    { projectId, worktreeId, chatId, userMessageId },
    failure,
  );
  if (canCommit() !== true) return refused(REMOTE_SEND_REVOKED_REASON);
  if (!found) return null;
  if (found.kind === 'may_have_reached') throw pairedSendError(found.reason);
  if (found.kind !== 'accepted') return refused(found.reason);
  return {
    commandId,
    revision: 0,
    outcome: 'already_applied',
    entityId: chatId,
    messageId: userMessageId,
  };
}

async function answerUnchecked(
  send: SentMessage,
  canCommit: ChatPairingCheck,
  error: unknown,
): Promise<ChatCommandResult> {
  logMainProcessWarn(
    "[remote-chat-send] Couldn't check another computer's message",
    error,
  );
  const answer = await answerFromChat(send, canCommit, error);
  if (answer) return answer;
  throw pairedSendError(
    isServiceBusy(error) &&
      !mayBeSavedBefore({
        chatId: send.chatId,
        messageId: send.userMessageId,
      })
      ? SERVICE_BUSY_SEND_MESSAGE
      : REMOTE_SEND_UNCONFIRMED_REASON,
  );
}

export async function answerUnresolvedMentions(
  send: SentMessage,
  canCommit: ChatPairingCheck,
  cause: { readonly error: unknown; readonly gone: boolean },
): Promise<ChatCommandResult | null> {
  const earlier = await deps.host.sentMessage(
    {
      projectId: send.projectId,
      worktreeId: send.worktreeId,
      chatId: send.chatId,
    },
    send.userMessageId,
  );
  if (earlier === 'undecided' || sendsInFlight.has(sendKeyOf(send)))
    throw pairedSendError(REMOTE_SEND_STARTING_REASON);
  return cause.gone
    ? answerFromChat(send, canCommit)
    : answerUnchecked(send, canCommit, cause.error);
}

export interface RemoteChatSendDeps {
  readonly readSettings: typeof readHostedTurnSettings;
  readonly host: RemoteSendHost;
}

const DEFAULT_DEPS: RemoteChatSendDeps = {
  readSettings: async (target) => {
    const { readHostedTurnSettings: read } =
      await import('./daemon-chat-hosted-turn-settings');
    return read(target);
  },
  host: MAIN_HOST,
};
let deps: RemoteChatSendDeps = DEFAULT_DEPS;

export function setRemoteChatSendDeps(
  next: {
    readonly readSettings?: RemoteChatSendDeps['readSettings'];
    readonly host?: Partial<RemoteSendHost>;
  } | null,
): void {
  deps =
    next === null
      ? DEFAULT_DEPS
      : {
          readSettings: next.readSettings ?? DEFAULT_DEPS.readSettings,
          host: { ...MAIN_HOST, ...next.host },
        };
}

const SEND_FIELDS: ReadonlySet<string> = new Set([
  'type',
  'chatId',
  'userMessageId',
  'text',
  'inputMode',
  'sendWhileRunning',
  'steerTurnId',
]);

function startsApprovedPlan(
  { command }: ChatCommandRequest,
  from: ReturnType<typeof remoteSettingsCallerOf>,
): boolean {
  return (
    command.type === 'chat.send_message' &&
    command.trackedPlanImplementation !== undefined &&
    command.planReviewApproval === undefined &&
    (from === 'paired' || from === 'one_window')
  );
}

const planSettingsRead = ({
  answered,
  unreadable,
}: Extract<HostedTurnSettings, { status: 'read' }>): boolean =>
  PLAN_SETTINGS.every(
    (field) => answered.includes(field) && !unreadable.includes(field),
  );

function unapprovedPlanReason(
  settings: Extract<HostedTurnSettings, { status: 'read' }>,
  command: SendCommand,
): string | null {
  if (approvedPlanHeld(settings, command)) return null;
  if (!planSettingsRead(settings)) return REMOTE_SEND_SETTINGS_UNREAD_REASON;
  const { stored } = settings;
  const plan = command.trackedPlanImplementation;
  if (
    stored.trackedPlanId !== plan?.planId ||
    stored.latestRevisionNumber !== plan?.revisionNumber
  )
    return REMOTE_SEND_PLAN_REASON;
  if (
    stored.trackedPlanSource === 'opencode' ||
    stored.trackedPlanSource === 'cursor'
  )
    return REMOTE_SEND_PLAN_KIND_REASON;
  if (
    stored.trackedPlanReviewStatus === 'pending' ||
    stored.pendingPlanExit ||
    stored.pendingPlanExitRequestId
  )
    return REMOTE_SEND_PLAN_WAITING_REASON;
  if (stored.trackedPlanReviewStatus === 'dismissed')
    return REMOTE_SEND_PLAN_DISMISSED_REASON;
  return stored.trackedPlanReviewStatus === 'approved'
    ? REMOTE_SEND_PLAN_REASON
    : REMOTE_SEND_PLAN_NEVER_APPROVED_REASON;
}

async function comesFromFullWindow(
  request: ChatCommandRequest,
  options: DispatchOptions,
): Promise<boolean> {
  const bridgeId = remoteBridgeOfCaller(options.caller)?.bridgeId;
  if (
    typeof bridgeId !== 'number' ||
    remoteSettingsCallerOf(request, options) !== 'paired'
  )
    return false;
  const { remoteBridgeIsFullControl } =
    await import('../remote-control/host/bridge-window');
  return remoteBridgeIsFullControl({ id: bridgeId });
}

async function fullWindowPlanReason(
  { projectId, worktreeId }: ChatTarget,
  settings: Extract<HostedTurnSettings, { status: 'read' }>,
  command: SendCommand,
): Promise<string | null> {
  const plan = command.trackedPlanImplementation;
  if (plan?.userMessageId !== command.userMessageId)
    return REMOTE_SEND_PLAN_REASON;
  if (!planSettingsRead(settings)) return REMOTE_SEND_SETTINGS_UNREAD_REASON;
  const { getTrackedPlan } = await import('../lib/plan-persistence');
  const record = await getTrackedPlan(projectId, worktreeId, plan.planId).catch(
    () => undefined,
  );
  if (record === undefined) return REMOTE_SEND_SETTINGS_UNREAD_REASON;
  const { trackedPlanId, planMode } = settings.stored;
  if (trackedPlanId !== plan.planId) {
    const { wasPlanCreatedOutsideChats } =
      await import('@canopy/core-runtime/plans');
    if (
      trackedPlanId !== undefined ||
      planMode === true ||
      !record ||
      !wasPlanCreatedOutsideChats(record)
    )
      return REMOTE_SEND_OTHER_PLAN_REASON;
  }
  if (record?.latestRevisionNumber !== plan.revisionNumber)
    return REMOTE_SEND_PLAN_REASON;
  if (record.reviewStatus !== 'approved')
    return record.reviewStatus === 'dismissed'
      ? REMOTE_SEND_PLAN_DISMISSED_REASON
      : REMOTE_SEND_PLAN_WAITING_REASON;
  return record.source === 'cursor' ? REMOTE_SEND_PLAN_KIND_REASON : null;
}

function approvedPlanHeld(
  settings: Extract<HostedTurnSettings, { status: 'read' }>,
  command: SendCommand,
): boolean {
  const { stored } = settings;
  const plan = command.trackedPlanImplementation;
  return (
    plan !== undefined &&
    plan.userMessageId === command.userMessageId &&
    planSettingsRead(settings) &&
    stored.trackedPlanId === plan.planId &&
    stored.latestRevisionNumber === plan.revisionNumber &&
    stored.trackedPlanReviewStatus === 'approved' &&
    stored.trackedPlanSource !== 'opencode' &&
    stored.trackedPlanSource !== 'cursor' &&
    !stored.pendingPlanExit &&
    !stored.pendingPlanExitRequestId
  );
}

function maySetPlanMode(request: ChatCommandRequest): boolean {
  return (
    !isBotProjectId(request.projectId) &&
    typeof Reflect.get(request.command, 'planMode') === 'boolean'
  );
}

const PAIRED_SEND_SETTINGS = [
  'planMode',
  'modelConfig',
  'codexProposalMode',
  'selectedRepoId',
] as const;
const PAIRED_SEND_FILES = ['attachmentPaths'] as const;

function pairedSendSettings(
  request: ChatCommandRequest,
  options: DispatchOptions,
  withoutLevel = false,
): ChatTabSettingsPatch | undefined {
  const { command } = request;
  if (
    command.type !== 'chat.send_message' ||
    remoteSettingsCallerOf(request, options) !== 'paired'
  )
    return undefined;
  const { thinkingLevel, ...config } = command.modelConfig ?? {};
  const modelConfig =
    withoutLevel || thinkingLevel === undefined
      ? config
      : { ...config, thinkingLevel };
  const patch: ChatTabSettingsPatch = {
    ...(command.planMode !== undefined && { planMode: command.planMode }),
    ...(Object.keys(modelConfig).length > 0 && { modelConfig }),
    ...(command.codexProposalMode !== undefined && {
      proposalMode: command.codexProposalMode,
    }),
    ...(command.selectedRepoId !== undefined && {
      selectedRepoId:
        command.selectedRepoId === WORKSPACE_ROOT_REPO_ID
          ? null
          : command.selectedRepoId,
    }),
  };
  return Object.keys(patch).length > 0 ? patch : undefined;
}

const DEFAULT_CHAT_LEVEL = 'high';

function hasSettings(
  {
    stored,
    answered,
    unreadable,
  }: Extract<HostedTurnSettings, { status: 'read' }>,
  level: string,
  named: ChatTabSettingsPatch | undefined,
): boolean {
  if (!named) return true;
  const known = (field: HostedTurnField): boolean =>
    answered.includes(field) && !unreadable.includes(field);
  const { planMode, proposalMode, selectedRepoId, modelConfig } = named;
  const speed = readCodexSpeedRecord(modelConfig);
  return (
    (planMode === undefined ||
      (known('planMode') && planMode === (stored.planMode === true))) &&
    (proposalMode === undefined ||
      (known('proposalMode') &&
        proposalMode === (stored.proposalMode ?? 'optional'))) &&
    (selectedRepoId === undefined ||
      (known('selectedRepoId') &&
        selectedRepoId === (stored.selectedRepoId ?? null))) &&
    (modelConfig === undefined ||
      (known('modelConfig') &&
        (modelConfig.thinkingLevel ?? level) === level &&
        (modelConfig.contextWindow === undefined ||
          modelConfig.contextWindow ===
            (stored.modelConfig?.contextWindow ?? 'model-default')) &&
        (speed === undefined ||
          speed ===
            (readCodexSpeedRecord(
              stored.modelConfig,
              stored.codexFastModeEnabled,
            ) ?? DEFAULT_CODEX_SPEED))))
  );
}

function keyReused(result: ChatCommandResult | undefined): boolean {
  return (
    result?.outcome === 'conflict' &&
    result.reason === CHAT_COMMAND_KEY_REUSED_REASON
  );
}

async function saveSendSettings(
  request: ChatCommandRequest,
  options: DispatchOptions,
  level: string,
  save: (patch: ChatTabSettingsPatch) => Promise<ChatCommandResult>,
): Promise<ChatCommandResult | undefined> {
  const { command } = request;
  const named =
    command.type === 'chat.send_message'
      ? command.modelConfig?.thinkingLevel
      : undefined;
  const full = pairedSendSettings(request, options);
  if (named === undefined) return full && save(full);
  const rest = pairedSendSettings(request, options, true);
  const [first, other] = named === level ? [rest, full] : [full, rest];
  if (!first) return undefined;
  const saved = await save(first).catch((error: unknown) => {
    if (
      other &&
      error instanceof CanopyOperationError &&
      error.payload.kind === 'conflict' &&
      error.payload.message === CHAT_COMMAND_KEY_REUSED_REASON
    )
      return undefined;
    throw error;
  });
  return other && (saved === undefined || keyReused(saved))
    ? save(other)
    : saved;
}

type DispatchOptions = Pick<
  DispatchChatCommandOptions,
  'caller' | 'executionOptions' | 'publishGuardId' | 'pairedMentions'
>;

export function isRemoteChatSend(
  request: ChatCommandRequest,
  options: DispatchOptions,
): boolean {
  const { command } = request;
  const from = remoteSettingsCallerOf(request, options);
  return (
    command.type === 'chat.send_message' &&
    from !== undefined &&
    (startsApprovedPlan(request, from) ||
      (command.trackedPlanImplementation === undefined &&
        command.planReviewApproval === undefined))
  );
}

export function remoteChatSendRefusalReason(
  request: ChatCommandRequest,
  options: DispatchOptions,
): string | null {
  const from = remoteSettingsCallerOf(request, options);
  if (from === undefined || !options.caller.grants.includes('core.chat.write'))
    return REMOTE_SEND_GRANT_REASON;
  const { command } = request;
  const hostedSession = from === 'hosted' || from === 'channel';
  if (hostedSession && !('agentSent' in command && command.agentSent))
    return REMOTE_SEND_HOSTED_REASON;
  if (
    Object.keys(command).some(
      (field) =>
        !SEND_FIELDS.has(field) &&
        !(
          hostedSession &&
          (field === 'agentSent' ||
            (field === 'planMode' && maySetPlanMode(request)))
        ) &&
        !(
          from === 'paired' &&
          [...PAIRED_SEND_SETTINGS, ...PAIRED_SEND_FILES].some(
            (allowed) => allowed === field,
          )
        ) &&
        !(options.pairedMentions && field === 'fileReferences') &&
        !(
          field === 'trackedPlanImplementation' &&
          startsApprovedPlan(request, from)
        ),
    ) ||
    (hostedSession && outsideAgentOf(command) === null)
  )
    return REMOTE_SEND_FIELD_REASON;
  return options.executionOptions?.canCommitSend?.() === true
    ? null
    : REMOTE_SEND_REVOKED_REASON;
}

function outsideAgentOf(command: object): ExternalAgentSender | null {
  return parseExternalAgentSender(Reflect.get(command, 'agentSent'));
}

function unreadSettingsRefusal(settings: HostedTurnSettings): string | null {
  if (settings.status === 'missing') return REMOTE_SEND_CHAT_REASON;
  if (settings.status === 'read') return null;
  return settings.busy
    ? SERVICE_BUSY_SEND_MESSAGE
    : REMOTE_SEND_SETTINGS_UNREAD_REASON;
}

export function legacyEffortSendRefusal(
  settings: HostedTurnSettings,
): string | null {
  const unread = unreadSettingsRefusal(settings);
  if (unread !== null) return unread;
  if (
    settings.status !== 'read' ||
    !settings.answered.includes('modelConfig') ||
    settings.unreadable.includes('modelConfig')
  )
    return REMOTE_SEND_SETTINGS_UNREAD_REASON;
  return settings.stored.modelConfig?.thinkingLevel === 'persistent'
    ? LEGACY_PERSISTENT_EFFORT_REFUSAL
    : null;
}

function savedChatRefusal(tab: PersistedChatTab | undefined): string | null {
  return !tab || tab.kind === 'file' || tab.readOnly
    ? REMOTE_SEND_CHAT_REASON
    : null;
}

function isPersistentPromptCommand(
  command: SendCommand,
  tab: PersistedChatTab,
): boolean {
  return (
    tab.providerType === 'codex' &&
    (tab.executionHarness === undefined || tab.executionHarness === 'codex') &&
    isCodexPersistentComposerPrompt({ ...command, initiationSource: 'user' })
  );
}

const UNFINISHED_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export function remoteSendRequest(
  request: ChatCommandRequest,
  command: SendCommand,
  tab: PersistedChatTab,
  options: {
    remoteSenderLabel?: string;
    legacyCodexEffort?: true;
    agentSent?: ExternalAgentSender;
  },
): ChatSendMessageRequest {
  return {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: command.chatId,
    userMessageId: command.userMessageId,
    text: command.text,
    initiationSource: 'user',
    remoteInput: true,
    ...(options.agentSent
      ? { agentSent: options.agentSent }
      : options.remoteSenderLabel && {
          remoteSenderLabel: options.remoteSenderLabel,
        }),
    ...(options.legacyCodexEffort && { legacyCodexEffort: true }),
    ...(command.inputMode && { inputMode: command.inputMode }),
    ...(command.fileReferences !== undefined &&
      command.fileReferences.length > 0 && {
        fileReferences: command.fileReferences,
      }),
    ...(command.attachmentPaths !== undefined &&
      command.attachmentPaths.length > 0 && {
        attachmentPaths: command.attachmentPaths,
      }),
    ...(command.codexProposalMode !== undefined && {
      codexProposalMode: command.codexProposalMode,
    }),
    ...(command.selectedRepoId !== undefined && {
      selectedRepoId: command.selectedRepoId,
    }),
    ...(tab.transcript?.committedMessageCount === 0 && {
      startsNewTrackedChat: true,
    }),
    ...(tab.model && { model: tab.model }),
    ...(tab.providerType && { providerType: tab.providerType }),
    ...(tab.executionHarness && { executionHarness: tab.executionHarness }),
    ...(tab.thinkingLevel &&
      command.modelConfig?.thinkingLevel === undefined && {
        thinkingLevel: tab.thinkingLevel,
      }),
    ...((tab.modelConfig ?? command.modelConfig) && {
      modelConfig: mergeAgentModelConfig(
        tab.modelConfig,
        command.modelConfig ?? {},
      ),
    }),
    ...(tab.modelSelectionMode === 'auto' && {
      modelSelectionMode: 'auto' as const,
    }),
    ...((command.planMode ?? tab.planMode) !== undefined && {
      planMode: command.planMode ?? tab.planMode,
    }),
    ...(tab.interfaceMode && { interfaceMode: tab.interfaceMode }),
  };
}

function promptNotSentReasonOf(error: unknown): string | null {
  if (
    !(error instanceof Error) ||
    error.name !== 'MainHostedPromptNotSentError'
  )
    return null;
  const code = readErrorClassification(error)?.code;
  if (
    code !== 'external.chat_message_saved_not_sent' &&
    code !== 'external.chat_message_not_sent'
  )
    return null;
  const { title, description } = getAppErrorDefinition(code).copy;
  return `${title} ${description}`;
}

function refusalReasonOf(error: unknown): string | null {
  if (error instanceof Error && error.name === 'ChatTurnBusyError')
    return REMOTE_SEND_BUSY_REASON;
  if (error instanceof LegacyEffortRefusal)
    return LEGACY_PERSISTENT_EFFORT_REFUSAL;
  if (
    error instanceof Error &&
    (error.name === 'MessageRefusedBeforeSaveError' ||
      error.name === 'ModelHarnessAssignmentsRefusedBeforeSaveError')
  )
    return error.message;
  const notSent = promptNotSentReasonOf(error);
  if (notSent !== null) return notSent;
  if (error instanceof CanopyOperationError) {
    const details: unknown = error.payload.details;
    if (
      typeof details === 'object' &&
      details !== null &&
      'reason' in details &&
      details.reason === 'main_hosted_unserved'
    )
      return REMOTE_SEND_UNSERVED_REASON;
  }
  return error instanceof CanopyOperationError ? error.message : null;
}

const WORDED_REFUSALS: ReadonlySet<string> = new Set([
  'PlanSendRefusal',
  'WorkflowChatSendRefusedError',
]);

const unsentReasonOf = (error: unknown): string | null =>
  saysServiceBusy(error) ? SERVICE_BUSY_SEND_MESSAGE : refusalReasonOf(error);

export function definiteRefusalOf(error: unknown): string | null {
  if (error instanceof Error && WORDED_REFUSALS.has(error.name))
    return error.message;
  if (error instanceof CanopyOperationError && !isDefinite(error)) return null;
  return refusalReasonOf(error);
}

function refusal(reason: string): CanopyOperationError {
  return canopyCapabilityUnavailableError(reason);
}

const TERMINAL_STARTED = 'remote_send_terminal_started';

function terminalStartedRefusal(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message: REMOTE_SEND_TERMINAL_REASON,
    details: { reason: TERMINAL_STARTED },
    retry: { kind: 'never' },
  });
}

function savedTurnFailureReason(error: unknown): string {
  if (error instanceof CanopyOperationError) {
    const details: unknown = error.payload.details;
    if (typeof details === 'object' && details !== null) {
      if ('setup' in details && details.setup === 'failed')
        return REMOTE_SEND_SETUP_FAILED_REASON;
      if ('reason' in details && details.reason === TERMINAL_STARTED)
        return REMOTE_SEND_TERMINAL_STARTED_REASON;
    }
  }
  const reason = refusalReasonOf(error);
  return reason !== null && REMOTE_SEND_SHOWN_FAILURE_REASONS.has(reason)
    ? reason
    : REMOTE_SEND_NOT_RUN_REASON;
}

export const REMOTE_SEND_SHOWN_FAILURE_REASONS: ReadonlySet<string> = new Set([
  REMOTE_SEND_SETUP_FAILED_REASON,
  REMOTE_SEND_TERMINAL_STARTED_REASON,
  REMOTE_SEND_BUSY_REASON,
  REMOTE_SEND_UNSERVED_REASON,
  REMOTE_SEND_CHAT_REASON,
  REMOTE_SEND_SETTINGS_UNREAD_REASON,
  REMOTE_SEND_FILE_REASON,
  LEGACY_PERSISTENT_EFFORT_REFUSAL,
]);

async function withdrawsSavedTurn(
  error: unknown,
  stopped: () => boolean,
  canCommit: ChatPairingCheck,
  startsPlan: boolean,
  sessionEnded: () => Promise<boolean>,
): Promise<boolean> {
  if (stopped()) return true;
  if (
    canCommit() !== true ||
    (error instanceof Error &&
      error.name === 'ChatSendAuthorizationRevokedError')
  )
    return startsPlan || !(await sessionEnded()) || stopped();
  if (!startsPlan || !(error instanceof CanopyOperationError)) return false;
  const details: unknown = error.payload.details;
  return (
    typeof details === 'object' &&
    details !== null &&
    'setup' in details &&
    details.setup === 'cancelled'
  );
}

async function endSavedTurnAsFailed(
  turn: MainHostedTurn,
  request: ChatSendMessageRequest,
  reason: string,
  settle: (outcome: 'failed') => Promise<void>,
): Promise<void> {
  turn.markPromptNotHandedOver();
  try {
    if (!turn.isClaimed)
      await turn.claim({ stagedPrompt: { original_text: request.text } });
  } catch (error) {
    logMainProcessWarn(
      "[remote-chat-send] Another computer's failed turn could not be claimed to show why",
      error,
    );
    return;
  }
  try {
    if (!turn.errorStored)
      await turn.forward({
        data: { type: 'error', error: reason },
        mutationId: `remote-send-failed:${request.chatId}:${request.userMessageId}`,
      });
  } catch (error) {
    logMainProcessWarn(
      "[remote-chat-send] Another computer's failed turn did not take its reason",
      error,
    );
  }
  try {
    await settle('failed');
  } catch (error) {
    logMainProcessWarn(
      "[remote-chat-send] Another computer's failed turn could not be ended",
      error,
    );
  }
}

type RemoteSendOptions = DispatchOptions & {
  readonly readChat: () => Promise<{
    readonly tab: PersistedChatTab | undefined;
    readonly runtimeStatus: string | undefined;
  }>;
  readonly releaseAdmission: () => void;
  readonly savePlanMode: (
    chatId: string,
    userMessageId: string,
    planMode: boolean,
  ) => Promise<ChatCommandResult>;
  readonly saveMessageSettings: (
    chatId: string,
    userMessageId: string,
    patch: ChatTabSettingsPatch,
  ) => Promise<ChatCommandResult>;
};

const MAX_WITHDRAWN_STARTS = 256;
const withdrawnStarts = new Map<string, string>();

const withdrawnStartKey = (
  { projectId, worktreeId }: ChatCommandRequest,
  { chatId, userMessageId }: SendCommand,
): string => sendKeyOf({ projectId, worktreeId, chatId, userMessageId });

function startsAfterWithdrawal(
  request: ChatCommandRequest,
  command: SendCommand,
): void {
  withdrawnStarts.set(
    withdrawnStartKey(request, command),
    `plan-implementation-${randomUUID()}`,
  );
  const [oldest] = withdrawnStarts.keys();
  if (withdrawnStarts.size > MAX_WITHDRAWN_STARTS && oldest !== undefined)
    withdrawnStarts.delete(oldest);
}

export async function dispatchRemoteChatSend(
  request: ChatCommandRequest,
  options: RemoteSendOptions,
): Promise<ChatCommandResult> {
  const { command } = request;
  if (
    command.type !== 'chat.send_message' ||
    !command.trackedPlanImplementation
  )
    return dispatchNamedSend(request, options);
  let named = command;
  for (;;) {
    const next = withdrawnStarts.get(withdrawnStartKey(request, named));
    if (next === undefined || !named.trackedPlanImplementation) break;
    named = {
      ...named,
      userMessageId: next,
      trackedPlanImplementation: {
        ...named.trackedPlanImplementation,
        userMessageId: next,
      },
    };
  }
  const answer = await dispatchNamedSend(
    { ...request, command: named },
    options,
  );
  return answer.messageId === undefined
    ? answer
    : { ...answer, messageId: command.userMessageId };
}

async function dispatchNamedSend(
  request: ChatCommandRequest,
  options: RemoteSendOptions,
): Promise<ChatCommandResult> {
  const { command } = request;
  if (command.type !== 'chat.send_message') return sendOnce(request, options);
  const key = sendKeyOf({
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: command.chatId,
    userMessageId: command.userMessageId,
  });
  const earlier = sendsInFlight.get(key);
  const holdKey = (send: Promise<ChatCommandResult>): void => {
    if (sendsInFlight.has(key)) return;
    sendsInFlight.set(key, send);
    void send
      .finally(() => {
        if (sendsInFlight.get(key) === send) sendsInFlight.delete(key);
      })
      .catch(() => undefined);
  };
  if (!earlier) {
    const mine = sendOnce(request, options);
    holdKey(mine);
    return mine;
  }
  options.releaseAdmission();
  let holder: Promise<ChatCommandResult> | undefined = earlier;
  while (holder) {
    const before = remoteChatSendRefusalReason(request, options);
    if (before !== null) return remoteSettingsRefusal(request, before);
    const answer = await holder.catch(() => undefined);
    const after = remoteChatSendRefusalReason(request, options);
    if (after !== null) return remoteSettingsRefusal(request, after);
    if (
      answer?.outcome === 'applied' ||
      answer?.outcome === 'already_applied'
    ) {
      const earlierSend = await deps.host.sentMessage(
        {
          projectId: request.projectId,
          worktreeId: request.worktreeId,
          chatId: command.chatId,
        },
        command.userMessageId,
      );
      if (earlierSend === 'sent')
        return answerOf(request, command, 'already_applied');
      if (earlierSend === 'undecided')
        throw pairedSendError(REMOTE_SEND_STARTING_REASON);
    }
    const next = sendsInFlight.get(key);
    holder = next === holder ? undefined : next;
  }
  const mine = sendOnce(request, options);
  holdKey(mine);
  return mine;
}

function answerOf(
  request: ChatCommandRequest,
  command: SendCommand,
  outcome: 'applied' | 'already_applied',
): ChatCommandResult {
  return {
    commandId: request.commandId,
    revision: 0,
    outcome,
    entityId: command.chatId,
    messageId: command.userMessageId,
  };
}

const HOSTED_SESSION_CLIENT = 'hosted-session:';
const HOSTED_DEVICE_PRINCIPAL = 'remote-device:';

function hostedDeviceOf({
  principalId,
}: Pick<CanopyCallerDescriptor, 'principalId'>): string {
  if (!principalId.startsWith(HOSTED_DEVICE_PRINCIPAL))
    throw refusal(REMOTE_SEND_HOSTED_REASON);
  return principalId.slice(HOSTED_DEVICE_PRINCIPAL.length);
}

const UNCONFIRMED_BOT_SEND = 'HostedBotSendUnconfirmedError';
const CLOSED_BOT_CHAT = 'HostedBotChatClosedError';

interface SendChecks {
  fail?: ((error: unknown) => Promise<ChatCommandResult>) | undefined;
}

async function sendOnce(
  request: ChatCommandRequest,
  options: RemoteSendOptions,
): Promise<ChatCommandResult> {
  const checks: SendChecks = {};
  const answer = await asOneSend(() =>
    checkAndSend(request, options, checks).catch((error: unknown) => {
      if (!checks.fail) throw error;
      return checks.fail(error);
    }),
  );
  if (
    request.command.type === 'chat.send_message' &&
    request.command.trackedPlanImplementation
  ) {
    const { settlePlanApproval } =
      await import('../services/plan-approval-hold');
    await settlePlanApproval(request, options.caller, answer);
  }
  return answer;
}

async function checkAndSend(
  request: ChatCommandRequest,
  options: RemoteSendOptions,
  checks: SendChecks,
): Promise<ChatCommandResult> {
  const refuse = (reason: string): ChatCommandResult =>
    remoteSettingsRefusal(request, reason);
  const early = remoteChatSendRefusalReason(request, options);
  if (early !== null) return refuse(early);
  const { command } = request;
  if (command.type !== 'chat.send_message')
    return refuse(REMOTE_SEND_CHAT_REASON);
  const executionOptions = options.executionOptions ?? {};
  const canCommit = executionOptions.canCommitSend;
  if (!canCommit) return refuse(REMOTE_SEND_REVOKED_REASON);
  const { host } = deps;
  const { projectId, worktreeId } = request;
  const retired = retiredChatScopeReason(projectId, worktreeId);
  if (retired !== null) return refuse(retired);
  const target: ChatTarget = { projectId, worktreeId, chatId: command.chatId };
  const agentSent = outsideAgentOf(command) ?? undefined;
  if (agentSent && isBotProjectId(projectId)) {
    if (
      request.origin !== 'portal' ||
      !options.caller.clientInstanceId.startsWith(HOSTED_SESSION_CLIENT)
    )
      return refuse(REMOTE_SEND_FIELD_REASON);
    if (!host.botSend) return refuse(REMOTE_SEND_BOT_UNSERVED_REASON);
    options.releaseAdmission();
    let botAnswer: 'applied' | 'already_applied';
    try {
      botAnswer = await host.botSend(
        {
          projectId,
          worktreeId,
          chatId: command.chatId,
          userMessageId: command.userMessageId,
          text: command.text,
          initiationSource: 'user',
          remoteInput: true,
          agentSent,
          ...(executionOptions.legacyCodexEffort && {
            legacyCodexEffort: true,
          }),
          ...(command.inputMode && { inputMode: command.inputMode }),
        },
        canCommit,
      );
    } catch (error) {
      if (error instanceof Error && error.name === UNCONFIRMED_BOT_SEND)
        throw pairedSendError(REMOTE_SEND_UNCONFIRMED_REASON);
      if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
      if (error instanceof Error && error.name === CLOSED_BOT_CHAT)
        return {
          commandId: request.commandId,
          revision: 0,
          outcome: 'not_found',
        };
      const reason = refusalReasonOf(error);
      if (reason === null) throw error;
      return refuse(reason);
    }
    return answerOf(request, command, botAnswer);
  }
  if (isBotProjectId(projectId) || projectId === PIPELINE_EDITOR_PROJECT_ID)
    return refuse(REMOTE_SEND_CHAT_REASON);
  const answer = (outcome: 'applied' | 'already_applied'): ChatCommandResult =>
    answerOf(request, command, outcome);
  const earlierSend = await host.sentMessage(target, command.userMessageId);
  if (earlierSend === 'sent') return answer('already_applied');
  if (earlierSend === 'undecided')
    throw pairedSendError(REMOTE_SEND_STARTING_REASON);
  const message: SentMessage = {
    ...target,
    commandId: request.commandId,
    userMessageId: command.userMessageId,
  };
  const refuseNew = async (
    reason: string,
    failure: unknown = reason,
  ): Promise<ChatCommandResult> => {
    checks.fail = undefined;
    options.releaseAdmission();
    return (
      (await answerFromChat(message, canCommit, failure)) ?? refuse(reason)
    );
  };
  const failNew = (error: unknown): Promise<ChatCommandResult> => {
    checks.fail = undefined;
    options.releaseAdmission();
    return answerUnchecked(message, canCommit, error);
  };
  let chat: Awaited<ReturnType<typeof options.readChat>>;
  try {
    chat = await options.readChat();
  } catch (error) {
    return failNew(error);
  }
  checks.fail = (error): Promise<ChatCommandResult> => {
    const reason = unsentReasonOf(error);
    return reason === null ? failNew(error) : refuseNew(reason);
  };
  const { tab, runtimeStatus } = chat;
  const saved = savedChatRefusal(tab);
  if (saved !== null || !tab)
    return refuseNew(saved ?? REMOTE_SEND_CHAT_REASON);
  if (isPersistentPromptCommand(command, tab))
    return refuseNew(REMOTE_SEND_PERSISTENT_PROMPT_REASON);
  const settings = await deps.readSettings(target);
  if (settings.status !== 'read')
    return refuseNew(
      unreadSettingsRefusal(settings) ?? REMOTE_SEND_SETTINGS_UNREAD_REASON,
    );
  if (executionOptions.legacyCodexEffort === true) {
    const effort = legacyEffortSendRefusal(settings);
    if (effort !== null) return refuseNew(effort);
  }
  const plan = command.trackedPlanImplementation;
  const pairedSettings = pairedSendSettings(request, options);
  const chatLevel =
    settings.stored.modelConfig?.thinkingLevel ??
    tab.thinkingLevel ??
    DEFAULT_CHAT_LEVEL;
  const settingsHeld = hasSettings(settings, chatLevel, pairedSettings);
  const mayWait = async (message?: ChatSendMessageRequest): Promise<boolean> =>
    !plan && !agentSent && settingsHeld && host.waits(message);
  const behindTurn =
    (runtimeStatus !== undefined &&
      UNFINISHED_RUNTIME_STATUSES.has(runtimeStatus)) ||
    (await host.mainHostedRunning(target));
  if (behindTurn && !(await mayWait()))
    return refuseNew(REMOTE_SEND_BUSY_REASON);
  const terminalTab: PersistedChatTab = {
    ...tab,
    ...(settings.stored.sdkSessionId !== undefined && {
      sdkSessionId: settings.stored.sdkSessionId,
    }),
  };
  const terminalRefusal = async (fresh = false): Promise<string | null> => {
    let checked = terminalTab;
    if (fresh) {
      const { tab: now } = await options.readChat();
      const saved = savedChatRefusal(now);
      if (saved !== null || !now) return saved ?? REMOTE_SEND_CHAT_REASON;
      const stored = await deps.readSettings(target);
      if (stored.status !== 'read')
        return (
          unreadSettingsRefusal(stored) ?? REMOTE_SEND_SETTINGS_UNREAD_REASON
        );
      checked = {
        ...now,
        ...(stored.stored.sdkSessionId !== undefined && {
          sdkSessionId: stored.stored.sdkSessionId,
        }),
      };
    }
    return (await host.terminalDriven({ projectId, worktreeId, tab: checked }))
      ? REMOTE_SEND_TERMINAL_REASON
      : null;
  };
  const fullWindow =
    plan !== undefined && (await comesFromFullWindow(request, options));
  if (plan) {
    const inTerminal = await terminalRefusal();
    if (inTerminal !== null) return refuseNew(inTerminal);
    const unapproved = fullWindow
      ? await fullWindowPlanReason(target, settings, command)
      : unapprovedPlanReason(settings, command);
    if (unapproved !== null) return refuseNew(unapproved);
  }
  if (plan && (settings.stored.planMode === true || command.planMode === true))
    return refuseNew(REMOTE_SEND_PLAN_IN_PLAN_MODE_REASON);
  let send = remoteSendRequest(request, command, tab, {
    ...(agentSent && { agentSent }),
    ...(executionOptions.remoteSenderLabel && {
      remoteSenderLabel: executionOptions.remoteSenderLabel,
    }),
    ...(executionOptions.legacyCodexEffort && { legacyCodexEffort: true }),
  });
  const held = heldAgentAnswer(send);
  const named = await namedRequest(send, settings);
  if (!named) return refuseNew(REMOTE_SEND_SETTINGS_UNREAD_REASON);
  send = held ? { ...named, asyncQuestionId: held.questionId } : named;
  if (plan) {
    const { planPointer } = await import('../services/plan-hosted-send');
    send = { ...send, ...(await planPointer(target, plan)) };
  }
  send = await host.withStoredSendSettings(send);
  if (!plan && behindTurn && !(await host.runsInMain(send)))
    return refuseNew(REMOTE_SEND_TOOLS_OFF_REASON);
  if (behindTurn && !(await mayWait(send)))
    return refuseNew(REMOTE_SEND_BUSY_REASON);
  const before = await terminalRefusal();
  if (before !== null) return refuseNew(before);
  const locked = await host.splitLocked(projectId, worktreeId);
  if (locked !== null) return refuseNew(locked);
  send = await host.onChatsAgent(send);
  if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
  send = await host.prepareModel(send, canCommit);
  let workerPlan: ChatSendMessageRequest | undefined;
  if (plan) {
    if (
      !agentSent &&
      !held &&
      send.interfaceMode !== 'claude-code' &&
      !send.sendWhileRunning &&
      !send.steerTurnId
    ) {
      const { planStartRoutedToDaemon } =
        await import('../services/plan-daemon-send');
      const native = { ...send };
      delete native.remoteInput;
      delete native.remoteSenderLabel;
      delete native.legacyCodexEffort;
      Reflect.deleteProperty(native, PICKED_ROUTE);
      workerPlan = await planStartRoutedToDaemon(native, true);
    }
    if (!workerPlan)
      send = Object.assign({ ...send }, { [PICKED_ROUTE]: 'main' as const });
  }
  const workerMessage =
    plan || behindTurn
      ? undefined
      : await host.routedToDaemon(send).catch((error: unknown) => {
          const reason = definiteRefusalOf(error);
          throw reason === null ? error : refusal(reason);
        });
  if (
    !workerPlan &&
    !workerMessage &&
    !behindTurn &&
    !(await host.runsInMain(send))
  )
    return refuseNew(REMOTE_SEND_TOOLS_OFF_REASON);
  if (send.attachmentPaths?.length) {
    const outside = await host.attachmentRefusal(send);
    if (outside !== null) return refuseNew(outside);
  }
  if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
  options.releaseAdmission();
  if (
    !settingsHeld &&
    (await host.waits()) &&
    (await refusedSendAnswer(message))?.kind === 'accepted'
  )
    return canCommit() === true
      ? answer('already_applied')
      : refuse(REMOTE_SEND_REVOKED_REASON);
  const mentionRefusal = async (): Promise<string | null> =>
    (await options.pairedMentions?.refusal()) ??
    (send.attachmentPaths?.length ? host.attachmentRefusal(send) : null);
  const startRefusal = async (): Promise<string | null> => {
    if (await host.folderAway(projectId, worktreeId))
      return REMOTE_SEND_FOLDER_REASON;
    return (await host.stopsBackgroundWork(send))
      ? REMOTE_SEND_BACKGROUND_WORK_REASON
      : null;
  };
  const saveMessageSettings = pairedSettings
    ? async (): Promise<ChatCommandResult> => {
        const saved = await saveSendSettings(
          request,
          options,
          chatLevel,
          (patch) =>
            options.saveMessageSettings(
              command.chatId,
              command.userMessageId,
              patch,
            ),
        );
        return !saved || saved.outcome === 'already_applied'
          ? { ...(saved ?? answer('applied')), outcome: 'applied' }
          : saved;
      }
    : undefined;
  const start = (): Promise<ChatCommandResult> =>
    launch(send, canCommit, {
      answer,
      refuse,
      checkBeforePrompt: async () =>
        (await startRefusal()) ??
        (await host.splitLocked(projectId, worktreeId)) ??
        (await terminalRefusal(true)) ??
        (await mentionRefusal()),
      checkBeforeClaim: async () =>
        (await terminalRefusal(true)) ?? (await mentionRefusal()),
      ...(saveMessageSettings
        ? { savePlanMode: saveMessageSettings }
        : command.planMode !== undefined && {
            savePlanMode: () =>
              options.savePlanMode(
                command.chatId,
                command.userMessageId,
                command.planMode === true,
              ),
          }),
      behindTurn,
      turnStarted: () => host.mainHostedRunning(target),
      mayWait: () => mayWait(send),
      startsPlan: plan !== undefined,
    });
  checks.fail = undefined;
  const savesPlanMode =
    agentSent !== undefined &&
    command.planMode !== undefined &&
    command.planMode !== (settings.stored.planMode === true);
  const savePlanMode = async (): Promise<ChatCommandResult> => {
    const saved = await options.savePlanMode(
      command.chatId,
      command.userMessageId,
      command.planMode === true,
    );
    return saved.outcome === 'already_applied'
      ? { ...saved, outcome: 'applied' }
      : saved;
  };
  if (workerMessage)
    return startOnWorker(workerMessage, {
      host,
      agent: agentSent && {
        agent: agentSent,
        deviceId: hostedDeviceOf(options.caller),
        ...(held && { answer: held }),
      },
      canCommit,
      answer,
      refuse,
      refuseNew,
      inChat: (error) => refusedSendAnswer(message, error),
      saveSettings: savesPlanMode
        ? savePlanMode
        : settingsHeld
          ? undefined
          : saveMessageSettings,
      beforeSave: async () => {
        const reason =
          (await startRefusal()) ??
          (await host.splitLocked(projectId, worktreeId)) ??
          (await terminalRefusal(true)) ??
          (executionOptions.legacyCodexEffort === true
            ? legacyEffortSendRefusal(await deps.readSettings(target))
            : null) ??
          (await mentionRefusal());
        if (reason !== null) throw refusal(reason);
      },
    });
  if (!plan) return start();
  const attempt = new PlanSendAttempt(
    command.userMessageId,
    { trackedPlanImplementation: plan },
    fullWindow,
  );
  const planRefusal = (): string | undefined =>
    attempt.answer?.outcome === 'rejected' &&
    attempt.answer.messageId === command.userMessageId
      ? attempt.answer.reason
      : undefined;
  try {
    const result = await runPlanSendAttempt(attempt, async () => {
      if (!workerPlan) return start();
      const { daemonPlanSend, startPairedPlanOnDaemon } =
        await import('../services/plan-daemon-send');
      const bridge = await host.bridge(canCommit);
      const beforeSave = async (): Promise<void> => {
        const reason =
          (await startRefusal()) ??
          (await host.splitLocked(projectId, worktreeId)) ??
          (await terminalRefusal(true)) ??
          (executionOptions.legacyCodexEffort === true
            ? legacyEffortSendRefusal(await deps.readSettings(target))
            : null) ??
          (await mentionRefusal());
        if (reason !== null) throw refusal(reason);
        if (fullWindow && !(await comesFromFullWindow(request, options)))
          throw refusal(REMOTE_SEND_REVOKED_REASON);
      };
      if (!settingsHeld && saveMessageSettings) {
        await beforeSave();
        await daemonPlanSend(workerPlan, plan.planId);
        if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
        const saved = await saveMessageSettings();
        if (saved.outcome !== 'applied')
          throw refusal(unsavedSettingsReason(shownSettingsReason(saved)));
      }
      const prepared = await daemonPlanSend(workerPlan, plan.planId);
      if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
      await startPairedPlanOnDaemon(prepared, attempt, {
        bridge,
        canCommit: () => canCommit() === true,
        beforeSave,
      });
      return canCommit() === true
        ? answer(
            attempt.answer?.outcome === 'applied'
              ? 'applied'
              : 'already_applied',
          )
        : refuse(REMOTE_SEND_REVOKED_REASON);
    });
    if (result.outcome !== 'rejected' || planRefusal() === undefined)
      return result;
  } catch (error) {
    const { refusedBeforeClaim } = await import('./daemon-chat-send-launch');
    const notClaimed = refusedBeforeClaim(error);
    const mayRun =
      !notClaimed && (attempt.started || attempt.answer !== undefined);
    const reason = planRefusal() ?? (mayRun ? null : definiteRefusalOf(error));
    if (reason === null) throw error;
    if (!notClaimed) return refuseNew(reason);
    if (attempt.answer && (attempt.withdrawn || !endedOnBusyStart(error)))
      startsAfterWithdrawal(request, command);
    return refuse(canCommit() === true ? reason : REMOTE_SEND_REVOKED_REASON);
  }
  return refuseNew(planRefusal() ?? REMOTE_SEND_NOT_SENT_REASON);
}

async function startOnWorker(
  send: DaemonRoutedPlan,
  {
    host,
    agent,
    canCommit,
    answer,
    refuse,
    refuseNew,
    inChat,
    saveSettings,
    beforeSave,
  }: {
    readonly host: RemoteSendHost;
    readonly agent:
      | Pick<AgentStart, 'agent' | 'answer' | 'deviceId'>
      | undefined;
    readonly canCommit: ChatPairingCheck;
    readonly answer: (
      outcome: 'applied' | 'already_applied',
    ) => ChatCommandResult;
    readonly refuse: (reason: string) => ChatCommandResult;
    readonly refuseNew: (
      reason: string,
      failure?: unknown,
    ) => Promise<ChatCommandResult>;
    readonly inChat: (error: unknown) => ReturnType<typeof refusedSendAnswer>;
    readonly saveSettings: (() => Promise<ChatCommandResult>) | undefined;
    readonly beforeSave: () => Promise<void>;
  },
): Promise<ChatCommandResult> {
  let asked = false;
  let refusedWhileBusy = false;
  try {
    const {
      daemonPairedMessage,
      startOutsideAgentMessageOnDaemon,
      startPairedMessageOnDaemon,
    } = await import('../services/plan-daemon-send');
    if (agent && !(await host.servesOutsideAgents(!!agent.answer)))
      return await refuseNew(REMOTE_SEND_OLD_SERVICE_REASON);
    const bridge = agent ? undefined : await host.bridge(canCommit);
    if (saveSettings) {
      await beforeSave();
      await daemonPairedMessage(send);
      if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
      const saved = await saveSettings();
      if (saved.outcome !== 'applied')
        throw refusal(unsavedSettingsReason(shownSettingsReason(saved)));
    }
    const start = {
      canCommit: (): boolean => canCommit() === true,
      beforeSave: async (): Promise<void> => {
        refusedWhileBusy = asked;
        await beforeSave();
        asked = true;
        refusedWhileBusy = false;
      },
    };
    const prepared = await daemonPairedMessage(send);
    const { disposition } = await (agent
      ? startOutsideAgentMessageOnDaemon(prepared, { ...agent, ...start })
      : bridge
        ? startPairedMessageOnDaemon(prepared, { bridge, ...start })
        : Promise.reject(refusal(REMOTE_SEND_REVOKED_REASON)));
    return canCommit() === true
      ? answer(
          disposition === 'already_accepted' ? 'already_applied' : 'applied',
        )
      : refuse(REMOTE_SEND_REVOKED_REASON);
  } catch (error) {
    if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
    const reason = asked && isKeyHeld(error) ? null : definiteRefusalOf(error);
    if (reason === null)
      logMainProcessWarn(
        "[remote-chat-send] Couldn't start another computer's message on the background service",
        error,
      );
    if (!asked)
      return refuseNew(
        reason ??
          (isServiceBusy(error)
            ? SERVICE_BUSY_SEND_MESSAGE
            : REMOTE_SEND_NOT_SENT_REASON),
        error,
      );
    const kept =
      reason === null
        ? undefined
        : await inChat(refusedWhileBusy ? SERVICE_BUSY_SEND_MESSAGE : error);
    if (canCommit() !== true) return refuse(REMOTE_SEND_REVOKED_REASON);
    if (
      reason === null ||
      (kept && kept.kind !== 'not_run' && !endedOnBusyStart(error))
    )
      throw pairedSendError(
        kept?.kind === 'may_have_reached'
          ? kept.reason
          : REMOTE_SEND_UNCONFIRMED_REASON,
      );
    if (agent && kept) {
      const { notePairedMessageOpened } =
        await import('./daemon-chat-provider-event-route');
      notePairedMessageOpened(send);
      return answer('applied');
    }
    return refuse(reason);
  }
}

function launch(
  send: ChatSendMessageRequest,
  canCommit: ChatPairingCheck,
  outcome: {
    readonly answer: (kind: 'applied' | 'already_applied') => ChatCommandResult;
    readonly refuse: (reason: string) => ChatCommandResult;
    readonly checkBeforePrompt: () => Promise<string | null>;
    readonly checkBeforeClaim: () => Promise<string | null>;
    readonly savePlanMode?: () => Promise<ChatCommandResult>;
    readonly behindTurn: boolean;
    readonly turnStarted: () => Promise<boolean>;
    readonly mayWait: () => Promise<boolean>;
    readonly startsPlan: boolean;
  },
): Promise<ChatCommandResult> {
  const { host } = deps;
  const answers = heldAgentAnswer(send) !== undefined;
  return new Promise<ChatCommandResult>((resolve, reject) => {
    let answered = false;
    let settingsUnsaved: string | undefined;
    let settingsReason: string | undefined;
    let opening: MainHostedTurn | undefined;
    let taken = false;
    const settle = (result: ChatCommandResult): void => {
      if (answered) return;
      answered = true;
      resolve(result);
    };
    const saveSettings = async (): Promise<void> => {
      if (!outcome.savePlanMode) return;
      const saved = await outcome.savePlanMode().catch(() => undefined);
      if (saved?.outcome === 'applied' || saved?.outcome === 'already_applied')
        return;
      settingsReason = shownSettingsReason(saved);
      settingsUnsaved = unsavedSettingsReason(settingsReason);
      throw refusal(settingsUnsaved);
    };
    const run = async (): Promise<void> => {
      const bridge = send.agentSent ? undefined : await host.bridge(canCommit);
      const behindTurn = outcome.behindTurn || (await outcome.turnStarted());
      if (behindTurn && !(await outcome.mayWait()))
        throw refusal(REMOTE_SEND_BUSY_REASON);
      const dispatch = await host.prepare(
        send,
        {
          canCommit,
          onTurnAccepted: () => {
            settle(outcome.answer('applied'));
          },
          beforeWaiting: behindTurn
            ? (): Promise<void> => Promise.resolve()
            : saveSettings,
          ...(behindTurn && { behindTurn: true as const }),
        },
        bridge,
      );
      if (!('mainHosted' in dispatch)) {
        settle(
          outcome.answer(
            dispatch.disposition === 'already_accepted'
              ? 'already_applied'
              : 'applied',
          ),
        );
        return;
      }
      const turn = dispatch.mainHosted;
      opening = turn;
      const open = turn.open.bind(turn);
      turn.open = async (
        ...sent: Parameters<typeof open>
      ): ReturnType<typeof open> => {
        const reason = await outcome.checkBeforePrompt();
        if (reason !== null) throw refusal(reason);
        if (canCommit() !== true) throw refusal(REMOTE_SEND_REVOKED_REASON);
        const opened = await open(...sent);
        taken = opened.alreadyAccepted || turn.isReplay;
        if (!opened.alreadyAccepted && canCommit()) {
          try {
            await saveSettings();
          } catch (error) {
            await turn.settle('withdrawn').catch((failed: unknown) => {
              logMainProcessWarn(
                "[remote-chat-send] A message whose settings weren't saved could not be withdrawn",
                failed instanceof Error ? failed.name : 'unknown error',
              );
            });
            throw error;
          }
        }
        if (!taken && !answers && canCommit())
          settle(outcome.answer('applied'));
        return opened;
      };
      const claim = dispatch.claimMainHosted;
      dispatch.claimMainHosted = async (snapshot): Promise<void> => {
        const reason = await outcome.checkBeforeClaim();
        if (reason !== null)
          throw reason === REMOTE_SEND_TERMINAL_REASON
            ? terminalStartedRefusal()
            : refusal(reason);
        await claim(snapshot);
        if (turn.isReplay || answers) settle(outcome.answer('applied'));
      };
      const ownSettle = turn.settle.bind(turn);
      let handedOff = false;
      let finishing = false;
      let keep: (() => void) | undefined;
      const holding = (): boolean =>
        answered && turn.promptSaved && !handedOff && !finishing;
      turn.settle = (end): Promise<void> => {
        if ((end === 'abandoned' || end === 'withdrawn') && holding()) {
          keep ??= turn.keepListed();
          return Promise.resolve();
        }
        return ownSettle(end);
      };
      const accepted = dispatch.onTurnAccepted;
      dispatch.onTurnAccepted = (sessionDisposed): void => {
        handedOff = true;
        turn.markHandedOff();
        accepted(sessionDisposed);
      };
      let failure: { readonly error: unknown } | undefined;
      try {
        await host.run(dispatch, canCommit);
      } catch (error) {
        failure = { error };
      }
      const unfinished = holding();
      finishing = true;
      if (unfinished) {
        if (
          await withdrawsSavedTurn(
            failure?.error,
            () => dispatch.admissionSignal.aborted,
            canCommit,
            outcome.startsPlan,
            async () => {
              const agent = bridge ? null : outsideAgentOf(send);
              if (agent) return host.agentPaired(agent).catch(() => false);
              return (
                bridge !== undefined &&
                (await host.sessionEnded(bridge).catch(() => false))
              );
            },
          )
        )
          await ownSettle('withdrawn').catch(() => undefined);
        else
          await endSavedTurnAsFailed(
            turn,
            dispatch.request,
            savedTurnFailureReason(failure?.error),
            ownSettle,
          );
      }
      try {
        await dispatch.release();
      } finally {
        keep?.();
      }
      if (failure) throw failure.error;
      if (answered) return;
      if (taken) throw pairedSendError(REMOTE_SEND_UNCONFIRMED_REASON);
      settle(outcome.refuse(REMOTE_SEND_NOT_SENT_REASON));
    };
    run().catch(async (error: unknown) => {
      if (answered) {
        logMainProcessWarn(
          "[remote-chat-send] Another computer's turn failed after its prompt was saved",
          error,
        );
        return;
      }
      const turn = opening;
      if (answers && turn?.wasOpened) {
        settle(outcome.answer('applied'));
        return;
      }
      if (
        answers &&
        error instanceof Error &&
        error.name === 'ChatSendAuthorizationRevokedError'
      ) {
        settle(outcome.refuse(REMOTE_SEND_REVOKED_REASON));
        return;
      }
      const mayHaveRun =
        settingsUnsaved !== undefined && (!turn || turn.isReplay);
      const answer = !canCommit()
        ? undefined
        : mayHaveRun
          ? ((await refusedSendAnswer(send)) ?? {
              kind: 'may_have_reached' as const,
              reason: [settingsReason, REMOTE_SEND_UNCONFIRMED_REASON]
                .filter((text) => text !== undefined)
                .join(' '),
            })
          : turn && (turn.promptSaved || turn.openError !== undefined)
            ? await pairedSendAnswer(turn)
            : await refusedSendAnswer(send, error);
      const paired = canCommit() ? answer : undefined;
      if (paired?.kind === 'accepted') {
        settle(outcome.answer('already_applied'));
        return;
      }
      if (paired?.kind === 'may_have_reached') {
        answered = true;
        reject(pairedSendError(paired.reason));
        return;
      }
      if (paired) {
        settle(outcome.refuse(paired.reason));
        return;
      }
      const unsaved =
        settingsUnsaved !== undefined && !canCommit()
          ? REMOTE_SEND_REVOKED_REASON
          : settingsUnsaved;
      const reason =
        unsaved ??
        (turn?.promptSaved ? refusalReasonOf(error) : unsentReasonOf(error));
      if (reason !== null) {
        settle(outcome.refuse(reason));
        return;
      }
      answered = true;
      reject(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

export async function assertLegacyEffortSendOnDaemon(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly userMessageId?: string;
}): Promise<void> {
  const chat = {
    projectId: target.projectId,
    worktreeId: target.worktreeId,
    chatId: target.chatId,
  };
  if (
    target.userMessageId !== undefined &&
    (await deps.host.heldMessage(chat, target.userMessageId))
  )
    return;
  const refused = legacyEffortSendRefusal(await deps.readSettings(chat));
  if (refused === LEGACY_PERSISTENT_EFFORT_REFUSAL)
    throw new LegacyEffortRefusal();
  if (refused !== null) throw canopyCapabilityUnavailableError(refused);
}
