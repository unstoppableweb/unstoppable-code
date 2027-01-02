import { LOCAL_DESKTOP_AUTHORITY_ID } from '../canopy-runtime/desktop-runtime-identity';
import {
  planSendAttemptOf,
  planSendFromCaller,
  type PlanSendAttempt,
} from '../canopy-runtime/plan-send-attempt';
import type { VoiceBridgeIdentity } from '@canopy/protocol/canopy-core';
import {
  CREDITS_CANNOT_PAY_MESSAGE,
  turnPreparationRefusal,
  usesPersonalTurnHost,
  type ToolsOnMainReason,
} from '@canopy/core-runtime/node/agent/tools-on-turns';
import { runAgentHostWrite, toCanopyClientError } from '@canopy/core-client';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  isTerminalBackedInterfaceMode,
  type ChatSendMessageRequest,
  type ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import {
  chatTurnBillingChoice,
  CORE_CHAT_MESSAGE_SEND_OUTSIDE_AGENT_REVISION,
  CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION,
  CoreChatMessageSendResultSchema,
  isUnknownKeyedWriteOutcome,
  WorkerAgentTurnChatRoutingSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CoreChatTurnBilling,
  type CoreChatTurnBillingSource,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { HostedTurnSettings } from '../canopy-runtime/daemon-chat-hosted-turn-settings';
import type { ExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { HeldAgentAnswer } from '../canopy-runtime/agent-async-answer';
import type * as LaunchRouteModule from '../canopy-runtime/daemon-chat-turn-launch-route';
import type { DaemonChatTurnLaunchWrites } from '../canopy-runtime/daemon-chat-turn-launch-route';
import {
  PICKED_ROUTE,
  SENT_BY_DEVICE,
  STATES_PAYER,
  type ChatSendRouteFacts,
} from '../canopy-runtime/chat-send-route-facts';
import {
  carriesHostFacts,
  carriesOnlyWireFields,
} from '../canopy-runtime/chat-send-wire-fields';
import {
  resolveChatMessagingRoute,
  resolveChatSendRoute,
} from '../canopy-runtime/daemon-chat-messaging-route';
import { asDaemonReads } from '../canopy-runtime/agent-chat-send-attempt';
import { typedChatDaemonError } from '../canopy-runtime/daemon-chat-session';
import {
  isSendNotTaken,
  mayBeSavedBefore,
  sendRepeatingWhileBusy,
  SERVICE_BUSY_SEND_MESSAGE,
  whileSendIsWanted,
  type RepeatedSend,
} from '../canopy-runtime/service-overload-repeat';
import type { AppSendMainReason } from '../lib/app-sender-gaps';
import { coreDaemonAppliesChatRules } from '../lib/chat-rule-agents';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import { UNRUN_MESSAGE } from '../lib/unrun-message-refusal';
import { WorkflowChatSendRefusedError } from '../pipeline-editor/workflow-send-refusal';
import { SplitLockError, assertNotSplitLocked } from './split-lock-service';

export const REASON_PLAN_BUSY =
  'The plan implementation target is unavailable or busy.';
export const REASON_PLAN_UNREAD =
  'This chat could not be read just now, so its plan was not started. Try again.';
const REASON_UNCARRIED =
  'This chat has a setting that cannot start a plan on the background service yet.';
const REASON_MESSAGE_UNCARRIED =
  'This chat has a setting that the background service cannot use yet, so nothing was sent.';
const REASON_MESSAGE_UNREAD =
  'This chat could not be read just now, so nothing was sent. Try again.';
const REASON_MESSAGE_OLD_SERVICE =
  'The background service is an older version, so nothing was sent. Restart the app, then send again.';
const REASON_OWN_KEY =
  'Your own API key cannot pay for a plan on the background service yet. Choose another provider for this chat, then try again.';
const REASON_APP_TOKEN =
  'The Claude sign-in token this app was started with cannot pay for a plan on the background service yet. Choose another provider for this chat, then try again.';

const REASON_PAYER_UNREAD =
  "Couldn't check what would pay for this plan on the background service, so nothing was sent. Try again. If it keeps happening, check this chat's billing choice.";

export class PlanSendRefusal extends Error {
  constructor(
    message: string,
    readonly outcome: 'rejected' | 'not_found' = 'rejected',
  ) {
    super(message);
    this.name = 'PlanSendRefusal';
  }
}

export type DaemonRoutedPlan = ChatSendMessageRequest & ChatSendRouteFacts;

interface StartReasons {
  readonly unread: string;
  readonly uncarried: string;
}
const PLAN_REASONS: StartReasons = {
  unread: REASON_PLAN_UNREAD,
  uncarried: REASON_UNCARRIED,
};
const MESSAGE_REASONS: StartReasons = {
  unread: REASON_MESSAGE_UNREAD,
  uncarried: REASON_MESSAGE_UNCARRIED,
};

async function routeToDaemon(
  send: ChatSendMessageRequest,
  startsForDevice: boolean,
): Promise<{
  readonly routed?: DaemonRoutedPlan;
  readonly keptBy?: AppSendMainReason;
}> {
  if (resolveChatMessagingRoute()() !== 'daemon') return {};
  const [{ withStoredSendSettings }, { takeRouteNote }] = await Promise.all([
    import('../lib/stored-send-settings'),
    import('../lib/chat-send-refusals'),
  ]);
  const payerNamedBeforeStart: DaemonRoutedPlan = {
    ...send,
    [STATES_PAYER]: true,
  };
  const routed = await withStoredSendSettings(payerNamedBeforeStart, {
    startsForDevice,
  });
  if (resolveChatSendRoute()(routed) === 'daemon') return { routed };
  return { keptBy: takeRouteNote(routed)?.picked?.keptBy };
}

export async function planRoutedToDaemon(
  send: ChatSendMessageRequest,
  startsForDevice = false,
): Promise<DaemonRoutedPlan | undefined> {
  return (await routeToDaemon(send, startsForDevice)).routed;
}

const unrunReason = (
  keptBy: AppSendMainReason | undefined,
  { executionHarness, providerType }: ChatSendMessageRequest,
): string =>
  turnPreparationRefusal(
    keptBy as ToolsOnMainReason | undefined,
    executionHarness ?? providerType,
  ) ?? UNRUN_MESSAGE;

export async function planPromptRefusal(
  send: ChatSendMessageRequest,
): Promise<string | undefined> {
  const { routed, keptBy } = await routeToDaemon(send, false);
  return routed ? undefined : unrunReason(keptBy, send);
}

export async function planOnDaemon(
  send: ChatSendMessageRequest,
  startsForDevice = false,
): Promise<DaemonRoutedPlan> {
  const { routed, keptBy } = await routeToDaemon(send, startsForDevice);
  if (routed) return routed;
  if (keptBy === 'billing') {
    const { sendAsItRuns } = await import('../lib/stored-send-settings');
    const chosen = await withPlanSettings(send);
    await assertPlanPayerServed(chosen, await sendAsItRuns(chosen));
  }
  throw new PlanSendRefusal(unrunReason(keptBy, send));
}

export async function pairedMessageRoutedToDaemon(
  send: ChatSendMessageRequest,
): Promise<DaemonRoutedPlan | undefined> {
  if (isTerminalBackedInterfaceMode(send.interfaceMode)) return undefined;
  const {
    remoteInput: _remote,
    remoteSenderLabel: _label,
    legacyCodexEffort: _legacy,
    agentSent: _agent,
    asyncQuestionId: _question,
    ...own
  } = send;
  void _remote;
  void _label;
  void _legacy;
  void _agent;
  void _question;
  const native: DaemonRoutedPlan = {
    ...own,
    writtenByPerson: _agent === undefined ? true : undefined,
  };
  Reflect.deleteProperty(native, PICKED_ROUTE);
  Reflect.deleteProperty(native, SENT_BY_DEVICE);
  const {
    aiCreditsRouting: _credits,
    subscriptionBillingOverride: _subscription,
    pluginSelections: _plugins,
    ...carried
  } = native;
  void _credits;
  void _subscription;
  void _plugins;
  if (
    carriesHostFacts(carried) ||
    carried.quickTurn !== undefined ||
    !carriesOnlyWireFields(carried, true)
  )
    return undefined;
  const routed = await planRoutedToDaemon(native, true);
  return routed && (await hasRulesCoreDaemonRefuses(routed))
    ? undefined
    : routed;
}

async function hasRulesCoreDaemonRefuses(
  routed: DaemonRoutedPlan,
): Promise<boolean> {
  const [
    { readHostedTurnSettings },
    { resolveCommittedChatApprovalMode },
    { sendAsItRuns },
  ] = await Promise.all([
    import('../canopy-runtime/daemon-chat-hosted-turn-settings'),
    import('../lib/chat-turn-approval-authority'),
    import('../lib/stored-send-settings'),
  ]);
  const read = await readHostedTurnSettings(routed);
  if (read.status !== 'read') return false;
  const { sessionApprovalRules = [] } = read.stored;
  const runs = await sendAsItRuns(
    routed,
    routed.executionHarness ?? routed.providerType ?? read.stored.providerType,
  );
  const providerType = runs.providerType ?? read.stored.providerType;
  const agent = runs.executionHarness ?? providerType;
  return (
    agent === 'codex' &&
    !coreDaemonAppliesChatRules(agent, sessionApprovalRules, {
      ...runs,
      providerType,
    }) &&
    (await resolveCommittedChatApprovalMode(routed)) === 'full-access'
  );
}

const isNativeProvider = (
  provider: string | undefined,
): provider is 'claude' | 'codex' =>
  provider === 'claude' || provider === 'codex';

async function payerOf(
  send: DaemonRoutedPlan,
): Promise<CoreChatTurnBillingSource> {
  const { projectId, worktreeId, chatId } = send;
  try {
    let provider: string | undefined =
      send.executionHarness ?? send.providerType;
    let model: string | undefined = send.model;
    if (!model) {
      const { answerDaemonModelDefault } =
        await import('../canopy-runtime/daemon-model-default');
      const { selection } = await answerDaemonModelDefault({
        kind: 'owner.model.default',
        workspaceId: projectId,
        ...(isNativeProvider(provider)
          ? { provider }
          : {
              anyProvider: true,
              ...(usesPersonalTurnHost(provider) && { provider }),
            }),
      });
      provider = selection?.provider;
      model = selection?.model;
    }
    if (!model || !isNativeProvider(provider)) return 'pending';
    const { chatTurnPayer } =
      await import('../canopy-runtime/electron-daemon-owner');
    return await chatTurnPayer(provider, model, {
      projectId,
      worktreeId,
      chatId,
      chatRouting: WorkerAgentTurnChatRoutingSchema.safeParse(
        send.aiCreditsRouting,
      ).data,
      subscriptionBillingOverride: send.subscriptionBillingOverride,
    });
  } catch (error) {
    logMainProcessWarn(
      `[plan-send] Could not read what pays for chat ${chatId}`,
      error,
    );
    return 'pending';
  }
}

function withOwedNotes(
  send: DaemonRoutedPlan,
  planId: string | undefined,
  stored: ChatSendMessageRequest['pendingSystemInstructions'],
  addTo: (
    send: DaemonRoutedPlan,
    stored: ChatSendMessageRequest['pendingSystemInstructions'],
  ) => DaemonRoutedPlan,
): DaemonRoutedPlan {
  const pointer = `plan-file-location:${planId ?? ''}`;
  const named = send.pendingSystemInstructions?.some(
    ({ id }) => id === pointer,
  );
  return addTo(
    send,
    named ? stored : stored?.filter(({ id }) => id !== pointer),
  );
}

const PAYER_FIELDS = [
  'aiCreditsRouting',
  'subscriptionBillingOverride',
] as const;

const isPayerUnread = ({
  answered,
  unreadable,
}: Extract<HostedTurnSettings, { status: 'read' }>): boolean =>
  PAYER_FIELDS.some(
    (field) => !answered.includes(field) || unreadable.includes(field),
  );

async function withPlanSettings(
  routed: DaemonRoutedPlan,
  planId?: string,
  reasons: StartReasons = PLAN_REASONS,
): Promise<DaemonRoutedPlan> {
  const [
    { withChoicesOf, withPendingInstructions },
    { readHostedTurnSettings },
  ] = await Promise.all([
    import('../lib/stored-send-settings'),
    import('../canopy-runtime/daemon-chat-hosted-turn-settings'),
  ]);
  const read = await readHostedTurnSettings(routed);
  if (read.status === 'missing')
    throw new PlanSendRefusal('The chat is not available.', 'not_found');
  if (read.status !== 'read')
    throw new PlanSendRefusal(
      read.busy ? SERVICE_BUSY_SEND_MESSAGE : reasons.unread,
    );
  let chosen: DaemonRoutedPlan;
  try {
    chosen = withChoicesOf(routed, read);
  } catch (error) {
    throw error instanceof MessageRefusedBeforeSaveError
      ? new PlanSendRefusal(error.message)
      : error;
  }
  if (isPayerUnread(read)) throw new PlanSendRefusal(reasons.unread);
  const {
    aiCreditsRouting: _credits,
    subscriptionBillingOverride: _subscription,
    pluginSelections: _plugins,
    ...sent
  } = chosen;
  void _credits;
  void _subscription;
  void _plugins;
  if (!carriesOnlyWireFields(sent, reasons === MESSAGE_REASONS))
    throw new PlanSendRefusal(reasons.uncarried);
  const { stored } = read;
  return withOwedNotes(
    {
      ...sent,
      aiCreditsRouting: stored.aiCreditsRouting,
      subscriptionBillingOverride: stored.subscriptionBillingOverride,
    },
    planId,
    stored.pendingSystemInstructions,
    withPendingInstructions,
  );
}

function assertWorktreeUnlocked({
  projectId,
  worktreeId,
}: DaemonRoutedPlan): void {
  try {
    assertNotSplitLocked(projectId, worktreeId, 'sending a chat message');
  } catch (error) {
    throw error instanceof SplitLockError
      ? new PlanSendRefusal(error.message)
      : error;
  }
}

async function withPayer(
  send: DaemonRoutedPlan,
  { unread }: StartReasons,
): Promise<DaemonRoutedPlan> {
  const displayed = await payerOf(send);
  const choice = chatTurnBillingChoice(send, Date.now());
  if (!choice) throw new PlanSendRefusal(unread);
  return { ...send, billing: { from: 'composer', displayed, choice } };
}

export async function daemonPlanSend(
  routed: DaemonRoutedPlan,
  planId: string,
): Promise<DaemonRoutedPlan> {
  assertWorktreeUnlocked(routed);
  return withPayer(await withPlanSettings(routed, planId), PLAN_REASONS);
}

export async function daemonPairedMessage(
  routed: DaemonRoutedPlan,
): Promise<DaemonRoutedPlan> {
  assertWorktreeUnlocked(routed);
  return withPayer(
    await withPlanSettings(routed, undefined, MESSAGE_REASONS),
    MESSAGE_REASONS,
  );
}

export async function pairedRowBilling(
  send: ChatSendMessageRequest,
): Promise<CoreChatTurnBilling | undefined> {
  if (isBotProjectId(send.projectId)) return undefined;
  const { readHostedTurnSettings } =
    await import('../canopy-runtime/daemon-chat-hosted-turn-settings');
  const read = await readHostedTurnSettings(send);
  if (read.status !== 'read' || isPayerUnread(read)) return undefined;
  const { stored } = read;
  const agent = send.executionHarness ?? send.providerType;
  const keepsAgent = agent === undefined || agent === stored.providerType;
  const paidFor: DaemonRoutedPlan = {
    ...send,
    providerType: send.providerType ?? stored.providerType,
    model:
      send.turnOverride?.model ??
      send.model ??
      (keepsAgent ? (read.model ?? undefined) : undefined),
    aiCreditsRouting: stored.aiCreditsRouting,
    subscriptionBillingOverride: stored.subscriptionBillingOverride,
  };
  const displayed = await payerOf(paidFor);
  const choice = chatTurnBillingChoice(paidFor, Date.now());
  return displayed === 'pending' || displayed === 'subscription' || !choice
    ? undefined
    : { from: 'composer', displayed, choice };
}

const BUSY_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

export async function assertChatFreeOnDaemon({
  projectId,
  worktreeId,
  chatId,
}: Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>): Promise<void> {
  const { daemonChatQueue, readSessionChatScope } =
    await import('./session-chat-scope-reads');
  const { daemon } = await readSessionChatScope(projectId, worktreeId);
  if (!daemon) throw new PlanSendRefusal(REASON_PLAN_UNREAD);
  if (
    BUSY_STATUSES.has(daemon.runtimeByChatId[chatId]?.status ?? 'idle') ||
    (daemonChatQueue(daemon, chatId)?.queue.length ?? 0) > 0
  )
    throw new PlanSendRefusal(REASON_PLAN_BUSY);
}

export async function assertDaemonStartsPlan(
  routed: DaemonRoutedPlan,
): Promise<void> {
  assertWorktreeUnlocked(routed);
  const send = await withPlanSettings(routed);
  const [
    { assertDaemonCanRun, sendAsItRuns },
    { assertDaemonAppliesSessionRules },
  ] = await Promise.all([
    import('../lib/stored-send-settings'),
    import('../canopy-runtime/daemon-chat-session-rule-route'),
  ]);
  await assertDaemonCanRun(send, { payer: send });
  const runs = await sendAsItRuns(send);
  await assertDaemonAppliesSessionRules(runs);
  await assertPlanPayerServed(send, runs);
}

async function assertPlanPayerServed(
  send: DaemonRoutedPlan,
  runs: DaemonRoutedPlan,
): Promise<void> {
  const provider = runs.executionHarness ?? runs.providerType;
  if (!isNativeProvider(provider) || !runs.model) return;
  const { unservedTurnBilling } =
    await import('../canopy-runtime/electron-daemon-owner');
  const unserved = await unservedTurnBilling(provider, send, runs.model).catch(
    (error: unknown) => {
      logMainProcessWarn(
        `[plan-send] Could not check what pays for the plan of chat ${send.chatId}`,
        error,
      );
      throw new PlanSendRefusal(REASON_PAYER_UNREAD);
    },
  );
  if (unserved === 'own_key') throw new PlanSendRefusal(REASON_OWN_KEY);
  if (unserved === 'app_token') throw new PlanSendRefusal(REASON_APP_TOKEN);
  if (unserved === 'credits_cannot_pay')
    throw new PlanSendRefusal(CREDITS_CANNOT_PAY_MESSAGE);
  if (unserved === 'billed_route')
    throw new PlanSendRefusal(REASON_PAYER_UNREAD);
}

const LAUNCH_REFUSED = 'core.chat.turn.launch.refused';
const SHOWN_LAUNCH_REFUSALS: ReadonlySet<string> = new Set([
  'native_auth',
  'model_policy_blocked',
  'harness_unavailable',
  'replay_never_ran',
  'replay_unconfirmed',
  'start_service_busy',
]);

function shownReason(error: unknown): string | undefined {
  if (
    error instanceof WorkflowChatSendRefusedError ||
    error instanceof MessageRefusedBeforeSaveError ||
    (error instanceof CanopyOperationError && isSendNotTaken(error))
  )
    return error.message;
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== LAUNCH_REFUSED
  )
    return undefined;
  const reason: unknown = Reflect.get(Object(error.payload.details), 'reason');
  return typeof reason === 'string' &&
    (reason.startsWith('billing_') || SHOWN_LAUNCH_REFUSALS.has(reason))
    ? error.message
    : undefined;
}

function launchWrites(
  { electronDaemonChatTurnLaunchWrites: real }: typeof LaunchRouteModule,
  probeRootId: string,
  onAnswer: () => void,
): DaemonChatTurnLaunchWrites {
  return {
    launch: async (params, attempt, ...rest) => {
      const isProbe = params.intent.cwdRootId === probeRootId;
      let dispatched = false;
      try {
        const result = await real.launch(
          params,
          {
            markReached: () => attempt.markReached(),
            markDispatched: () => {
              dispatched = true;
              attempt.markDispatched();
            },
          },
          ...rest,
        );
        if (!isProbe && result.disposition !== 'outcome_unknown') onAnswer();
        return result;
      } catch (error) {
        if (
          !isProbe &&
          dispatched &&
          !isUnknownKeyedWriteOutcome(toCanopyClientError(error).payload)
        )
          onAnswer();
        throw error;
      }
    },
  };
}

export interface PairedStart {
  readonly bridge: VoiceBridgeIdentity;
  readonly canCommit: () => boolean;
  readonly beforeSave: () => Promise<void>;
}

export interface AgentStart {
  readonly agent: ExternalAgentSender;
  readonly deviceId: string;
  readonly answer?: HeldAgentAnswer;
  readonly canCommit: () => boolean;
  readonly beforeSave: () => Promise<void>;
}

const PAIRED_START_CALLER: CanopyCallerDescriptor = {
  principalId: 'local-desktop-user',
  clientInstanceId: 'desktop-main-chat',
  authorityId: LOCAL_DESKTOP_AUTHORITY_ID,
  interfaceKind: 'desktop',
  grants: ['core.chat.read', 'core.chat.write'],
};

export async function startPairedMessageOnDaemon(
  send: DaemonRoutedPlan,
  device: PairedStart,
): Promise<ChatSendMessageResult> {
  if (planSendAttemptOf(send.userMessageId)) throw planSendFromCaller();
  return startOnDaemon(send, PAIRED_START_CALLER, () => undefined, device);
}

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;

const pairedStartEnded = (): CanopyOperationError =>
  canopyCapabilityUnavailableError(
    'The paired session no longer authorizes this message.',
  );

const allowedStart = (
  { chatId, messageId }: SendParams,
  canCommit: () => boolean,
): RepeatedSend => ({
  chatId,
  messageId,
  assertWanted: () => {
    if (!canCommit()) throw pairedStartEnded();
  },
});

function assertPairedStart(params: SendParams): { fullWindow: boolean } {
  const plan = planSendAttemptOf(params.messageId);
  if (
    plan
      ? !plan.names(params) || !params.trackedPlanImplementation
      : params.trackedPlanImplementation !== undefined
  )
    throw planSendFromCaller();
  if (params.planReviewApproval) throw planSendFromCaller();
  if (params.launchIntent?.billing?.from !== 'composer')
    throw plan
      ? planSendFromCaller()
      : canopyCapabilityUnavailableError(REASON_MESSAGE_OLD_SERVICE);
  return { fullWindow: plan?.fromFullWindow === true };
}

async function sendForDevice(
  params: SendParams,
  device: PairedStart,
): Promise<CanopyInstructionResult<'core.chat.message.send'>> {
  const { fullWindow } = assertPairedStart(params);
  const { desktopPeer } =
    await import('../canopy-runtime/daemon-chat-main-hosted-peer');
  const connection = new AbortController();
  try {
    const client = await desktopPeer.connect(connection.signal);
    await device.beforeSave();
    if (!device.canCommit()) throw pairedStartEnded();
    const operation = 'core.chat.message.send';
    const sent = asDaemonReads(client.manifest, {
      ...params,
      remoteBridge: device.bridge,
      ...(fullWindow && { pairedFullWindow: true }),
    });
    return CoreChatMessageSendResultSchema.parse(
      await whileSendIsWanted({ recheck: device.beforeSave }, () =>
        runAgentHostWrite({
          operation,
          daemon: (write) => {
            write.markDispatched();
            return sendRepeatingWhileBusy(
              allowedStart(params, device.canCommit),
              () => client.instruction(operation, sent),
            );
          },
        }),
      ),
    );
  } catch (error) {
    throw typedChatDaemonError(error);
  } finally {
    connection.abort();
  }
}

async function sendForAgent(
  params: SendParams,
  { agent, answer, beforeSave, canCommit }: AgentStart,
): Promise<CanopyInstructionResult<'core.chat.message.send'>> {
  if (
    planSendAttemptOf(params.messageId) ||
    params.trackedPlanImplementation ||
    params.planReviewApproval
  )
    throw planSendFromCaller();
  const { desktopPeer } =
    await import('../canopy-runtime/daemon-chat-main-hosted-peer');
  const connection = new AbortController();
  try {
    const client = await desktopPeer.connect(connection.signal);
    await beforeSave();
    if (!canCommit()) throw pairedStartEnded();
    const operation = answer
      ? 'core.chat.question.respond'
      : 'core.chat.message.send';
    if (
      (client.manifest?.schemaRevisions?.get(operation) ?? 1) <
      (answer
        ? CORE_CHAT_QUESTION_RESPOND_AGENT_START_REVISION
        : CORE_CHAT_MESSAGE_SEND_OUTSIDE_AGENT_REVISION)
    )
      throw canopyCapabilityUnavailableError(REASON_MESSAGE_OLD_SERVICE);
    if (answer) {
      const { launchIntent } = params;
      if (!launchIntent) throw canopyCapabilityUnavailableError();
      const { agentAnswerAsSend, agentAnswerParams } =
        await import('../canopy-runtime/agent-async-answer');
      return agentAnswerAsSend(
        await runAgentHostWrite({
          operation,
          daemon: (write) => {
            write.markDispatched();
            return client.instruction('core.chat.question.respond', {
              ...agentAnswerParams(answer, launchIntent),
              scope: answer.agentAnswer.scope,
              agentStartsHere: true,
            });
          },
        }),
        answer,
        params.commandId,
      );
    }
    const sent: SendParams = {
      ...params,
      agentSend: { version: 1, agentSent: agent },
    };
    return CoreChatMessageSendResultSchema.parse(
      await whileSendIsWanted({ recheck: beforeSave }, () =>
        runAgentHostWrite({
          operation,
          daemon: (write) => {
            write.markDispatched();
            return sendRepeatingWhileBusy(allowedStart(params, canCommit), () =>
              client.instruction('core.chat.message.send', sent),
            );
          },
        }),
      ),
    );
  } catch (error) {
    throw typedChatDaemonError(error);
  } finally {
    connection.abort();
  }
}

export async function startOutsideAgentMessageOnDaemon(
  send: DaemonRoutedPlan,
  start: AgentStart,
): Promise<ChatSendMessageResult> {
  const { holdOutsideAgentSend } =
    await import('../canopy-runtime/outside-agent-sends');
  holdOutsideAgentSend(send, send.userMessageId, start.agent, {
    deviceId: start.deviceId,
    mayStart: start.canCommit,
  });
  return startOnDaemon(
    send,
    PAIRED_START_CALLER,
    () => undefined,
    undefined,
    start,
  );
}

export async function startPairedPlanOnDaemon(
  send: DaemonRoutedPlan,
  attempt: PlanSendAttempt,
  device: PairedStart,
): Promise<void> {
  if (
    attempt !== planSendAttemptOf(send.userMessageId) ||
    !attempt.facts.trackedPlanImplementation ||
    attempt.facts.planReviewApproval ||
    !device.canCommit()
  )
    throw planSendFromCaller();
  await startOnDaemon(
    send,
    PAIRED_START_CALLER,
    () => {
      attempt.started = true;
    },
    device,
  );
}

export async function startPlanOnDaemon(
  send: DaemonRoutedPlan,
  caller: CanopyCallerDescriptor,
  onLaunchAnswer: () => void,
): Promise<void> {
  await startOnDaemon(send, caller, onLaunchAnswer);
}

async function startOnDaemon(
  send: DaemonRoutedPlan,
  caller: CanopyCallerDescriptor,
  onLaunchAnswer: () => void,
  device?: PairedStart,
  agent?: AgentStart,
): Promise<ChatSendMessageResult> {
  const startsPlan = planSendAttemptOf(send.userMessageId) !== undefined;
  const [
    { REPLAY_PROBE_ROOT_ID, routeChatSendToDaemon },
    launchRoute,
    { getDesktopCanopyRuntime },
    { findWorkerRoot },
    { chatTurnApprovalRevision, chatTurnPolicyTierRevision },
    { resolveWorktreeCwd },
    { resolveCommittedChatApprovalMode },
  ] = await Promise.all([
    import('../canopy-runtime/daemon-chat-send-launch'),
    import('../canopy-runtime/daemon-chat-turn-launch-route'),
    import('../canopy-runtime/desktop-runtime-access'),
    import('../agent-runs/turn-runs'),
    import('../agent-runs/turn-approval-revision'),
    import('../lib/resolve-worktree'),
    import('../lib/chat-turn-approval-authority'),
  ]);
  try {
    const sent = await routeChatSendToDaemon(send, {
      caller: () => caller,
      ...(device &&
        (startsPlan
          ? { stillAllowed: device.canCommit }
          : {
              rulesLeftToWorker: true as const,
              turnChoices: true as const,
            })),
      ...(agent && {
        rulesLeftToWorker: true as const,
        turnChoices: true as const,
        ...(agent.answer && { answersQuestion: true as const }),
      }),
      send: (params, options) =>
        agent
          ? sendForAgent(params, agent)
          : device
            ? sendForDevice(params, device)
            : getDesktopCanopyRuntime().instruction(
                'core.chat.message.send',
                params,
                options,
              ),
      findWorkerRoot,
      resolveCwd: resolveWorktreeCwd,
      approvalRevision: chatTurnApprovalRevision,
      policyTierRevision: chatTurnPolicyTierRevision,
      committedApprovalMode: resolveCommittedChatApprovalMode,
      ...((device || agent) && { unnamedTakesCommittedMode: true as const }),
      writes: launchWrites(launchRoute, REPLAY_PROBE_ROOT_ID, onLaunchAnswer),
      onPromptHandedOff: (handedOff) => {
        void nameChat(handedOff);
      },
    });
    if (sent === undefined)
      throw new PlanSendRefusal(
        startsPlan ? REASON_PLAN_UNREAD : REASON_MESSAGE_UNREAD,
      );
    return sent;
  } catch (error) {
    if (
      device &&
      mayBeSavedBefore({
        chatId: send.chatId,
        messageId: send.userMessageId,
      }) &&
      isUnknownKeyedWriteOutcome(toCanopyClientError(error).payload)
    )
      await (
        await import('../canopy-runtime/paired-unanswered-sends')
      ).notePairedSendLost(send);
    const reason = shownReason(error);
    throw reason === undefined
      ? error
      : Object.assign(new PlanSendRefusal(reason), { cause: error });
  }
}

async function nameChat(send: ChatSendMessageRequest): Promise<void> {
  try {
    const [
      { scheduleDaemonChatTitle },
      { scheduleChatSummary },
      { getMainWindow },
      { resolveWorktreeCwd },
      { isCoworkWorkspace },
      { resolveInvocationWorkOwner },
    ] = await Promise.all([
      import('../canopy-runtime/daemon-chat-initial-title'),
      import('../lib/worktree-chat-turn'),
      import('../lib/main-window-focus'),
      import('../lib/resolve-worktree'),
      import('../lib/workspace-registry'),
      import('../agents/work-owner'),
    ]);
    scheduleDaemonChatTitle(send, {
      schedule: scheduleChatSummary,
      getWindow: getMainWindow,
      resolveCwd: resolveWorktreeCwd,
      isCowork: isCoworkWorkspace,
      workOwner: resolveInvocationWorkOwner({
        projectId: send.projectId,
        worktreeId: send.worktreeId,
      }),
    });
  } catch (error) {
    logMainProcessWarn(
      `[plan-send] Could not name chat ${send.chatId} after its plan started`,
      error,
    );
  }
}
