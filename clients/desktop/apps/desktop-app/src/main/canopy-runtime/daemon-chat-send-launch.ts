import {
  turnStartChoices,
  usesPersonalTurnHost,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import { trackChatCommand } from './chat-commands-in-flight';
import { checkWindowSend, isWindowSendDeparted } from './window-send-admission';
import { noteSendStoppable } from './arriving-sends';
import { sendPlaceOf } from './chat-send-order';
import type { LocalComposerPress } from './local-composer-press';
import type { ChatPayer } from '../lib/stored-send-settings';
import { createHash, randomUUID } from 'node:crypto';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import {
  hasAgentSessionRuntime,
  markSessionForNextTurnRecreation,
} from '@canopy/core-runtime/node/agent/session';
import { isWorkflowChatScope } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
import { isRecord } from '@canopy/core-runtime/node/type-guards';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import {
  hasAnySelections,
  PIPELINE_EDITOR_PROJECT_ID,
  type ApprovalMode,
  type ChatCancelIpcRequest,
  type ChatCancelResult,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import type { AgentSendAcceptanceFacts } from '@canopy/desktop-shared/lib/chat-send-actions';
import { parseChatAgentSentInfo } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  CoreChatMessageSendHostAttachmentsSchema,
  CoreChatMessageSendAgentSendSchema,
  CoreChatMessageSendAgentSenderOnlySchema,
  CORE_CHAT_RESUME_TOOLS_OFF_MESSAGE,
  CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION,
  CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION,
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
  CORE_CHAT_TURN_LAUNCH_WORKTREE_SETUP_REVISION,
  chatTurnBillingChoice,
  CoreChatTurnComposerBillingSchema,
  sameChatTurnBillingChoice,
  type CoreChatMessageSendAgentSendFieldSchema,
  CoreChatMessageSendHostSendSchema,
  CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED,
  CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX,
  CoreChatTurnLaunchIntentSchema,
  type CORE_CHAT_HOST_SEND_FEATURES,
  chatResumedTurnStopRequestId,
  chatSendCommandId,
  chatTurnLaunchRequestId,
  isBotDecisionWatcher,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CanopyQueryResult,
  type CoreChatTurnBilling,
  type CoreChatTurnLaunchRefusal,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import {
  unionStoredBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  isStricterApprovalMode,
  narrowApprovalMode,
} from '@canopy/desktop-shared/lib/send-approval-narrowing';
import { unsentPromptErrorId } from '@canopy/agent-transcript/lib/turn-boundary';
import { CHAT_SEND_STEERED_REASON } from '@canopy/protocol/remote-control/shell/input-delivery';
import { boundingApprovalMode } from '../approvals/live-approval-modes';
import { MainHostedDeliveryUnknownError } from './main-hosted-prompts';
import {
  BackgroundServiceRefusedBeforeSaveError,
  isDisconnectedChatRead,
} from '../agent-runs/background-service-refusal';
import { chatDaemonConnectTimedOut } from './daemon-chat-refusal';
import { assertInstructionsSaved } from '../lib/instruction-saves';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  resolveChatTurnCancelRoute,
  stopAdmittedTurn,
  type DaemonChatTurnStop,
} from './core-chat-turn-adapter';
import { isBotHandOff } from './chat-send-route-facts';
import {
  carriesHostFacts,
  carriesOnlyWireFields,
  firstUnsupportedWireField,
  takesSavedPlugins,
  withoutForkFields,
  DAEMON_SEND_FIELDS,
  withoutRetiredFields,
} from './chat-send-wire-fields';
import { messageLogin, type MessageLoginService } from './daemon-message-login';
import {
  allowedApprovalMode,
  throwBusyResume,
} from './daemon-chat-main-hosted-offer-wire';
import { resolveChatMessagingRoute } from './daemon-chat-messaging-route';
import {
  assertDaemonChatWriter,
  DAEMON_CHAT_READS_CLIENT,
  daemonChatRouteSession,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import {
  assertDaemonAppliesSessionRules,
  refuseUnappliedSessionRules,
} from './daemon-chat-session-rule-route';
import {
  AGENT_STILL_STOPPING,
  AGENT_STOPPING_REASON,
  agentsStopped,
  isAgentStopping,
} from './main-hosted-stopping-agents';
import type {
  AgentChatSendAttempt,
  DaemonRevisions,
} from './agent-chat-send-attempt';
import { planSendAttemptOf } from './plan-send-attempt';
import { markRefusedAfterSave } from './saved-send-refusal';
import {
  asOneSend,
  endedOnBusyStart,
  isBusyRefusal,
  isSendNotTaken,
  isStartBusy,
  sendWithdrawn,
  whileSendIsWanted,
} from './service-overload-repeat';
import {
  endUnstartedSendWithOutcome,
  type UnstartedSendAnswer,
} from './unstarted-send';
import { settleResumeLaunchRefusal } from './daemon-pinned-resume-launch';
import {
  bindVerifiedAgentIntent,
  runAsComposedChatSend,
  runAsTrustedAttachmentSend,
  runAsTrustedHostSend,
} from './daemon-host-send-trust';
import {
  stopDaemonChatRetry,
  type StoppedDaemonChatTurn,
} from './daemon-chat-sessions-route';
import { REMOTE_STOP_CALLER } from './remote-chat-stop';
import { remoteBridgeOfCaller } from './desktop-ipc-caller';
import {
  atStage,
  CREDITS_CANNOT_JOIN,
  deviceUnserved,
  followUpRefusal,
  refusalFor,
  routeNoteOf,
} from '../lib/chat-send-refusals';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';
import {
  isDaemonRoutableCaller,
  isDaemonRoutableChatWriteCaller,
  isMainFeatureChatCaller,
  isDaemonRoutableWindowCaller,
} from './daemon-routable-caller';
import { memoryHoldSharedBeforeSend } from './shared-memory-hold';
import { stopWaitingHook } from '../lib/hook-chat-stop';
import { reportContainedFailure } from '../observability/contained-failure-reporter';
import {
  launchAdmittedTurn,
  type DaemonChatTurnLaunchWrites,
} from './daemon-chat-turn-launch-route';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
type Scope = { workspaceId: string; worktreeId: string };

const LAUNCH_REASON_READ_MS = 5_000;

async function readDaemonTranscript(
  scope: Scope & { chatId: string },
): Promise<Pick<CanopyQueryResult<'core.chat.transcript.page'>, 'messages'>> {
  const client = await daemonChatRouteSession(
    {},
    DAEMON_CHAT_READS_CLIENT,
    true,
  );
  return client.query(
    'core.chat.transcript.page',
    { scope },
    { signal: AbortSignal.timeout(LAUNCH_REASON_READ_MS) },
  );
}

async function storedLaunchReason(
  scope: Scope & { chatId: string },
  messageId: string,
  deps: Pick<DaemonChatSendLaunchDependencies, 'readTranscript' | 'route'>,
): Promise<string | undefined> {
  const read =
    deps.readTranscript ?? (deps.route ? undefined : readDaemonTranscript);
  if (!read) return undefined;
  try {
    const { messages } = await read(scope);
    const row = messages.find(
      ({ id }) => id === unsentPromptErrorId(messageId),
    );
    const block = row?.blocks[0];
    return isRecord(block) && typeof block.text === 'string' && block.text
      ? block.text
      : undefined;
  } catch (error) {
    logMainProcessWarn(
      `[chat-send] Could not read why the turn of ${scope.chatId}/${messageId} did not start`,
      error,
    );
    return undefined;
  }
}

export interface DaemonChatSendLaunchDependencies {
  readonly localComposer?: LocalComposerPress;
  readonly endUnstarted?: typeof endUnstartedSendWithOutcome;
  readonly caller: () => CanopyCallerDescriptor | undefined;
  readonly send: (
    params: SendParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    },
  ) => Promise<SendResult>;
  readonly findWorkerRoot: (
    scope: Scope,
    cwd: string,
  ) => Promise<{
    readonly id: string;
    readonly checkout?: 'pending' | 'failed';
  } | null>;
  readonly resolveCwd: (
    projectId: string,
    worktreeId: string,
    selectedRepoId?: string,
  ) => string;
  readonly approvalRevision: (chat: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => number;
  readonly committedApprovalMode?: (chat: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    userMessageId: string;
  }) => Promise<ApprovalMode>;
  readonly unnamedTakesCommittedMode?: true;
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly writes?: DaemonChatTurnLaunchWrites;
  readonly activePlanReady?: typeof activePlanReady;
  readonly servesBilling?: () => Promise<boolean>;
  readonly readTranscript?: typeof readDaemonTranscript;
  readonly assertCanRun?: (
    req: ChatSendMessageRequest,
    billsChoice?: boolean,
  ) => Promise<void>;
  readonly policyTierRevision?: (chat: {
    projectId: string;
    worktreeId: string;
    chatId: string;
  }) => number;
  readonly stop?: DaemonChatTurnStop;
  readonly trustedHostSend?: TrustedHostSend;
  readonly botModeOrigins?: StoredBotModeOrigins;
  readonly agent?: DaemonAgentTurn;
  readonly admittedSince?: SendParams['admittedSince'];
  readonly onPromptHandedOff?: (req: ChatSendMessageRequest) => void;
  readonly onStopped?: () => void;
  readonly stillAllowed?: () => boolean;
  readonly rulesLeftToWorker?: true;
  readonly turnChoices?: true;
  readonly onStoppedBeforeStart?: () => void;
  readonly answersQuestion?: true;
  readonly answer?: {
    readonly again?: {
      readonly intent: CoreChatTurnLaunchIntent;
      readonly stricter: () => Promise<boolean>;
    };
    readonly outcome: (error: unknown) => unknown;
    readonly handoffOpen: () => Promise<boolean>;
    readonly claimIsTheWorkers: () => boolean;
    readonly launched: (
      how: 'accepted' | 'parked',
      queueRevision?: number,
    ) => void;
  };
}

export interface DaemonAgentTurn {
  readonly attempt: AgentChatSendAttempt;
  readonly message: ChatSendMessageRequest;
  readonly beforeSave: () => void;
  readonly beforeStart: () => Promise<void>;
  service?: { readonly manifest: DaemonRevisions } & MessageLoginService;
  intent?: CoreChatTurnLaunchIntent;
  saveAsked?: true;
  startAsked?: true;
  stopPressed?: true;
}

export interface TrustedHostSend {
  readonly feature: (typeof CORE_CHAT_HOST_SEND_FEATURES)[number];
  readonly initiator: 'local' | 'remote';
  readonly requiredAccountProxyConnectionId?: string;
  readonly expectedAccount?: string;
  readonly preserveUsageLimitRegistry?: boolean;
  readonly automationRun?: NonNullable<
    NonNullable<SendParams['hostSend']>['automationRun']
  >;
}

function hostSendUntrusted(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'Only the desktop app can send this message on its own behalf.',
    details: {
      reason: 'host_send_untrusted',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

function remoteHostSendUnwired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'A message started on another device cannot be sent here yet.',
    details: {
      reason: 'remote_host_send_unwired',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

export function accountProxyUnwired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This message needs a billing connection the core cannot use yet.',
    details: {
      reason: 'account_proxy_unwired',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

type CoreChatMessageSendAgentSendField = ReturnType<
  typeof CoreChatMessageSendAgentSendFieldSchema.parse
>;

export type AgentSenderFacts =
  | { readonly kind: 'none' }
  | {
      readonly kind: 'external' | 'proven';
      readonly agentSend: CoreChatMessageSendAgentSendField;
    }
  | { readonly kind: 'invalid' };

function sameCanopySender(left: unknown, right: unknown): boolean {
  if (!isPlainRecord(left) || !isPlainRecord(right)) return false;
  if (left.kind !== right.kind || typeof left.kind !== 'string') return false;
  const keys =
    left.kind === 'pipeline'
      ? ['executionId', 'pipelineId', 'stepId', 'automationId']
      : left.kind === 'bot'
        ? ['botId', 'taskId', 'chatId']
        : left.kind === 'project'
          ? ['projectType', 'projectId', 'taskId', 'chatId']
          : null;
  return keys !== null && keys.every((key) => left[key] === right[key]);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function agentSenderOf(req: ChatSendMessageRequest): AgentSenderFacts {
  const hidden = req.hiddenContext;
  const agentContext = hidden?.kind === 'agent-sender-context';
  if (
    req.agentSent === undefined &&
    req.agentSenderProvenance === undefined &&
    !agentContext &&
    req.agentSendSetup === undefined
  )
    return { kind: 'none' };
  if (
    req.agentSendSetup !== undefined ||
    req.turnOverride !== undefined ||
    req.automationDispatch !== undefined
  )
    return { kind: 'invalid' };
  if (req.agentSenderProvenance === undefined && !agentContext) {
    const external = CoreChatMessageSendAgentSenderOnlySchema.safeParse({
      version: 1,
      agentSent: req.agentSent,
    });
    return external.success
      ? { kind: 'external', agentSend: external.data }
      : { kind: 'invalid' };
  }
  const agentSent = parseChatAgentSentInfo(req.agentSent);
  const proven = CoreChatMessageSendAgentSendSchema.safeParse({
    version: 1,
    agentSent: req.agentSent,
    provenance: req.agentSenderProvenance,
    hiddenContext: hidden,
  });
  if (
    !agentSent ||
    !proven.success ||
    proven.data.provenance.acceptedInputId !== req.userMessageId ||
    !sameCanopySender(proven.data.provenance.sender, agentSent.sender)
  )
    return { kind: 'invalid' };
  return { kind: 'proven', agentSend: proven.data };
}

export function withoutAgentSenderFacts(
  req: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const {
    agentSent: _sent,
    agentSenderProvenance: _provenance,
    hiddenContext,
    ...rest
  } = req;
  void _sent;
  void _provenance;
  return hiddenContext === undefined ||
    hiddenContext.kind === 'agent-sender-context'
    ? rest
    : { ...rest, hiddenContext };
}

export function servesAgentSenders(
  revisions: ReadonlyMap<string, number> | undefined,
): boolean {
  return (
    (revisions?.get('core.chat.turn.launch') ?? 1) >=
    CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION
  );
}

export function agentSenderRefused(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message:
      "This message came from an agent whose sender can't be kept on the background service. Nothing was sent.",
    details: {
      reason: 'agent_sender_unverifiable',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

export function hostSendOf(
  req: ChatSendMessageRequest,
  caller: CanopyCallerDescriptor,
  trusted: TrustedHostSend | undefined,
): SendParams['hostSend'] {
  if (!trusted) {
    if (carriesHostFacts(req)) throw hostSendUntrusted();
    return undefined;
  }
  if (!isMainFeatureChatCaller(caller, trusted.feature))
    throw hostSendUntrusted();
  if (trusted.initiator !== 'local') throw remoteHostSendUnwired();
  const pinned = trusted.requiredAccountProxyConnectionId;
  if (pinned !== undefined && trusted.feature !== 'usage-resume')
    throw accountProxyUnwired();
  const parsed = CoreChatMessageSendHostSendSchema.safeParse({
    feature: trusted.feature,
    ...((req.initiationSource === 'automation' ||
      req.initiationSource === 'hook') && {
      initiationSource: req.initiationSource,
    }),
    ...(req.autoResume && { autoResume: req.autoResume }),
    ...(req.resumesInterruptedTurn === true && {
      resumesInterruptedTurn: true,
    }),
    ...(pinned !== undefined && { requiredAccountProxyConnectionId: pinned }),
    ...(trusted.expectedAccount !== undefined && {
      expectedAccount: trusted.expectedAccount,
    }),
    ...(req.hiddenContext && { hiddenContext: req.hiddenContext }),
    ...(req.watcherFired && { watcherFired: req.watcherFired }),
    ...(req.internalRow && { internalRow: req.internalRow }),
    ...(req.agentSent && { agentSent: req.agentSent }),
    ...(req.managedDelegationDeliveryId !== undefined && {
      managedDelegationDeliveryId: req.managedDelegationDeliveryId,
    }),
    ...(req.botModeOrigins !== undefined && {
      botModeOrigins: unionStoredBotModeOrigins(req.botModeOrigins),
    }),
    ...(trusted.automationRun && { automationRun: trusted.automationRun }),
    ...(req.remoteInput === true &&
      isBotDecisionWatcher(req.watcherFired) && { remoteInput: true }),
  });
  if (!parsed.success) throw hostStateUnwired();
  return parsed.data;
}

interface LaunchBinding {
  readonly chat: string;
  readonly messageId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly turnRunId: string;
  readonly blockingTurnId: string | null;
  readonly stopped?: true;
  readonly unsure?: true;
}
const STOPPED = { stopped: true } as const;
const UNSURE = { unsure: true } as const;
const unansweredStops = new WeakSet<LaunchBinding>();
const launchBindings = new Map<string, LaunchBinding>();
const MAX_LAUNCH_BINDINGS = 512;
const LAUNCH_EVENT_NAMESPACE = 'initial';
export const isLostReply = (error: unknown): boolean =>
  error instanceof CanopyOutcomeUnknownError ||
  (error instanceof CanopyOperationError &&
    error.runtimeCause instanceof CanopyOutcomeUnknownError);
export const REPLAY_PROBE_ROOT_ID = `${CORE_CHAT_TURN_LAUNCH_PROBE_ROOT_PREFIX}never-a-root`;

export type ReplayClaim = 'unclaimed' | 'launched' | 'never_ran' | 'unknown';
const LIVE_CLAIM_STATES: ReadonlySet<unknown> = new Set([
  'claimed',
  'accepted',
  'parked',
  'ended',
]);
export function replayClaimOf(error: unknown): ReplayClaim | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const details = error.payload.details;
  if (!details || typeof details !== 'object' || !('reason' in details))
    return undefined;
  const { reason } = details;
  if (reason === 'not_admitted') return 'unclaimed';
  if (reason !== 'intent_changed' && reason !== 'receipt_spent')
    return undefined;
  const state = 'claimState' in details ? details.claimState : undefined;
  if (
    reason === 'intent_changed' &&
    state === 'ended' &&
    error.payload.code === 'core.chat.turn.launch.refused' &&
    'promptNotHandedOver' in details &&
    details.promptNotHandedOver === true
  )
    return 'never_ran';
  if (state === undefined)
    return reason === 'receipt_spent' ? 'launched' : 'unknown';
  if (LIVE_CLAIM_STATES.has(state)) return 'launched';
  return state === 'rejected' ? 'never_ran' : 'unknown';
}

export function resumeToolsRefused(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.chat.turn.launch.refused' &&
    refusalOf(error) === 'harness_unavailable' &&
    error.payload.message === CORE_CHAT_RESUME_TOOLS_OFF_MESSAGE
  );
}

export function replayNotSentKind(
  error: unknown,
): 'never_ran' | 'unknown' | undefined {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== 'core.chat.turn.launch.refused'
  )
    return undefined;
  const reason = (error.payload.details as { reason?: unknown } | undefined)
    ?.reason;
  return reason === 'replay_never_ran'
    ? 'never_ran'
    : reason === 'replay_unconfirmed'
      ? 'unknown'
      : undefined;
}

export function replayNotSent(
  claim: 'never_ran' | 'unknown',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message:
      claim === 'never_ran'
        ? 'This message did not start before the app closed, and it cannot be sent again as the same message.'
        : 'The app could not confirm whether this message already ran, so it was not sent again. Check the chat before you send it again.',
    details: {
      reason: claim === 'never_ran' ? 'replay_never_ran' : 'replay_unconfirmed',
    },
    retry: { kind: 'never' },
  });
}

const chatKey = (
  projectId: string,
  worktreeId: string,
  chatId: string,
): string => JSON.stringify([projectId, worktreeId, chatId]);

const bindingKey = (chat: string, messageId: string): string =>
  JSON.stringify([chat, messageId]);

function holdLaunchBinding(binding: LaunchBinding): void {
  const key = bindingKey(binding.chat, binding.messageId);
  const known = launchBindings.get(key);
  if (
    known?.stopped &&
    !binding.stopped &&
    known.attemptRef === binding.attemptRef
  )
    return;
  launchBindings.delete(key);
  if (!binding.stopped && !binding.unsure && binding.blockingTurnId === null)
    for (const [heldKey, held] of launchBindings)
      if (held.stopped && held.chat === binding.chat)
        launchBindings.delete(heldKey);
  if (launchBindings.size >= MAX_LAUNCH_BINDINGS) {
    const oldest = launchBindings.keys().next().value;
    if (oldest !== undefined) launchBindings.delete(oldest);
  }
  launchBindings.set(key, binding);
}

export function holdsDaemonLaunch(
  target: { projectId: string; worktreeId: string; chatId: string },
  messageId: string,
): boolean {
  return launchBindings.has(
    bindingKey(
      chatKey(target.projectId, target.worktreeId, target.chatId),
      messageId,
    ),
  );
}

export function resetDaemonLaunchesForTests(): void {
  launchBindings.clear();
}

function releaseLaunchBinding(binding: LaunchBinding): void {
  const key = bindingKey(binding.chat, binding.messageId);
  if (launchBindings.get(key) === binding) launchBindings.delete(key);
}

interface PendingLaunch {
  readonly chat: string;
  readonly messageId: string;
  readonly saved: Promise<boolean>;
  readonly settleSaved: (saved: boolean) => void;
  sending: boolean;
  answered: boolean;
  readonly stopPress: AbortController;
  stopNamedIt?: true;
  withdrawn?: true;
  stopping?: Promise<boolean>;
  ended: boolean;
  mayHaveEnded: boolean;
  ranBefore?: true;
  binding?: LaunchBinding;
}
const pendingLaunches = new Set<PendingLaunch>();

function beginPendingLaunch(chat: string, messageId: string): PendingLaunch {
  if (pendingLaunches.size >= MAX_LAUNCH_BINDINGS)
    for (const oldest of pendingLaunches)
      if (!oldest.sending) {
        pendingLaunches.delete(oldest);
        break;
      }
  let settleSaved: (saved: boolean) => void = () => undefined;
  const saved = new Promise<boolean>((resolve) => {
    settleSaved = resolve;
  });
  const launch: PendingLaunch = {
    chat,
    messageId,
    saved,
    settleSaved,
    sending: true,
    answered: false,
    stopPress: new AbortController(),
    ended: false,
    mayHaveEnded: false,
  };
  pendingLaunches.add(launch);
  return launch;
}

const launchesOf = ({
  projectId,
  worktreeId,
  chatId,
  expectedUserMessageId,
}: ChatCancelIpcRequest): PendingLaunch[] => {
  const key = chatKey(projectId, worktreeId, chatId);
  return Array.from(pendingLaunches).filter(
    ({ chat, messageId }) =>
      chat === key &&
      (expectedUserMessageId === undefined ||
        expectedUserMessageId === messageId),
  );
};

function pressStop(launch: PendingLaunch, req: ChatCancelIpcRequest): void {
  if (req.expectedUserMessageId !== undefined) launch.stopNamedIt = true;
  launch.stopPress.abort();
}

export function endDaemonSendWaits(req: ChatCancelIpcRequest): void {
  for (const launch of launchesOf(req)) pressStop(launch, req);
}

export function isDaemonSendStopped(req: ChatCancelIpcRequest): boolean {
  return launchesOf(req).some(
    ({ sending, stopPress }) => sending && stopPress.signal.aborted,
  );
}

export function holdsPendingChatLaunch(target: {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}): boolean {
  const key = chatKey(target.projectId, target.worktreeId, target.chatId);
  for (const { chat, sending, answered } of pendingLaunches)
    if (sending && !answered && chat === key) return true;
  return false;
}

function noteLaunchStopped(launch: PendingLaunch, known: boolean): void {
  if (known) launch.ended = true;
  else launch.mayHaveEnded = true;
  const { binding } = launch;
  if (!binding || binding.stopped || binding.blockingTurnId !== null) return;
  const key = bindingKey(binding.chat, binding.messageId);
  if (launchBindings.get(key) !== binding) return;
  launch.binding = { ...binding, ...(known ? STOPPED : UNSURE) };
  launchBindings.set(key, launch.binding);
}

function settlePendingSend(launch: PendingLaunch, saved: boolean): void {
  if (saved)
    for (const earlier of pendingLaunches)
      if (earlier.chat === launch.chat && !earlier.sending)
        pendingLaunches.delete(earlier);
  launch.settleSaved(saved);
}

function stopCandidates(
  chat: string,
  expectedUserMessageId: string | undefined,
): LaunchBinding[] {
  if (expectedUserMessageId !== undefined) {
    const exact = launchBindings.get(bindingKey(chat, expectedUserMessageId));
    return exact ? [exact] : [];
  }
  const ofChat = [...launchBindings.values()].filter((b) => b.chat === chat);
  return [
    ...ofChat.filter((b) => b.blockingTurnId === null).reverse(),
    ...ofChat.filter((b) => b.blockingTurnId !== null),
  ];
}

export function hostStateUnwired(
  message = 'This message carries settings the core cannot take yet.',
): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message,
    details: {
      reason: 'host_state_unwired',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

const refusalOf = (error: unknown): unknown =>
  error instanceof CanopyOperationError
    ? (error.payload.details as { reason?: unknown } | undefined)?.reason
    : undefined;

function launchRefused(reason: string, message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

const setupRefusals = new WeakSet<CanopyOperationError>();

function refusedForSetup(message: string): CanopyOperationError {
  const error = launchRefused('cwd_unbound', message);
  setupRefusals.add(error);
  return error;
}

export const BILLING_CHANGED_MESSAGE =
  'What pays for this chat changed after you pressed Send, so nothing was sent. Check the provider shown below the message box, then send again.';

const QUEUED_SEND_WITHDRAWN_MESSAGE =
  'The approval settings changed while it was being queued. Send it again to use the current ones.';

const BILLING_CHECK_REFUSALS: ReadonlySet<unknown> = new Set([
  'billing_choice_changed',
  'billing_choice_missing',
]);

const REFUSED_BEFORE_CLAIM: ReadonlySet<unknown> = new Set([
  'cwd_unbound',
  'secret_guards_unavailable',
  'secrets_present',
  'approval_clients_without_ambient_fact',
  'native_auth',
  'billing_ai_credits_unavailable',
  'billing_account_proxy_unavailable',
  'billing_model_gateway_unavailable',
  'billing_organization_refused',
  'billing_choice_changed',
  'billing_choice_missing',
  'billing_usage_limit',
  'model_policy_blocked',
  'model_policy_unavailable',
  'harness_unavailable',
] satisfies readonly CoreChatTurnLaunchRefusal[]);

export const refusedBeforeClaim = (error: unknown): boolean =>
  endedOnBusyStart(error) ||
  REFUSED_BEFORE_CLAIM.has(refusalOf(error)) ||
  (error instanceof Error &&
    REFUSED_BEFORE_CLAIM.has(refusalOf(Reflect.get(error, 'cause'))));

const neverReachedDaemon = (error: unknown): boolean =>
  isDisconnectedChatRead(error) || chatDaemonConnectTimedOut(error);

async function activePlanReady(
  { projectId, worktreeId }: ChatSendMessageRequest,
  activePlan: NonNullable<CoreChatTurnLaunchIntent['activePlan']>,
  signal: AbortSignal,
): Promise<boolean> {
  const { manifest } = await openDaemonChatSession(
    'electron-main:chat-messaging',
    ['core.chat.write'],
  );
  if (
    (manifest.schemaRevisions?.get('core.chat.turn.launch') ?? 1) <
    CORE_CHAT_TURN_LAUNCH_ACTIVE_PLAN_REVISION
  )
    return false;
  const { buildPlanFileSystemInstruction } =
    await import('../lib/plan-system-instructions');
  return !!(await buildPlanFileSystemInstruction({
    projectId,
    worktreeId,
    ...activePlan,
    purpose: 'active-plan',
    flush: false,
    canWrite: () => !signal.aborted,
  }));
}

async function daemonServesLaunch(revision: number): Promise<boolean> {
  try {
    const { manifest } = await openDaemonChatSession(
      'electron-main:chat-messaging',
      ['core.chat.write'],
    );
    return (
      (manifest.schemaRevisions?.get('core.chat.turn.launch') ?? 1) >= revision
    );
  } catch (error) {
    throw typedChatDaemonError(error);
  }
}

export async function daemonServesBilling(
  deps: Pick<DaemonChatSendLaunchDependencies, 'servesBilling' | 'route'>,
): Promise<boolean> {
  if (deps.servesBilling) return deps.servesBilling();
  if (deps.route) return false;
  return daemonServesLaunch(CORE_CHAT_TURN_LAUNCH_BILLING_REVISION);
}

const carriesBillingChoice = (req: ChatSendMessageRequest): boolean =>
  req.aiCreditsRouting !== undefined ||
  req.subscriptionBillingOverride !== undefined;

async function launchBilling(
  req: ChatSendMessageRequest,
  hostSend: SendParams['hostSend'],
  deps: DaemonChatSendLaunchDependencies,
): Promise<CoreChatTurnBilling | undefined> {
  const own = hostSend?.feature;
  if (own || deps.agent) {
    if (req.billing !== undefined) throw hostStateUnwired();
    const serves = await daemonServesBilling(deps).catch(() => false);
    if (!serves && carriesBillingChoice(req)) throw hostStateUnwired();
    if (deps.agent) return { from: 'no_composer', sender: 'agent-message' };
    return own && serves ? { from: 'no_composer', sender: own } : undefined;
  }
  if (req.billing === undefined) return undefined;
  const stated = CoreChatTurnComposerBillingSchema.safeParse(req.billing);
  if (!stated.success) throw hostStateUnwired();
  if (
    !sameChatTurnBillingChoice(
      stated.data.choice,
      chatTurnBillingChoice(req, Date.now()),
    )
  )
    throw launchRefused('billing_choice_changed', BILLING_CHANGED_MESSAGE);
  if (await daemonServesBilling(deps)) return stated.data;
  if (
    req.quickTurn ||
    routeNoteOf(req)?.owesHistory ||
    (req.thinkingLevel ?? req.modelConfig?.thinkingLevel) === 'persistent'
  )
    throw launchRefused('billing_choice_changed', BILLING_CHANGED_MESSAGE);
  return undefined;
}

function withoutStatedBilling(
  req: ChatSendMessageRequest,
  billing: CoreChatTurnBilling | undefined,
): ChatSendMessageRequest {
  const { billing: _stated, ...sent } = req;
  void _stated;
  if (billing === undefined) return sent;
  const {
    aiCreditsRouting: _credits,
    subscriptionBillingOverride: _subscription,
    ...plain
  } = sent;
  void _credits;
  void _subscription;
  return plain;
}

export function hostAttachmentsOf(
  req: ChatSendMessageRequest,
): SendParams['hostAttachments'] {
  const fileReferences = req.fileReferences?.filter(
    ({ absolutePath }) => absolutePath !== '',
  );
  const files = {
    ...(fileReferences?.length && { fileReferences }),
    ...(req.attachmentPaths?.length && {
      attachmentPaths: req.attachmentPaths,
    }),
    ...(req.attachmentPromptContexts?.length && {
      attachmentPromptContexts: req.attachmentPromptContexts,
    }),
  };
  if (Object.keys(files).length === 0) return undefined;
  const parsed = CoreChatMessageSendHostAttachmentsSchema.safeParse(files);
  if (!parsed.success) throw hostStateUnwired();
  return parsed.data;
}

function instructionIdsOf(
  req: ChatSendMessageRequest,
): SendParams['pendingSystemInstructionIds'] {
  const ids = [
    ...new Set(req.pendingSystemInstructions?.map(({ id }) => id) ?? []),
  ].slice(0, 100);
  if (ids.length === 0) return undefined;
  if (ids.some((id) => !id || id.length > 512)) throw hostStateUnwired();
  return ids;
}

export const FOLLOW_UP_UNCARRIED =
  'Files and plugins of a message cannot reach a running turn. Send it again when the agent is done.';

export const filesCannotJoin = (): CanopyOperationError =>
  hostStateUnwired(FOLLOW_UP_UNCARRIED);

function assertDeviceFiles(req: ChatSendMessageRequest): void {
  const files = hostAttachmentsOf(req);
  if (!files) return;
  const { fileReferences, attachmentPaths, attachmentPromptContexts } = files;
  if (fileReferences) throw filesCannotJoin();
  if (
    attachmentPromptContexts?.some(
      ({ attachmentPath }) => !attachmentPaths?.includes(attachmentPath),
    )
  )
    throw hostStateUnwired(
      'This message describes a file that is not attached to it, so it was not sent.',
    );
}

function whyNotCarried(req: ChatSendMessageRequest): CanopyOperationError {
  if (req.pluginSelections && hasAnySelections(req.pluginSelections))
    return hostStateUnwired(
      "This message's plugins cannot be used while the agent is working. Send it again when the agent is done.",
    );
  return hostStateUnwired(
    req.aiCreditsRouting === undefined
      ? 'This message carries a setting that cannot be used while the agent is working. Send it again when the agent is done.'
      : CREDITS_CANNOT_JOIN,
  );
}

export function queuedInsteadOfSteer(
  given: ChatSendMessageRequest,
  behindWake = false,
): ChatSendMessageRequest {
  const request = withoutRetiredFields(given);
  if (
    (!request.quickTurn && !behindWake) ||
    request.sendWhileRunning !== 'steer'
  )
    return request;
  const { steerTurnId: _turn, ...queued } = request;
  void _turn;
  return { ...queued, sendWhileRunning: 'queue' };
}

export function assertDaemonCarriesFollowUp(
  req: ChatSendMessageRequest,
  remote = false,
): void {
  if (carriesHostFacts(req) || !carriesOnlyWireFields(req)) {
    if (
      !remote &&
      req.projectId === PIPELINE_EDITOR_PROJECT_ID &&
      req.sendWhileRunning === 'steer' &&
      !carriesHostFacts(req) &&
      carriesOnlyWireFields({ ...req, pluginSelections: undefined })
    )
      throw new WorkflowChatSendRefusedError(
        "Can't steer this turn with the selected plugins. Queue the message to use the chat's saved plugins.",
      );
    throw whyNotCarried(req);
  }
  if (remote) assertDeviceFiles(req);
  else hostAttachmentsOf(req);
  instructionIdsOf(req);
  refuseUnappliedSessionRules(req, true);
}

function withoutHostMarks(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const {
    startsNewTrackedChat: _started,
    remoteInput: _remote,
    remoteSenderLabel: _label,
    ...sent
  } = queuedInsteadOfSteer(request);
  void _started;
  void _remote;
  void _label;
  if (!isBotProjectId(sent.projectId)) delete sent.legacyCodexEffort;
  if (sent.clientUserMessageId === sent.userMessageId)
    delete sent.clientUserMessageId;
  return sent;
}

export function daemonCarriesWhole(request: ChatSendMessageRequest): boolean {
  const sent = withoutHostMarks(request);
  return (
    !carriesHostFacts(sent) &&
    carriesOnlyWireFields(sent) &&
    !sent.sessionApprovalRules?.length &&
    !(
      request.remoteInput &&
      (namesInstructions(request) ||
        (sent.sendWhileRunning === undefined &&
          hostAttachmentsOf(sent)?.fileReferences))
    )
  );
}

export function factsTheQueueLacks(
  request: ChatSendMessageRequest,
): string | undefined {
  if (daemonCarriesWhole(request)) return undefined;
  const checked = new Set([
    'sessionApprovalRules',
    'pluginSelections',
    'interfaceMode',
  ]);
  const facts = Object.entries(withoutHostMarks(request))
    .filter(
      ([field, value]) =>
        value !== undefined &&
        (checked.has(field) || !DAEMON_SEND_FIELDS.has(field)),
    )
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return sha256(JSON.stringify(facts));
}

export function namesInstructions({
  pendingSystemInstructions,
}: ChatSendMessageRequest): boolean {
  return (pendingSystemInstructions?.length ?? 0) > 0;
}

export function mainHostedFollowUp(
  request: ChatSendMessageRequest,
  remote = false,
  localComposer?: LocalComposerPress,
): ChatSendMessageRequest {
  const { steerTurnId, ...sent } = withoutHostMarks(
    queuedInsteadOfSteer(request),
  );
  assertInstructionsSaved(request);
  if (isBotProjectId(sent.projectId) && sent.assistantMode === 'app-advisor')
    delete sent.assistantMode;
  if (sent.subscriptionBillingOverride === true)
    delete sent.subscriptionBillingOverride;
  const refusal = followUpRefusal(queuedInsteadOfSteer(request), localComposer);
  if (refusal) throw refusal;
  const steer = sent.sendWhileRunning === 'steer';
  const paired = remote || request.remoteInput === true;
  if (!steer && !paired && sent.projectId === PIPELINE_EDITOR_PROJECT_ID)
    delete sent.pluginSelections;
  if (
    !paired &&
    takesSavedPlugins(sent.projectId) &&
    sent.pluginSelections &&
    hasAnySelections(sent.pluginSelections)
  )
    delete sent.pluginSelections;
  try {
    assertDaemonCarriesFollowUp(
      paired && isBotHandOff(request)
        ? { ...sent, initiationSource: 'user' }
        : sent,
      paired,
    );
  } catch (error) {
    throw refusalFor(request, error);
  }
  return {
    ...sent,
    sendWhileRunning: steer ? 'steer' : 'queue',
    ...(steer && steerTurnId && { steerTurnId }),
  };
}

const sha256 = (input: string): string =>
  createHash('sha256').update(input).digest('hex');

export async function buildLaunchIntent(
  req: ChatSendMessageRequest,
  scope: Scope,
  deps: Pick<
    DaemonChatSendLaunchDependencies,
    | 'localComposer'
    | 'resolveCwd'
    | 'findWorkerRoot'
    | 'approvalRevision'
    | 'committedApprovalMode'
    | 'unnamedTakesCommittedMode'
    | 'agent'
    | 'route'
  >,
  billing?: CoreChatTurnBilling,
): Promise<CoreChatTurnLaunchIntent> {
  const unbound = launchRefused(
    'cwd_unbound',
    'This chat has no folder to run in.',
  );
  let cwd: string;
  try {
    cwd = deps.resolveCwd(req.projectId, req.worktreeId, req.selectedRepoId);
  } catch (error) {
    if (deps.localComposer && neverReachedDaemon(error)) throw error;
    throw unbound;
  }
  const root = await deps.findWorkerRoot(scope, cwd);
  checkWindowSend(req.userMessageId);
  if (root === null) throw unbound;
  if (root.checkout === 'failed')
    throw refusedForSetup(
      "The worktree setup didn't finish, so this message wasn't sent. Copy it into a chat in a new worktree.",
    );
  if (
    root.checkout === 'pending' &&
    !(await daemonServesLaunch(CORE_CHAT_TURN_LAUNCH_WORKTREE_SETUP_REVISION))
  )
    throw refusedForSetup(
      'This worktree is still being created. Send your message again when it’s ready.',
    );
  const committed = await deps.committedApprovalMode?.({
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
    userMessageId: req.userMessageId,
  });
  const sent =
    req.approvalMode ??
    (deps.unnamedTakesCommittedMode ? committed : undefined) ??
    'ask';
  const mode =
    committed === undefined ? sent : narrowApprovalMode(committed, sent);
  const logins = deps.route ? {} : await messageLogin(deps.agent?.service);
  checkWindowSend(req.userMessageId);
  const intent = CoreChatTurnLaunchIntentSchema.safeParse({
    cwdRootId: root.id,
    ...turnStartChoices(req),
    ...(req.activePlan && { activePlan: req.activePlan }),
    approval: {
      mode: boundingApprovalMode(
        req.projectId,
        req.worktreeId,
        req.chatId,
        mode,
      ),
      policyRevision: deps.approvalRevision(req),
    },
    mode: {
      planMode: req.planMode ?? null,
      codexProposalMode: req.codexProposalMode ?? null,
    },
    capabilities: { deferredToolsAllowed: req.deferredToolsAllowed ?? null },
    ...(req.inputMode === undefined ? {} : { inputMode: req.inputMode }),
    resume: req.startFreshSession !== true,
    ...(req.startFreshSession === true ? { startFresh: true } : {}),
    reseed: req.codexReconstructionSeedId !== undefined,
    ...(billing && { billing }),
    ...logins,
  });
  if (!intent.success) throw hostStateUnwired();
  return intent.data;
}

export function sendParams(
  req: ChatSendMessageRequest,
  scope: Scope,
  launchIntent: CoreChatTurnLaunchIntent,
  hostSend?: SendParams['hostSend'],
): SendParams {
  const commandId = chatSendCommandId(req.chatId, req.userMessageId, sha256);
  const hostAttachments = hostAttachmentsOf(req);
  const pendingSystemInstructionIds = instructionIdsOf(req);
  return {
    scope,
    commandId,
    _meta: { idempotencyKey: commandId },
    chatId: req.chatId,
    messageId: req.userMessageId,
    text: req.text,
    ...(hostSend ? { hostSend } : {}),
    ...(req.writtenByPerson && { writtenByPerson: true as const }),
    ...planSendAttemptOf(req.userMessageId)?.facts,
    ...(hostAttachments ? { hostAttachments } : {}),
    ...(pendingSystemInstructionIds ? { pendingSystemInstructionIds } : {}),
    launchIntent,
    ...(req.sendWhileRunning === undefined
      ? {}
      : { sendWhileRunning: req.sendWhileRunning }),
    ...(req.steerTurnId === undefined ? {} : { steerTurnId: req.steerTurnId }),
  };
}

export function stoppedSendParams(
  req: ChatSendMessageRequest,
  scope: Scope,
): SendParams {
  const commandId = chatSendCommandId(req.chatId, req.userMessageId, sha256);
  const hostAttachments = hostAttachmentsOf(req);
  return {
    scope,
    commandId,
    _meta: { idempotencyKey: commandId },
    chatId: req.chatId,
    messageId: req.userMessageId,
    text: req.text,
    ...(hostAttachments ? { hostAttachments } : {}),
    ...(req.writtenByPerson && { writtenByPerson: true as const }),
    saveOnly: true,
  };
}

async function assertStoredChatCanRun(
  req: ChatSendMessageRequest,
  deps: DaemonChatSendLaunchDependencies,
  fromDevice = false,
  payer?: ChatPayer,
  statesPayer = payer !== undefined,
): Promise<void> {
  if (deps.assertCanRun) return deps.assertCanRun(req, payer !== undefined);
  if (deps.route) return;
  const { assertDaemonCanRun } = await import('../lib/stored-send-settings');
  await assertDaemonCanRun(req, {
    fromDevice,
    payer,
    statesPayer,
    localComposer: fromDevice || deps.answer ? undefined : deps.localComposer,
  });
}

const refusedInComposer = (error: unknown): never => {
  throw error instanceof Error
    ? Object.assign(new WorkflowChatSendRefusedError(error.message), {
        cause: error,
      })
    : error;
};

const stoppedAgents = async (
  req: ChatSendMessageRequest,
  { stopPress }: PendingLaunch,
): Promise<boolean> =>
  (await agentsStopped(req, stopPress.signal)) && !stopPress.signal.aborted;

const notStartedBeside = ({ stopPress }: PendingLaunch): string =>
  stopPress.signal.aborted
    ? 'The message was stopped before it was sent.'
    : AGENT_STILL_STOPPING;

async function refuseUnsent(
  req: ChatSendMessageRequest,
  deps: DaemonChatSendLaunchDependencies,
  pending: PendingLaunch,
): Promise<never> {
  const { earlierTryMayHaveArrived } = await import('./local-composer-press');
  if (!deps.answer && earlierTryMayHaveArrived(req))
    throw new MainHostedDeliveryUnknownError();
  return refusedInComposer(new Error(notStartedBeside(pending)));
}

async function notifyChatStarted(
  req: ChatSendMessageRequest,
  startedAt: number,
): Promise<void> {
  try {
    const { notifyCanonicalChatStarted } =
      await import('../services/active-chat-input');
    await notifyCanonicalChatStarted(
      {
        projectId: req.projectId,
        worktreeId: req.worktreeId,
        chatId: req.chatId,
      },
      req.userMessageId,
      new Date(startedAt).toISOString(),
    );
  } catch (error) {
    logMainProcessWarn(
      `[chat-send] Could not report the start of ${req.chatId}`,
      error,
    );
  }
}

export interface DaemonChatSendResult extends ChatSendMessageResult {
  readonly agentSendAcceptance?: AgentSendAcceptanceFacts;
  readonly withdrawn?: true;
}

export function routeChatSendToDaemon(
  req: ChatSendMessageRequest,
  deps: DaemonChatSendLaunchDependencies,
): Promise<DaemonChatSendResult | undefined> {
  return trackChatCommand(
    asOneSend(() => sendWithPendingLaunch(queuedInsteadOfSteer(req), deps)),
  );
}

async function sendWithPendingLaunch(
  req: ChatSendMessageRequest,
  deps: DaemonChatSendLaunchDependencies,
): Promise<DaemonChatSendResult | undefined> {
  const pending = beginPendingLaunch(
    chatKey(req.projectId, req.worktreeId, req.chatId),
    req.userMessageId,
  );
  noteSendStoppable(req);
  const place = sendPlaceOf(req.userMessageId);
  if (place) void pending.saved.then(place.leave);
  let sendDeps = deps;
  let outcomeUnknown = false;
  try {
    if (place) {
      const caller = deps.caller();
      if (isDaemonRoutableWindowCaller(caller))
        sendDeps = { ...deps, caller: (): typeof caller => caller };
      await place.earlierSaved;
      if (pending.stopNamedIt) await refuseUnsent(req, deps, pending);
    }
    const result = await sendAndLaunch(req, sendDeps, pending);
    if (
      result?.disposition === 'already_accepted' &&
      (pending.ended || pending.stopPress.signal.aborted) &&
      !pending.answered &&
      !pending.ranBefore
    )
      deps.onStoppedBeforeStart?.();
    return result;
  } catch (caught) {
    const error = deps.answer ? deps.answer.outcome(caught) : caught;
    pending.settleSaved(false);
    if (isLostReply(error)) {
      if (await endedByStop(pending)) return endedAsStopped(deps);
      outcomeUnknown = true;
    }
    if (pending.stopPress.signal.aborted) deps.onStopped?.();
    throw error;
  } finally {
    pending.settleSaved(false);
    pending.sending = false;
    if (!outcomeUnknown || !(await pending.saved))
      pendingLaunches.delete(pending);
  }
}

function endedAsStopped(
  deps: Pick<DaemonChatSendLaunchDependencies, 'onStopped'>,
): ChatSendMessageResult {
  deps.onStopped?.();
  return { disposition: 'already_accepted' };
}

const endedByStop = async (launch: PendingLaunch): Promise<boolean> =>
  launch.ended ||
  (launch.stopping !== undefined && (await launch.stopping.catch(() => false)));

const ANSWER_SETTLED: ReadonlySet<string> = new Set([
  'accepted',
  'parked',
  'rejected',
  'stopped',
]);
const ANSWER_CLAIM_REFUSALS: ReadonlySet<unknown> = new Set([
  'intent_changed',
  'receipt_spent',
]);
const RAN: ReadonlySet<unknown> = new Set(['accepted', 'ended']);
const NEVER_RAN: ReadonlySet<unknown> = new Set(['rejected', 'stopped']);

export function refusedClaimRan(error: unknown): boolean {
  const { claimState, promptNotHandedOver } =
    error instanceof CanopyOperationError
      ? ((error.payload.details ?? {}) as {
          claimState?: unknown;
          promptNotHandedOver?: unknown;
        })
      : {};
  if (claimState === 'ended' && promptNotHandedOver === true) return false;
  if (RAN.has(claimState)) return true;
  if (NEVER_RAN.has(claimState)) return false;
  throw typedChatDaemonError(new CanopyOutcomeUnknownError());
}

async function sendAndLaunch(
  pressed: ChatSendMessageRequest,
  deps: DaemonChatSendLaunchDependencies,
  pending: PendingLaunch,
): Promise<DaemonChatSendResult | undefined> {
  if (resolveChatMessagingRoute(deps)() !== 'daemon') return undefined;
  const caller = deps.caller();
  if (caller && remoteBridgeOfCaller(caller)) {
    await assertStoredChatCanRun(pressed, deps, true).catch(
      (error: unknown) => {
        throw error instanceof CanopyOperationError
          ? atStage(error, 'before_save')
          : error;
      },
    );
    throw deviceUnserved();
  }
  assertDaemonChatWriter(caller, 'core.chat.message.send');
  if (caller === undefined) throw canopyCapabilityUnavailableError();
  assertInstructionsSaved(pressed);
  const hostSend = hostSendOf(pressed, caller, deps.trustedHostSend);
  const fromComposer = isDaemonRoutableCaller(caller);
  const billing =
    deps.answer?.again === undefined
      ? await launchBilling(pressed, hostSend, deps).catch(
          async (error: unknown) => {
            checkWindowSend(pressed.userMessageId);
            if (!fromComposer) throw error;
            if (!deps.answer) {
              if (neverReachedDaemon(error))
                deps.localComposer?.disconnected(error);
              const { earlierTryMayHaveArrived } =
                await import('./local-composer-press');
              if (earlierTryMayHaveArrived(pressed))
                throw new MainHostedDeliveryUnknownError();
            }
            return refusedInComposer(error);
          },
        )
      : undefined;
  const stated = withoutForkFields(withoutStatedBilling(pressed, billing));
  const req =
    hostSend?.initiationSource === 'hook'
      ? { ...stated, initiationSource: undefined }
      : hostSend?.remoteInput
        ? { ...stated, remoteInput: undefined }
        : stated;
  const payer: ChatPayer | undefined =
    billing?.from === 'composer'
      ? {
          aiCreditsRouting: pressed.aiCreditsRouting,
          subscriptionBillingOverride: pressed.subscriptionBillingOverride,
        }
      : undefined;
  const checksChat = deps.answer?.again === undefined;
  if (isAgentStopping(req) && !(await stoppedAgents(req, pending))) {
    if (fromComposer) await refuseUnsent(req, deps, pending);
    const { ChatTurnBusyError } = await import('../services/chat-queue-access');
    throw new ChatTurnBusyError();
  }
  const turnChoices =
    (fromComposer || deps.turnChoices === true) &&
    !deps.answer &&
    !hostSend &&
    (req.initiationSource ?? 'user') === 'user';
  if (fromComposer) {
    if (checksChat)
      await assertStoredChatCanRun(
        req,
        deps,
        false,
        payer,
        pressed.billing !== undefined,
      ).catch((error: unknown) => {
        if (
          error instanceof MainHostedDeliveryUnknownError ||
          error instanceof BackgroundServiceRefusedBeforeSaveError
        )
          throw error;
        return refusedInComposer(error);
      });
  }
  if (
    (turnChoices ||
      (hostSend?.feature === 'usage-resume' && req.autoResume !== undefined)) &&
    req.deferredToolsAllowed === true &&
    !req.remoteInput &&
    takesSavedPlugins(req.projectId) &&
    req.pluginSelections &&
    hasAnySelections(req.pluginSelections)
  ) {
    const { assertPluginsSaved } =
      await import('../services/main-hosted-send-checks');
    await assertPluginsSaved(req, deps.localComposer);
    delete req.pluginSelections;
  }
  const field = firstUnsupportedWireField(req, turnChoices);
  if (field !== undefined) {
    logMainProcessWarn('[chat-send] Unsupported message setting', { field });
    if (fromComposer && !deps.assertCanRun && !deps.route)
      refusedInComposer(
        hostStateUnwired(
          req.deferredToolsAllowed === false
            ? "This message carries settings that cannot be used while the chat's tools are off."
            : "This chat can't use one of the message settings. Check the chat settings and send again.",
        ),
      );
    throw hostStateUnwired();
  }
  if (!deps.rulesLeftToWorker)
    await assertDaemonAppliesSessionRules(
      !req.model &&
        !deps.route &&
        usesPersonalTurnHost(req.executionHarness ?? req.providerType)
        ? await (await import('../lib/stored-send-settings')).sendAsItRuns(req)
        : req,
    );
  if (!fromComposer && checksChat) await assertStoredChatCanRun(req, deps);
  if (
    (hostAttachmentsOf(req) || instructionIdsOf(req)) &&
    (hostSend?.agentSent || hostSend?.managedDelegationDeliveryId !== undefined)
  )
    throw hostStateUnwired();
  const scope = { workspaceId: req.projectId, worktreeId: req.worktreeId };
  const tiersAtRead = deps.policyTierRevision?.(req);
  let intent =
    deps.answer?.again?.intent ??
    deps.agent?.intent ??
    (await buildLaunchIntent(req, scope, deps, billing).catch(
      async (error: unknown) => {
        checkWindowSend(req.userMessageId);
        if (fromComposer && !deps.answer) {
          if (neverReachedDaemon(error))
            deps.localComposer?.disconnected(error);
          if (
            error instanceof CanopyOperationError &&
            setupRefusals.has(error)
          ) {
            const { earlierTryMayHaveArrived } =
              await import('./local-composer-press');
            if (earlierTryMayHaveArrived(req))
              throw new MainHostedDeliveryUnknownError();
            return refusedInComposer(error);
          }
        }
        throw error;
      },
    ));
  if (req.activePlan !== undefined) {
    const { hasTrackedPlanStorage } = await import('../lib/tracked-plan-scope');
    if (
      !intent.activePlan ||
      !turnChoices ||
      !fromComposer ||
      req.sendWhileRunning ||
      req.steerTurnId ||
      !hasTrackedPlanStorage(req.projectId)
    )
      throw hostStateUnwired();
    const ready = deps.activePlanReady ?? activePlanReady;
    if (!(await ready(req, intent.activePlan, pending.stopPress.signal)))
      refusedInComposer(hostStateUnwired());
    checkWindowSend(req.userMessageId);
  }
  const bots = deps.botModeOrigins;
  const plain: SendParams = {
    ...sendParams(req, scope, intent, hostSend),
    ...(bots !== undefined && {
      botModeOrigins: typeof bots === 'string' ? bots : [...bots],
    }),
    ...(deps.admittedSince && { admittedSince: deps.admittedSince }),
  };
  const { agent } = deps;
  if (agent) {
    agent.intent = intent;
    bindVerifiedAgentIntent(req.userMessageId, intent);
    await agent.attempt.prepare(agent.message);
    agent.beforeSave();
  }
  if (!hostSend && !deps.answer && !agent) {
    const sharing = memoryHoldSharedBeforeSend(pending.stopPress.signal);
    if (sharing) await sharing;
  }
  const askedToSaveBefore = agent?.saveAsked === true;
  if (agent) agent.saveAsked = true;
  let params = agent
    ? agent.attempt.ask(plain, agent.message, agent.service?.manifest, true)
    : plain;
  let sessionFailed = false;
  let openingTimedOut = false;
  const send: DaemonChatSendLaunchDependencies['send'] = (sent, options) => {
    const dispatch = (): Promise<SendResult> =>
      sent.hostAttachments
        ? runAsTrustedAttachmentSend(() => deps.send(sent, options))
        : deps.send(sent, options);
    return runAsComposedChatSend(
      params.commandId,
      () =>
        hostSend
          ? runAsTrustedHostSend(hostSend.feature, dispatch, sent)
          : dispatch(),
      (connectTimeout) => {
        sessionFailed = true;
        openingTimedOut = connectTimeout;
      },
    );
  };
  const launchRequestId = chatTurnLaunchRequestId(
    req.chatId,
    req.userMessageId,
    sha256,
  );
  checkWindowSend(req.userMessageId);
  const notWritten = deps.localComposer?.writing();
  const save = (): Promise<SendResult> =>
    whileSendIsWanted(
      {
        stopped: pending.stopPress.signal,
        assertWanted: () => {
          if (isWindowSendDeparted(req.userMessageId))
            throw sendWithdrawn('The sending account changed.');
        },
      },
      () =>
        send(params, {
          caller,
          metadata: { idempotencyKey: params.commandId },
        }),
    );
  const saveHeldResume = (error: unknown): Promise<SendResult> => {
    const allowed =
      hostSend?.feature === 'usage-resume'
        ? allowedApprovalMode(error)
        : undefined;
    if (
      allowed === undefined ||
      !isStricterApprovalMode(allowed, intent.approval.mode)
    )
      throw error;
    intent = { ...intent, approval: { ...intent.approval, mode: allowed } };
    params = { ...params, launchIntent: intent };
    return save();
  };
  const sent = await save()
    .catch(saveHeldResume)
    .catch(throwBusyResume)
    .catch((error: unknown) => {
      agent?.attempt.failed(error);
      if (sessionFailed) {
        notWritten?.();
        if (
          fromComposer &&
          !deps.answer &&
          (openingTimedOut || isDisconnectedChatRead(error))
        )
          deps.localComposer?.disconnected(error);
        throw error;
      }
      const notTaken = isSendNotTaken(error);
      if (notTaken) notWritten?.();
      if (
        fromComposer &&
        ((notTaken && !deps.answer) ||
          refusalOf(error) === CORE_CHAT_FOLLOW_UP_BILLING_UNSERVED)
      ) {
        notWritten?.();
        deps.localComposer?.assertNoEarlierAttempt();
        return refusedInComposer(error);
      }
      throw error;
    });
  planSendAttemptOf(req.userMessageId)?.answered(sent);
  agent?.attempt.answered(sent);
  let replayed =
    deps.answer?.again !== undefined || sent.outcome === 'already_applied';
  if (replayed && sent.reason === CHAT_SEND_STEERED_REASON)
    return { disposition: 'already_accepted' };
  if (hasAgentSessionRuntime())
    markSessionForNextTurnRecreation(req.projectId, req.worktreeId, req.chatId);
  settlePendingSend(pending, sent.launchReceipt !== undefined);
  const acceptance = sent.agentSendAcceptance;
  const queued =
    acceptance?.disposition === 'queued' &&
    acceptance.acceptedInputId === req.userMessageId
      ? acceptance
      : undefined;
  if (!queued && (await endedByStop(pending))) return endedAsStopped(deps);
  const resend = { caller, metadata: { idempotencyKey: params.commandId } };
  const steered = async (): Promise<boolean> =>
    (await send(params, resend)).reason === CHAT_SEND_STEERED_REASON;
  const answerRan = (error: unknown): true => {
    if (!refusedClaimRan(error))
      throw launchRefused('stopped_before_handoff', 'The turn did not start.');
    if (!deps.answer?.claimIsTheWorkers())
      throw typedChatDaemonError(new CanopyOutcomeUnknownError());
    deps.answer.launched('accepted');
    return true;
  };
  const replayLaunched = async (): Promise<boolean> => {
    if (!sent.launchReceipt) return false;
    try {
      await launchAdmittedTurn(
        {
          send: sent,
          scope,
          chatId: req.chatId,
          messageId: req.userMessageId,
          launchRequestId,
          intent: { ...intent, cwdRootId: REPLAY_PROBE_ROOT_ID },
        },
        {
          ...(deps.writes ? { writes: deps.writes } : {}),
          ...(deps.route ? { route: deps.route } : {}),
        },
      );
      return true;
    } catch (error) {
      if (deps.answer && refusalOf(error) !== 'not_admitted')
        return answerRan(error);
      return replayClaimOf(error) === 'launched';
    }
  };
  const withdrawSaved = async (): Promise<boolean> => {
    if (!sent.launchReceipt) return false;
    const receipt = sent.launchReceipt;
    const withdraw = (): ReturnType<typeof stopAdmittedTurn> =>
      stopAdmittedTurn(
        {
          chatId: req.chatId,
          attempt: {
            scope,
            messageId: req.userMessageId,
            eventNamespace: LAUNCH_EVENT_NAMESPACE,
            attemptRef: receipt.attemptRef,
            admissionGeneration: receipt.admissionGeneration,
            turnRunId: launchRequestId,
            withdrawWaiting: true,
            stopRequestId: `chat-withdraw:${receipt.attemptRef}`,
          },
        },
        {
          ...(deps.route ? { route: deps.route } : {}),
          ...(deps.platform ? { platform: deps.platform } : {}),
          ...(deps.stop ? { stop: deps.stop } : {}),
        },
      );
    const answer = await withdraw()
      .catch((error: unknown) => {
        if (isLostReply(error)) return withdraw();
        throw error;
      })
      .catch((error: unknown) => {
        logMainProcessWarn(
          `[chat-send] Could not withdraw the refused attempt ${receipt.attemptRef} of ${req.chatId}/${req.userMessageId}`,
          error,
        );
        return undefined;
      });
    if (answer?.attemptStop !== 'stopped') return false;
    const plan = planSendAttemptOf(req.userMessageId);
    if (plan) plan.withdrawn = true;
    return true;
  };
  if (queued) {
    if (
      (pending.withdrawn || agent?.attempt.withdrawn) &&
      ((await endedByStop(pending)) || (await withdrawSaved()))
    )
      return { ...endedAsStopped(deps), withdrawn: true };
    pending.answered = true;
    return {
      disposition: replayed ? 'already_accepted' : 'dispatched',
      agentSendAcceptance: queued,
    };
  }
  const withdrawFresh = async (again = false): Promise<boolean> =>
    (!replayed || again) && (await withdrawSaved()) && sent.queued === true;
  const savedMessage = {
    projectId: req.projectId,
    worktreeId: req.worktreeId,
    chatId: req.chatId,
    userMessageId: req.userMessageId,
  };
  const askToEnd = (): Promise<UnstartedSendAnswer | undefined> =>
    (deps.endUnstarted ?? endUnstartedSendWithOutcome)(savedMessage).catch(
      (error: unknown) => {
        logMainProcessWarn(
          `[chat-send] Could not end the refused message ${req.chatId}/${req.userMessageId}`,
          error,
        );
        return undefined;
      },
    );
  const isEnded = (answer: UnstartedSendAnswer | undefined): boolean =>
    answer?.end === 'ended' ||
    (answer?.end === 'unchanged' && answer.outcome === 'not_started');
  const endedUnstarted = async (): Promise<boolean> =>
    isEnded(await askToEnd());
  const endLater = async (): Promise<void> => {
    try {
      const { leaveAgentSendForLater, noteAgentSend } =
        await import('../services/unconfirmed-agent-sends');
      await noteAgentSend({ ...savedMessage, commandId: params.commandId });
      leaveAgentSendForLater(params.commandId);
    } catch (error) {
      logMainProcessWarn(
        `[chat-send] Could not note the unstarted message ${req.chatId}/${req.userMessageId} to end it later`,
        error,
      );
      reportContainedFailure('chat-send.end_unstarted_later', error);
    }
  };
  const pinned =
    hostSend?.requiredAccountProxyConnectionId !== undefined ||
    hostSend?.expectedAccount !== undefined;
  const resumes =
    hostSend?.feature === 'usage-resume' &&
    hostSend.resumesInterruptedTurn === true &&
    !isBotProjectId(req.projectId);
  const pinnedStartsNow = async (waits: boolean): Promise<void> => {
    if (!pinned || !waits || replayed || !(await withdrawSaved())) return;
    const { ChatTurnBusyError } = await import('../services/chat-queue-access');
    throw new ChatTurnBusyError();
  };
  await pinnedStartsNow(sent.queued === true);
  const returnsText = fromComposer && !deps.answer;
  const agentIsGone = async (): Promise<boolean> =>
    sent.queued === true ||
    !isAgentStopping(req) ||
    (await stoppedAgents(req, pending));
  const approvalChanged = (): boolean =>
    deps.stillAllowed?.() === false ||
    boundingApprovalMode(
      req.projectId,
      req.worktreeId,
      req.chatId,
      intent.approval.mode,
    ) !== intent.approval.mode ||
    (tiersAtRead !== undefined &&
      deps.policyTierRevision?.(req) !== tiersAtRead);
  const endHeld = async (
    agentGone: boolean,
  ): Promise<ChatSendMessageResult> => {
    const chat = chatKey(req.projectId, req.worktreeId, req.chatId);
    if (
      replayed &&
      !deps.answer &&
      launchBindings.has(bindingKey(chat, req.userMessageId))
    )
      return { disposition: 'already_accepted' };
    if (replayed && (await replayLaunched()))
      return { disposition: 'already_accepted' };
    if (deps.answer) replayed = false;
    const tookBack = await withdrawFresh();
    if (await endedByStop(pending)) return endedAsStopped(deps);
    if (tookBack && returnsText)
      return refusedInComposer(
        launchRefused('approval_stale', QUEUED_SEND_WITHDRAWN_MESSAGE),
      );
    throw agentGone
      ? launchRefused('approval_stale', 'The turn did not start.')
      : launchRefused(AGENT_STOPPING_REASON, notStartedBeside(pending));
  };
  const agentGone = await agentIsGone();
  if (
    !agentGone ||
    (deps.answer?.again !== undefined &&
      (await deps.answer.again.stricter())) ||
    approvalChanged()
  )
    return endHeld(agentGone);
  if (agent && sent.launchReceipt)
    try {
      await agent.beforeStart();
      await agent.attempt.beforeClaim();
    } catch (error) {
      await withdrawFresh();
      throw error;
    }
  if (
    agent &&
    (agent.stopPressed || pending.stopPress.signal.aborted) &&
    sent.queued !== true &&
    !agent.startAsked &&
    (!replayed || askedToSaveBefore)
  ) {
    await withdrawSaved();
    return endedAsStopped(deps);
  }
  if (agent) agent.startAsked = true;
  const leftWaiting = (): ChatSendMessageResult => {
    pending.answered = true;
    return { disposition: replayed ? 'already_accepted' : 'dispatched' };
  };
  const endStopped = async (): Promise<ChatSendMessageResult> => {
    if (await endedByStop(pending)) return endedAsStopped(deps);
    if (sent.queued === true) return leftWaiting();
    if (!(await withdrawSaved()) && !(await endedUnstarted())) await endLater();
    return endedAsStopped(deps);
  };
  let withheld: (() => Promise<ChatSendMessageResult>) | undefined;
  const withhold = (end: () => Promise<ChatSendMessageResult>): never => {
    withheld = end;
    throw sendWithdrawn();
  };
  const assertStartWanted = async (): Promise<void> => {
    const assertNotStopped = (): void => {
      if (pending.stopPress.signal.aborted || agent?.stopPressed)
        withhold(endStopped);
    };
    assertNotStopped();
    const agentGone = await agentIsGone();
    assertNotStopped();
    if (!agentGone || approvalChanged()) withhold(() => endHeld(agentGone));
    if (!agent) return;
    try {
      await agent.beforeStart();
      await agent.attempt.beforeClaim();
    } catch (error) {
      if (isBusyRefusal(error)) throw error;
      withhold(async () => {
        await withdrawFresh();
        throw error;
      });
    }
    assertNotStopped();
  };
  const endBusyStart = async (
    error: unknown,
  ): Promise<ChatSendMessageResult> => {
    if (sent.queued === true) return leftWaiting();
    if (agent) throw error;
    const startsPlan = planSendAttemptOf(req.userMessageId) !== undefined;
    if ((startsPlan || resumes) && !replayed && (await withdrawSaved()))
      throw error;
    const answer = await askToEnd();
    if (answer?.end === 'unchanged' && answer.outcome === 'started') {
      pending.ranBefore = true;
      return { disposition: 'already_accepted' };
    }
    if (!isEnded(answer)) {
      if (replayed || answer?.end === 'unchanged')
        throw typedChatDaemonError(new CanopyOutcomeUnknownError());
      if (!(answer && (await withdrawSaved()))) await endLater();
    }
    markRefusedAfterSave(error);
    throw error;
  };
  const launch = (): ReturnType<typeof launchAdmittedTurn> =>
    launchAdmittedTurn(
      {
        send: sent,
        scope,
        chatId: req.chatId,
        messageId: req.userMessageId,
        launchRequestId,
        intent,
      },
      {
        ...(deps.writes ? { writes: deps.writes } : {}),
        ...(deps.route ? { route: deps.route } : {}),
        ...(!deps.answer &&
          !deps.answersQuestion && {
            whileBusy: {
              stopped: [pending.stopPress.signal],
              assertWanted: assertStartWanted,
            },
          }),
      },
    );
  const launchConfirmed = async (): ReturnType<typeof launch> => {
    let answered = await launch();
    while (
      deps.answer &&
      answered.disposition === 'pending' &&
      (await deps.answer.handoffOpen())
    )
      answered = await launch();
    return answered;
  };
  let endedEarly: ChatSendMessageResult | undefined;
  const launched = await launchConfirmed().catch(async (error: unknown) => {
    if (withheld ?? isStartBusy(error)) {
      endedEarly = await (withheld ? withheld() : endBusyStart(error));
      return null;
    }
    if (
      deps.answer &&
      ANSWER_CLAIM_REFUSALS.has(refusalOf(error)) &&
      answerRan(error)
    )
      return null;
    const claim =
      replayed && refusalOf(error) === 'intent_changed' && replayClaimOf(error);
    if (claim === 'launched') {
      pending.ranBefore = true;
      return null;
    }
    if (claim === 'never_ran' || claim === 'unknown')
      throw replayNotSent(claim);
    if (
      pending.stopPress.signal.aborted &&
      refusalOf(error) === 'stopped_before_handoff'
    ) {
      deps.onStopped?.();
      return null;
    }
    if (resumes) {
      if (!pinned && sent.launchReceipt && (await steered())) return null;
      const settled = await settleResumeLaunchRefusal(error, {
        replayed,
        claim: replayClaimOf(error),
        withdraw: withdrawSaved,
      });
      if (settled === 'launched') {
        pending.ranBefore = true;
        return null;
      }
      throw settled === 'refused' ? error : replayNotSent(settled);
    }
    if (sent.launchReceipt && (await steered())) return null;
    if (
      planSendAttemptOf(req.userMessageId) &&
      REFUSED_BEFORE_CLAIM.has(refusalOf(error))
    ) {
      await withdrawFresh(true);
      throw error;
    }
    if (
      !deps.answer &&
      BILLING_CHECK_REFUSALS.has(refusalOf(error)) &&
      (await withdrawFresh()) &&
      returnsText
    )
      return refusedInComposer(error);
    if (
      deps.localComposer &&
      !deps.answer &&
      sent.queued !== true &&
      REFUSED_BEFORE_CLAIM.has(refusalOf(error)) &&
      (await endedUnstarted())
    )
      markRefusedAfterSave(error);
    throw error;
  });
  if (launched === null)
    return endedEarly ?? { disposition: 'already_accepted' };
  if (launched.disposition === 'stopped') {
    if (
      pending.stopPress.signal.aborted &&
      launched.reason === 'stopped_before_handoff'
    )
      return endedAsStopped(deps);
    if (await steered()) return { disposition: 'already_accepted' };
  }
  pending.answered = true;
  if (
    launched.disposition === 'outcome_unknown' ||
    (deps.answer && !ANSWER_SETTLED.has(launched.disposition))
  )
    throw typedChatDaemonError(new CanopyOutcomeUnknownError());
  const chat = chatKey(req.projectId, req.worktreeId, req.chatId);
  if (
    launched.disposition === 'stopped' ||
    launched.disposition === 'rejected'
  ) {
    launchBindings.delete(bindingKey(chat, req.userMessageId));
    if (resumes && replayed) throw replayNotSent('never_ran');
    const why =
      launched.reason === 'harness_unavailable' ||
      launched.reason === 'pairing_revoked'
        ? await storedLaunchReason(
            { ...scope, chatId: req.chatId },
            req.userMessageId,
            deps,
          )
        : undefined;
    throw launchRefused(
      deps.answer ? 'stopped_before_handoff' : launched.reason,
      why ?? 'The turn did not start.',
    );
  }
  const parked = launched.disposition === 'parked';
  await pinnedStartsNow(parked);
  if (launched.disposition === 'parked')
    deps.answer?.launched('parked', launched.queueRevision);
  else deps.answer?.launched('accepted');
  pending.binding = {
    chat,
    messageId: req.userMessageId,
    attemptRef: launched.attemptRef,
    admissionGeneration: launched.admissionGeneration,
    turnRunId: launched.turnRunId,
    blockingTurnId:
      launched.disposition === 'parked' ? launched.blockingTurnId : null,
    ...(pending.ended && !parked
      ? STOPPED
      : (replayed || (pending.mayHaveEnded && !parked)) && UNSURE),
  };
  holdLaunchBinding(pending.binding);
  if (
    deps.onPromptHandedOff &&
    (launched.disposition === 'accepted' ||
      launched.disposition === 'accept_failed')
  )
    try {
      deps.onPromptHandedOff(req);
    } catch (error) {
      logMainProcessWarn(
        `[chat-send] A helper after the hand-off of ${req.chatId}/${req.userMessageId} failed`,
        error,
      );
    }
  if (
    launched.disposition === 'accepted' &&
    launched.newChatStartedAt !== undefined
  )
    await notifyChatStarted(req, launched.newChatStartedAt);
  return {
    disposition: replayed ? 'already_accepted' : 'dispatched',
  };
}

export interface InMainChatStop {
  readonly hasTurn: () => boolean;
  readonly turnId: () => string | undefined;
  readonly stop: (turnId?: string) => Promise<ChatCancelResult>;
  readonly holdsChatState?: () => boolean;
}

interface PressedMainTurn {
  readonly hadTurn: boolean;
  readonly turnId: string | undefined;
}

const DAEMON_STOP_LIMITS_MS = Object.freeze({ retry: 3_000, turn: 15_000 });

class DaemonStopTimeoutError extends CanopyOutcomeUnknownError {}

async function withinStopLimit<Result>(
  call: Promise<Result>,
  limitMs: number,
): Promise<Result> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      call,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new DaemonStopTimeoutError()), limitMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function nothingInMain(
  inMain: InMainChatStop | undefined,
  pressed: PressedMainTurn,
): boolean {
  return !pressed.hadTurn && inMain?.holdsChatState?.() === false;
}

function pressedInMain(inMain: InMainChatStop | undefined): PressedMainTurn {
  return {
    hadTurn: inMain?.hasTurn() ?? false,
    turnId: inMain?.turnId(),
  };
}

function newerTurnInMain(
  inMain: InMainChatStop | undefined,
  pressed: PressedMainTurn,
): boolean {
  return !pressed.hadTurn && inMain?.turnId() !== undefined;
}

async function stopInMainAfterDaemonError(
  inMain: InMainChatStop | undefined,
  pressed: PressedMainTurn,
  daemonError: unknown,
  warn: (message: string, error: unknown) => void,
): Promise<ChatCancelResult> {
  if (
    !inMain ||
    newerTurnInMain(inMain, pressed) ||
    nothingInMain(inMain, pressed)
  )
    throw daemonError;
  const { hadTurn } = pressed;
  try {
    const stopped = await inMain.stop(pressed.turnId);
    if (stopped.outcome ? stopped.outcome === 'stop_requested' : hadTurn) {
      warn('[chat-stop] Daemon stop failed', daemonError);
      return stopped;
    }
  } catch (error) {
    if (hadTurn) throw error;
    warn('[chat-stop] Stop in Electron main failed', error);
  }
  throw daemonError;
}

function isWorkflowChat(req: ChatCancelIpcRequest): boolean {
  return (
    req.projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowChatScope(req.worktreeId)
  );
}

interface DaemonStopCalls {
  readonly runningAtPress: (limitMs: number) => Promise<StoppedDaemonChatTurn>;
  readonly disarmRetry: () => Promise<DaemonStopTimeoutError | undefined>;
  readonly running: (limitMs: number) => Promise<StoppedDaemonChatTurn>;
  readonly launched: () => Promise<ChatCancelResult | undefined>;
  readonly pending: () => Promise<StoppedDaemonChatTurn>;
}

async function stopOnDaemon(
  calls: DaemonStopCalls,
  options: {
    readonly bound: boolean;
    readonly plain: boolean;
    readonly mayRunUnbound: boolean;
    readonly named: boolean;
    readonly atPress: boolean;
    readonly limitMs: number;
  },
): Promise<ChatCancelResult | undefined> {
  const { plain, limitMs } = options;
  const answerOf = (
    stopped: StoppedDaemonChatTurn,
  ): ChatCancelResult | undefined =>
    stopped === false
      ? undefined
      : {
          ...(!plain && { outcome: 'stop_requested' as const }),
          ...(stopped !== true && { resumableTurn: stopped.resumableTurn }),
        };
  const pending = async (): Promise<ChatCancelResult | undefined> =>
    options.mayRunUnbound ? answerOf(await calls.pending()) : undefined;
  if (!options.bound)
    return (
      (options.named
        ? undefined
        : answerOf(await calls.runningAtPress(limitMs))) ?? pending()
    );
  if (options.atPress) {
    const launched = calls.launched();
    const running = calls.runningAtPress(limitMs);
    running.catch(() => undefined);
    return (await launched) ?? answerOf(await running) ?? pending();
  }
  const hung = plain ? await calls.disarmRetry() : undefined;
  const answer = await calls.launched();
  if (answer || !plain || !options.mayRunUnbound) return answer;
  if (hung) throw hung;
  return answerOf(await calls.running(limitMs)) ?? pending();
}

async function stopUnnamedMainTurn(
  inMain: InMainChatStop,
  onDaemon: () => Promise<ChatCancelResult | undefined>,
  warn: (message: string, error: unknown) => void,
): Promise<ChatCancelResult> {
  const stopped = inMain.stop();
  stopped.catch(() => undefined);
  let daemonError: { readonly error: unknown } | undefined;
  const daemonAnswer = await onDaemon().catch((error: unknown) => {
    daemonError = { error };
    return undefined;
  });
  const answer = await stopped;
  if (answer.outcome === 'turn_not_active') {
    if (daemonError) throw daemonError.error;
    return daemonAnswer ?? answer;
  }
  if (daemonError) warn('[chat-stop] Daemon stop failed', daemonError.error);
  return { ...answer, ...daemonAnswer };
}

async function stopAlongsideHook(
  hook: NonNullable<ReturnType<typeof stopWaitingHook>>,
  pressed: PressedMainTurn,
  inMain: InMainChatStop | undefined,
  calls: DaemonStopCalls,
  limitMs: number,
  warn: (message: string, error: unknown) => void,
): Promise<ChatCancelResult> {
  const stopMain = async (): Promise<ChatCancelResult | undefined> => {
    if (pressed.hadTurn && pressed.turnId !== hook.messageId)
      return inMain?.stop(pressed.turnId);
    return undefined;
  };
  const results = await withinStopLimit(
    Promise.allSettled([
      hook.done,
      stopMain(),
      calls.disarmRetry(),
      calls.launched(),
      calls.running(limitMs),
      calls.pending(),
    ]),
    limitMs,
  );
  const failures = results.flatMap((result) =>
    result.status === 'rejected' ? [result] : [],
  );
  for (const { reason } of failures.slice(1))
    warn('[chat-stop] Another Stop beside the waiting hook failed', reason);
  if (failures[0]) throw failures[0].reason;
  const [, main, , daemon] = results;
  return {
    ...(main.status === 'fulfilled' && main.value),
    ...(daemon.status === 'fulfilled' && daemon.value),
  };
}

export async function stopDaemonLaunchedTurn(
  req: ChatCancelIpcRequest,
  deps: {
    readonly caller: () => CanopyCallerDescriptor | undefined;
    readonly oneWindow: boolean;
    readonly runningTurnOnly?: boolean;
    readonly onNothing?: () => void;
    readonly leavesWaiting?: true;
    readonly atPress?: boolean;
    readonly remoteStopAuthorized?: () => boolean;
    readonly cancelRetry?: () => Promise<void>;
    readonly stopRetry?: typeof stopDaemonChatRetry;
    readonly route?: () => AgentHostRoute;
    readonly platform?: () => PlatformOperatingSystem | null;
    readonly stop?: DaemonChatTurnStop;
    readonly inMain?: InMainChatStop;
    readonly warn?: (message: string, error: unknown) => void;
    readonly limitsMs?: { readonly retry: number; readonly turn: number };
    readonly stopLostTerminal?: (req: ChatCancelIpcRequest) => Promise<boolean>;
  },
): Promise<ChatCancelResult | undefined> {
  if (deps.oneWindow || resolveChatTurnCancelRoute(deps)() !== 'daemon')
    return undefined;
  const caller = deps.caller();
  const warn = deps.warn ?? logMainProcessWarn;
  const limits = deps.limitsMs ?? DAEMON_STOP_LIMITS_MS;
  const plain = req.expectedUserMessageId === undefined;
  const disarmRetry = async (): Promise<DaemonStopTimeoutError | undefined> => {
    if (!plain || !deps.cancelRetry) return undefined;
    try {
      await withinStopLimit(deps.cancelRetry(), limits.retry);
      return undefined;
    } catch (error) {
      if (!(error instanceof DaemonStopTimeoutError)) throw error;
      warn('[chat-stop] Daemon retry cancel timed out', error);
      return error;
    }
  };
  const { inMain } = deps;
  const local: boolean = isDaemonRoutableChatWriteCaller(caller);
  if (!local) {
    if (
      plain &&
      caller?.grants.includes('core.chat.write') &&
      deps.remoteStopAuthorized?.() &&
      !isWorkflowChat(req)
    ) {
      const pressed = pressedInMain(inMain);
      const hung = await disarmRetry();
      if (hung) return stopInMainAfterDaemonError(inMain, pressed, hung, warn);
    }
    return undefined;
  }
  const assertStillPaired = (): void => {
    if (caller?.clientInstanceId === REMOTE_STOP_CALLER.clientInstanceId)
      deps.caller();
  };
  let candidates = stopCandidates(
    chatKey(req.projectId, req.worktreeId, req.chatId),
    req.expectedUserMessageId,
  );
  if (!candidates.length && isWorkflowChat(req)) return undefined;
  let launching = launchesOf(req);
  const bound = candidates.length > 0;
  const pressed = pressedInMain(inMain);
  const stopRetry =
    deps.stopRetry ?? (deps.route ? undefined : stopDaemonChatRetry);
  let waiting: ReturnType<typeof stopWaitingHook>;
  if (
    plain &&
    stopRetry &&
    isDaemonRoutableWindowCaller(caller) &&
    caller.grants.includes('core.chat.write')
  ) {
    const stopping = stopWaitingHook(
      req,
      async (expectedUserMessageId) =>
        (await stopRetry({ ...req, expectedUserMessageId })) !== false,
    );
    if (stopping) {
      waiting = stopping;
      candidates = candidates.filter(
        (turn) => turn.messageId !== stopping.messageId,
      );
      launching = launching.filter(
        (turn) => turn.messageId !== stopping.messageId,
      );
    }
  }
  const withdraws = !plain && !deps.leavesWaiting && !deps.runningTurnOnly;
  for (const launch of launching) {
    if (withdraws) launch.withdrawn = true;
    pressStop(launch, req);
  }
  const running = async (
    limitMs: number,
    named?: PendingLaunch,
  ): Promise<StoppedDaemonChatTurn> => {
    if (!stopRetry) return false;
    assertStillPaired();
    const call = stopRetry(
      named ? { ...req, expectedUserMessageId: named.messageId } : req,
    ).then((answer) => {
      if (!answer) return false;
      if (named) noteLaunchStopped(named, true);
      else for (const launch of launching) noteLaunchStopped(launch, false);
      return answer;
    });
    return withinStopLimit(call, limitMs);
  };
  const stopLaunching = async (
    launch: PendingLaunch,
  ): Promise<StoppedDaemonChatTurn> =>
    (await withinStopLimit(launch.saved, limits.turn)) &&
    running(limits.turn, launch);
  const calls: DaemonStopCalls = {
    disarmRetry,
    running,
    runningAtPress: async (limitMs) => {
      const disarmed = disarmRetry();
      const stopped = running(limitMs);
      stopped.catch(() => undefined);
      await disarmed;
      return stopped;
    },
    launched: () =>
      stopLaunchedTurns(
        req,
        candidates,
        { ...deps, assertStillPaired },
        limits.turn,
        (stopped) => {
          for (const launch of launching)
            if (launch.messageId === stopped.messageId)
              noteLaunchStopped(launch, true);
        },
      ),
    pending: async () => {
      for (const launch of launching) {
        const stopping = stopLaunching(launch);
        launch.stopping = stopping.then((stopped) => stopped !== false);
        launch.stopping.catch(() => undefined);
        const stopped = await stopping;
        if (!launch.sending) pendingLaunches.delete(launch);
        if (stopped) return stopped;
      }
      return false;
    },
  };
  if (waiting)
    return stopAlongsideHook(
      waiting,
      pressed,
      inMain,
      calls,
      limits.turn,
      warn,
    );
  if (plain && inMain && pressed.hadTurn && pressed.turnId === undefined)
    return stopUnnamedMainTurn(
      inMain,
      () =>
        stopOnDaemon(calls, {
          bound,
          plain,
          mayRunUnbound: false,
          named: false,
          atPress: false,
          limitMs: limits.turn,
        }),
      warn,
    );
  if (
    inMain &&
    pressed.turnId !== undefined &&
    (plain || req.expectedUserMessageId === pressed.turnId)
  ) {
    let stoppedOnDaemon = false;
    if (plain || !bound)
      try {
        stoppedOnDaemon = (await calls.runningAtPress(limits.retry)) !== false;
      } catch (error) {
        warn('[chat-stop] Daemon retry stop failed', error);
      }
    assertStillPaired();
    const stopped = inMain.stop(pressed.turnId);
    if (!stoppedOnDaemon)
      void calls
        .launched()
        .catch((error: unknown) =>
          warn('[chat-stop] Daemon stop failed', error),
        );
    return stopped;
  }
  let answer: ChatCancelResult | undefined;
  try {
    answer = await stopOnDaemon(calls, {
      bound,
      plain,
      mayRunUnbound: true,
      named: !plain && launching.length > 0,
      atPress: plain && deps.atPress === true,
      limitMs: limits.turn,
    });
  } catch (error) {
    assertStillPaired();
    return stopInMainAfterDaemonError(inMain, pressed, error, warn);
  }
  if (answer) return answer;
  assertStillPaired();
  const endedTerminal = await stopLostTerminalTurn(req, deps).catch(
    (error: unknown): never => {
      deps.onNothing?.();
      throw error;
    },
  );
  if (endedTerminal) return plain ? {} : { outcome: 'stop_requested' };
  assertStillPaired();
  deps.onNothing?.();
  if (plain && newerTurnInMain(inMain, pressed)) return {};
  if (!deps.runningTurnOnly && nothingInMain(inMain, pressed))
    return plain ? {} : { outcome: 'turn_not_active' };
  return undefined;
}

async function stopLostTerminalTurn(
  req: ChatCancelIpcRequest,
  deps: Pick<
    Parameters<typeof stopDaemonLaunchedTurn>[1],
    'route' | 'stopLostTerminal'
  >,
): Promise<boolean> {
  if (deps.route && !deps.stopLostTerminal) return false;
  const stopLostTerminal =
    deps.stopLostTerminal ??
    (await import('../terminal/claude-terminal-turn-recovery'))
      .stopLostClaudeTerminalTurn;
  return stopLostTerminal(req);
}

type LaunchedTurnStopDeps = Parameters<typeof stopAdmittedTurn>[1] & {
  readonly runningTurnOnly?: boolean;
  readonly leavesWaiting?: true;
  readonly assertStillPaired?: () => void;
};

type AttemptStopAnswer = Awaited<ReturnType<typeof stopAdmittedTurn>>;

function stopRequestIdOf({
  attemptRef,
  stopped,
  unsure,
}: LaunchBinding): string {
  if (stopped) return chatResumedTurnStopRequestId(attemptRef);
  return unsure
    ? `chat-stop-again:${attemptRef}:${randomUUID()}`
    : `chat-stop:${attemptRef}`;
}

async function askDaemonToStop(
  req: ChatCancelIpcRequest,
  binding: LaunchBinding,
  deps: LaunchedTurnStopDeps,
  limitMs: number,
): Promise<AttemptStopAnswer> {
  deps.assertStillPaired?.();
  unansweredStops.add(binding);
  const answer = await withinStopLimit(
    stopAdmittedTurn(
      {
        chatId: req.chatId,
        attempt: {
          scope: { workspaceId: req.projectId, worktreeId: req.worktreeId },
          messageId: binding.messageId,
          eventNamespace: LAUNCH_EVENT_NAMESPACE,
          attemptRef: binding.attemptRef,
          admissionGeneration: binding.admissionGeneration,
          turnRunId: binding.turnRunId,
          stopRequestId: stopRequestIdOf(binding),
          ...(deps.runningTurnOnly === true
            ? { runningTurnOnly: true as const }
            : req.expectedUserMessageId === binding.messageId &&
              !deps.leavesWaiting && {
                withdrawWaiting: true as const,
              }),
        },
      },
      deps,
    ),
    limitMs,
  );
  unansweredStops.delete(binding);
  return answer;
}

const RESUMED_STOPS_FOLLOWED = 3;

async function stopLaunchedTurn(
  req: ChatCancelIpcRequest,
  held: LaunchBinding,
  deps: LaunchedTurnStopDeps,
  limitMs: number,
  runs: Set<string>,
): Promise<AttemptStopAnswer> {
  let binding = held;
  for (let asked = 1; ; asked += 1) {
    const replay = unansweredStops.has(binding) && !binding.unsure;
    const answer = await askDaemonToStop(req, binding, deps, limitMs);
    if (
      answer.attemptStop !== 'not_found' ||
      (deps.runningTurnOnly !== true &&
        !deps.leavesWaiting &&
        (binding.blockingTurnId === null ||
          req.expectedUserMessageId !== undefined))
    )
      releaseLaunchBinding(binding);
    if (answer.attemptStop !== 'not_found') runs.add(binding.turnRunId);
    const reached = answer.reachedAttempt;
    if (!reached) return answer;
    runs.add(reached.turnRunId);
    if (!reached.resumeOpen) return answer;
    const advanced = reached.attemptRef !== binding.attemptRef;
    const wasStopped = binding.stopped === true;
    binding = {
      chat: binding.chat,
      messageId: binding.messageId,
      attemptRef: reached.attemptRef,
      admissionGeneration: reached.admissionGeneration,
      turnRunId: reached.turnRunId,
      blockingTurnId: null,
      stopped: true,
    };
    holdLaunchBinding(binding);
    if (
      answer.resumableTurn ||
      (answer.attemptStop === 'stopped' && !replay) ||
      (wasStopped && !advanced) ||
      asked >= RESUMED_STOPS_FOLLOWED
    )
      return answer;
  }
}

async function stopLaunchedTurns(
  req: ChatCancelIpcRequest,
  candidates: readonly LaunchBinding[],
  deps: LaunchedTurnStopDeps,
  limitMs: number,
  onStopped: (stopped: LaunchBinding) => void,
): Promise<ChatCancelResult | undefined> {
  const settledRuns = new Set<string>();
  for (const binding of candidates) {
    if (
      req.expectedUserMessageId === undefined &&
      binding.blockingTurnId !== null &&
      !settledRuns.has(binding.blockingTurnId)
    )
      continue;
    const answer = await stopLaunchedTurn(
      req,
      binding,
      deps,
      limitMs,
      settledRuns,
    );
    if (answer.attemptStop === 'stopped') {
      onStopped(binding);
      return {
        ...(req.expectedUserMessageId !== undefined && {
          outcome: 'stop_requested' as const,
        }),
        ...(answer.resumableTurn && { resumableTurn: answer.resumableTurn }),
      };
    }
  }
  return undefined;
}
