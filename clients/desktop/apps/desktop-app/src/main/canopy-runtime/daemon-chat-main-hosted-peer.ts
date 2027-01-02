import { HOOK_CHAT_FEATURE } from './daemon-chat-seed-trust';
import { checkWindowSend, isWindowSendDeparted } from './window-send-admission';
import {
  asOneSend,
  isBusyRefusal,
  isServiceBusy,
  isStartBusy,
  mayBeSavedBefore,
  readRepeatingWhileBusy,
  SERVICE_BUSY_SEND_MESSAGE,
  sendRepeatingWhileBusy,
  sendWithdrawn,
  serviceBusySend,
  startRepeatingWhileBusy,
  whileSendIsWanted,
} from './service-overload-repeat';
import { retrySendOf, withoutEmptyBotOrigins } from './main-hosted-retries';
import type { LocalComposerPress } from './local-composer-press';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { CanopyClient } from '@canopy/core-client';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import {
  CHAT_SEND_KEY_REUSED_REASON,
  CHAT_SEND_NOT_SAVED_REASON,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { isStricterApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
import {
  hasAnySelections,
  isTerminalBackedInterfaceMode,
  type ChatQueueUpdatedEvent,
  type ChatSendMessageRequest,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_INGEST_GRANT,
  CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES,
  CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS,
  CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION,
  CORE_CHAT_TURN_LAUNCH_BILLING_REVISION,
  chatTurnLaunchRevisionOf,
  CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION,
  CORE_CHAT_TURN_LAUNCH_WAKE_REVISION,
  CoreChatMessageSendResultSchema,
  CoreChatPlanReviewOpenResultSchema,
  CoreChatPlanReviewWithdrawResultSchema,
  CoreChatProviderEventIngestResultSchema,
  CORE_CHAT_FOLLOW_UP_ENDED,
  CoreChatTurnLaunchReceiptSchema,
  CoreChatTurnOwedHistoryClearResultSchema,
  CoreChatTurnOwedHistoryRenderResultSchema,
  CoreChatTurnPromptStartResultSchema,
  CoreChatTurnLaunchResultSchema,
  chatSendCommandId,
  chatTurnLaunchRequestId,
  type CoreChatQueueEntryFile,
  type CoreChatTurnBilling,
  type CoreChatTurnLaunchIntent,
  type CoreChatTurnLaunchParams,
  type CoreChatSendReceiptResult,
  type CoreChatTurnLaunchReceipt,
} from '@canopy/protocol/canopy-core';
import {
  BOT_MODE_ORIGINS_FLOOR,
  NO_BOT_MODE_ORIGINS,
} from '@canopy/protocol/bots/bot-mode-origins';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { z } from 'zod';
import {
  daemonChatRouteSession,
  openDaemonChatSession,
  typedChatDaemonError,
} from './daemon-chat-session';
import { daemonTurnCancelParams } from './core-chat-turn-adapter';
import { heldAsyncAnswer } from './daemon-async-question-answer';
import {
  agentAnswerAsSend,
  agentAnswerParams,
  heldAgentAnswer,
} from './agent-async-answer';
import {
  mainHostedSendQueued,
  mainHostedSendUnsettled,
  refused,
} from './daemon-chat-main-hosted-bridge';
import {
  allLostRows,
  allOwedCancels,
  forgetCancel,
  forgetLostRow,
  MAX_ID_LENGTH,
  MAX_OWED,
  mayHaveLostStop,
  messageTextDigest,
  oweCancel,
  owedCancelNow,
  owedCancelOf,
  restoreCancel,
  stateOfCancel,
  OwedCancelNotSavedError,
  type LostName,
  type LostRow,
  type OwedCancel,
} from './daemon-chat-owed-cancels';
import {
  forgetPairedSend,
  forgetRefusedPairedSend,
  notePairedSendLeft,
  notePairedSendLost,
  wasPairedSendUnanswered,
} from './paired-unanswered-sends';
import { mainHostedRunAdmits } from './daemon-chat-main-hosted-input-route';
import {
  allowedApprovalMode,
  throwBusyResume,
  approvalWidened,
  claimedApprovalMode,
  isStillQueued,
  MAIN_HOSTED_ROW,
  SENDER_AGENT,
  servesMainHostedRows,
  takesMainHostedOffers,
  type PairedSender,
} from './daemon-chat-main-hosted-offer-wire';
import { assertDaemonAppliesSessionRules } from './daemon-chat-session-rule-route';
import {
  MainHostedPromptNotSentError,
  MainHostedSendStoppedError,
  SEND_AS_NEW,
} from './main-hosted-prompts';
import type { MainHostedQueueRowPart } from './main-hosted-queue-row';
import {
  servesHostedWakes,
  type MainHostedRunFacts,
  type MainHostedWakeAnswer,
  type MainHostedWakeAsk,
} from './main-hosted-wake';
import { BackgroundServiceRefusedBeforeSaveError } from '../agent-runs/background-service-refusal';
import { MessageRefusedBeforeSaveError } from '../lib/message-refusal';
import {
  asNamedBySender,
  withStoredChoices,
} from '../lib/stored-send-settings';
import {
  forgetStoppedSend,
  noteStoppedSend,
  resetStoppedSendsForTests,
} from './stopped-send-ends';
import type { PairingState } from '../voice/voice-bridge';
import {
  agentSenderOf,
  agentSenderRefused,
  buildLaunchIntent,
  daemonCarriesWhole,
  daemonServesBilling,
  factsTheQueueLacks,
  filesCannotJoin,
  hostAttachmentsOf,
  hostStateUnwired,
  mainHostedFollowUp,
  namesInstructions,
  refusedClaimRan,
  REPLAY_PROBE_ROOT_ID,
  type ReplayClaim,
  replayClaimOf,
  replayNotSent,
  sendParams,
  stoppedSendParams,
  servesAgentSenders,
  withoutAgentSenderFacts,
} from './daemon-chat-send-launch';
import { isBotHandOff } from './chat-send-route-facts';
import { isKeyHeld, refusalReason } from './held-send-key';
import { markRefusedAfterSave } from './saved-send-refusal';
import { carriesHostFacts } from './chat-send-wire-fields';
import type { MainHostedOwedHistoryClient } from './daemon-chat-owed-history-route';
import {
  agentChatSendAttemptOf,
  asDaemonReads,
  keepUnansweredPairedSend,
  pairedChatSendAttemptOf,
  resetPairedSendsForTests,
  type AgentChatSendAttempt,
  type DaemonRevisions,
  type PairedChatSendAttempt,
} from './agent-chat-send-attempt';
import {
  isPinnedUsageResumeSend,
  mainHostedHostSend,
  type DaemonHostChatFeature,
} from './daemon-host-chat-send';
import {
  planSendAttemptOf,
  planStartsFromFullWindow,
} from './plan-send-attempt';
import { ELECTRON_DAEMON_CHAT_LIFECYCLE_INSTRUCTIONS } from './electron-daemon-definitions/electron-daemon-lanes';
import { refusesStagedLocalFiles } from './staged-opening-files';
import type {
  MainHostedOrgMemoryParams,
  MainHostedTurnClaimFields,
  MainHostedTurnDaemonClient,
  MainHostedTurnTarget,
} from './daemon-chat-provider-event-route';

const TERMINAL = 'core.chat.inputDelivery.terminal';
const retention = z.strictObject({
  outcome: z.enum(['applied', 'not-applied']),
});
const OBSERVE = 'core.chat.inputDelivery.observe';
const END = 'core.chat.turn.endInProcess';
const PROMPT_START = 'core.chat.turn.promptStart';
const CANCEL = 'core.chat.turn.cancel';
const ORG_MEMORY = 'core.chat.turn.orgMemory.record';
const id = z.string().min(1).max(512);
type SendAnswer = z.output<typeof CoreChatMessageSendResultSchema>;
const runNow = z.object({
  commandId: id,
  outcome: z.literal('applied'),
  entityId: id.optional(),
  messageId: id.optional(),
  queuedMessageId: id.optional(),
  queueRevision: z.number().int().nonnegative().optional(),
  precedingQueueIds: z.array(id).max(256).optional(),
});
const claimed = CoreChatTurnLaunchReceiptSchema.extend({
  turnRunId: id,
  durableRevision: z.number().int().nonnegative(),
});
const held = claimed.extend({
  disposition: z.literal('main_hosted'),
  approvalMode: claimedApprovalMode,
  planMode: z.boolean().optional(),
});
const observed = z.strictObject({
  observed: z.boolean(),
  pickup: z.enum(['accepted', 'already-accepted', 'rejected']).optional(),
});
const recorded = z.strictObject({
  outcome: z.enum(['applied', 'duplicate', 'not-applied']),
});
const cancelled = z.object({
  attemptStop: z.enum(CORE_CHAT_TURN_ATTEMPT_STOP_OUTCOMES),
});
const rowCancel = z.object({ outcome: z.string() });
const ended = z.strictObject({
  disposition: z.enum(['ended', 'already_settled', 'not_found']),
});

type Instruction = (
  name: string,
  params: Record<string, unknown>,
  options?: { metadata: { idempotencyKey: string } },
) => Promise<unknown>;
type WaitingScope = Pick<MainHostedTurnTarget, 'projectId' | 'worktreeId'>;

type RowName = { readonly entryId: string } | { readonly messageId: string };

export interface MainHostedPeer {
  readonly assertStoppedOwner?: () => Promise<void>;
  connect(signal: AbortSignal): Promise<{
    instruction: Instruction;
    readonly signal?: AbortSignal;
    readonly manifest?: DaemonRevisions;
  }>;
  intent(
    request: ChatSendMessageRequest,
    billing?: CoreChatTurnBilling,
  ): Promise<CoreChatTurnLaunchIntent>;
  pairing?(sender: PairedSender): Promise<() => PairingState>;
  queues?(
    scope: WaitingScope,
    chatId?: string,
  ): Promise<ChatQueueUpdatedEvent[] | null>;
  row?(
    scope: WaitingScope,
    entry: RowName & { chatId: string; textOffset: number },
  ): Promise<MainHostedQueueRowPart | null | undefined>;
  isInChat?(target: MainHostedTurnTarget): Promise<boolean>;
  receipt?(
    target: MainHostedTurnTarget,
  ): Promise<CoreChatSendReceiptResult['outcome']>;
  supersede?(
    target: MainHostedTurnTarget,
  ): Promise<'applied' | 'superseded' | undefined>;
  readonly servesOrgMemory?: boolean;
  servesAgentSenders?(): Promise<boolean>;
  readonly takesPromptNotHandedOver?: boolean;
}

const providerEventDefinitions: Partial<
  Record<string, { readonly params: unknown }>
> = CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS;
const endParams = providerEventDefinitions[END]?.params;

export const desktopPeer: MainHostedPeer = {
  servesOrgMemory: ORG_MEMORY in ELECTRON_DAEMON_CHAT_LIFECYCLE_INSTRUCTIONS,
  takesPromptNotHandedOver:
    endParams instanceof z.ZodObject &&
    'promptNotHandedOver' in endParams.shape,
  async connect(signal) {
    const client: Pick<
      CanopyClient,
      'instruction' | 'signal' | 'onLeaseEvicted' | 'manifest'
    > = await openDaemonChatSession(
      'electron-main:chat-messaging',
      ['core.chat.write', CORE_CHAT_INGEST_GRANT, 'core.chat.agentSend'],
      signal,
    );
    const send: Instruction = client.instruction.bind(client);
    const instruction: Instruction = (name, params, ...options) =>
      send(
        name,
        name === CANCEL ? daemonTurnCancelParams(client, params) : params,
        ...options,
      );
    const { manifest } = client;
    if (!client.onLeaseEvicted)
      return { instruction, signal: client.signal, manifest };
    const evicted = new AbortController();
    const pinned = AbortSignal.any([client.signal, signal, evicted.signal]);
    pinned.throwIfAborted();
    const off = client.onLeaseEvicted(() => evicted.abort());
    pinned.addEventListener('abort', off, { once: true });
    return { instruction, signal: pinned, manifest };
  },
  async servesAgentSenders() {
    const client = await openDaemonChatSession('electron-main:chat-messaging', [
      'core.chat.write',
      CORE_CHAT_INGEST_GRANT,
      'core.chat.agentSend',
    ]);
    return servesAgentSenders(client.manifest.schemaRevisions);
  },
  async pairing({ controllerDeviceId, bridgeId, ownerInstance }) {
    const { pairingStateOf } = await import('../voice/voice-bridge');
    return () =>
      pairingStateOf({ controllerDeviceId, bridgeId, ownerInstance });
  },
  async queues(scope, chatId) {
    const { readDaemonChatQueue } =
      await import('./daemon-chat-live-turns-route');
    const read = await readDaemonChatQueue(scope);
    if (chatId !== undefined && read?.unreadChatIds.includes(chatId))
      throw refused('row_unread');
    return read?.snapshots ?? null;
  },
  async row(scope, entry) {
    const { readDaemonChatQueueRow } = await import('./main-hosted-queue-row');
    return readDaemonChatQueueRow(scope, entry);
  },
  async isInChat(target) {
    const { mainHostedChatHas } =
      await import('../services/main-hosted-host-chat');
    return mainHostedChatHas(target, target.userMessageId);
  },
  async receipt(target) {
    const { readDaemonChatSendReceipt } = await import('./daemon-chat-route');
    return readDaemonChatSendReceipt({
      scope: {
        workspaceId: target.projectId,
        worktreeId: target.worktreeId,
        chatId: target.chatId,
      },
      commandId: sendCommandId(target),
    });
  },
  async supersede(target) {
    const { projectId: workspaceId, worktreeId, chatId } = target;
    const client = await openDaemonChatSession('electron-main:chat-messaging', [
      'core.chat.write',
      CORE_CHAT_INGEST_GRANT,
      'core.chat.agentSend',
    ]);
    if (!client.manifest.has('operations', 'core.chat.send.supersede'))
      return undefined;
    const { outcome } = await client.instruction('core.chat.send.supersede', {
      scope: { workspaceId, worktreeId },
      chatId,
      commandId: sendCommandId(target),
    });
    return outcome;
  },
  async intent(request, billing) {
    const [
      { findPreparedBotTurnRoot },
      { resolveWorktreeCwd },
      { chatTurnApprovalRevision },
      { resolveCommittedChatApprovalMode },
      { getAppManagedWorkflowAssistantHomeDir },
    ] = await Promise.all([
      import('../app-advisor/bot-turn-home'),
      import('../lib/resolve-worktree'),
      import('../agent-runs/turn-approval-revision'),
      import('../lib/chat-turn-approval-authority'),
      import('../agent-runs/app-managed-turn-root'),
    ]);
    return buildLaunchIntent(
      request.turnOverride?.model
        ? { ...request, model: request.turnOverride.model }
        : request,
      { workspaceId: request.projectId, worktreeId: request.worktreeId },
      {
        findWorkerRoot: findPreparedBotTurnRoot,
        resolveCwd: (projectId, worktreeId, repoId) =>
          getAppManagedWorkflowAssistantHomeDir({
            workspaceId: projectId,
            worktreeId,
          }) ?? resolveWorktreeCwd(projectId, worktreeId, repoId),
        approvalRevision: chatTurnApprovalRevision,
        committedApprovalMode: resolveCommittedChatApprovalMode,
        unnamedTakesCommittedMode: true,
      },
      billing && (await daemonServesBilling({})) ? billing : undefined,
    );
  },
};

export function hasTerminalInputPeer(): boolean {
  return (
    takesMainHostedOffers &&
    TERMINAL in CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS
  );
}

export function hasMainHostedPeer(): boolean {
  return (
    takesMainHostedOffers &&
    END in CORE_CHAT_PROVIDER_EVENT_INSTRUCTION_DEFINITIONS &&
    OBSERVE in CORE_CHAT_INGEST_INSTRUCTION_DEFINITIONS
  );
}

const watcherKind = z.string().min(1).max(256);
const stagedOpening = z.object({
  stagedPrompt: z.object({
    text: z.string().max(524288),
    inputMode: z.enum(['typed', 'voice']).optional(),
    watcherFired: z
      .object({
        kind: watcherKind,
        combinedWatchers: z
          .array(
            z.object({
              kind: watcherKind,
              text: z.string().max(200000),
            }),
          )
          .min(2)
          .max(64)
          .optional(),
      })
      .optional(),
  }),
  automationStartBanner: z
    .object({
      activityName: z.string().min(1).max(256).optional(),
    })
    .optional(),
  constituentUserMessageIds: z
    .array(id.regex(/^[^:]+$/))
    .max(63)
    .optional(),
});
type HostAttachments = ReturnType<typeof hostAttachmentsOf>;
type StagedOpening = z.output<typeof stagedOpening> & {
  stagedPrompt: { hostAttachments?: HostAttachments };
};

function stageOpening(
  request: ChatSendMessageRequest,
  guarded: boolean,
  paired: boolean,
): StagedOpening | undefined {
  const ids =
    request.consolidatedWatcherUserMessageIds?.filter(
      (value) => value !== request.userMessageId,
    ) ?? [];
  const count = request.watcherFired?.combinedWatchers?.length;
  const automation =
    request.initiationSource === 'automation' &&
    !request.managedDelegationDeliveryId &&
    !request.autoResume;
  if (!guarded && !automation && count === undefined && !ids.length)
    return undefined;
  if (
    (!paired && refusesStagedLocalFiles(request, guarded)) ||
    request.agentSent ||
    request.agentSenderProvenance ||
    isTerminalBackedInterfaceMode(request.interfaceMode) ||
    request.autoResume ||
    request.resumesInterruptedTurn ||
    request.initiationSource === 'hook' ||
    request.sendWhileRunning ||
    request.steerTurnId ||
    request.managedDelegationDeliveryId ||
    new Set(ids).size !== ids.length ||
    ids.length !== (count ?? 1) - 1
  )
    throw refused('host_unavailable');
  const activityName = request.automationName?.trim();
  const result = stagedOpening.safeParse({
    stagedPrompt: {
      text: request.text,
      ...(request.inputMode && { inputMode: request.inputMode }),
      ...(request.watcherFired && { watcherFired: request.watcherFired }),
    },
    ...(automation && {
      automationStartBanner: activityName ? { activityName } : {},
    }),
    ...(ids.length && { constituentUserMessageIds: ids }),
  });
  if (!result.success) throw refused('host_unavailable');
  return result.data;
}

interface Opening {
  automationLineage?: { executionContext: string };
  consumedSystemInstructionIds?: string[];
  modelOverride?: string;
  instructionsSnapshot?: string;
  title?: string;
  claimsChatStart?: boolean | 'defer';
  runNowReceipt?: z.output<typeof runNow>;
}

function opening(fields: MainHostedTurnClaimFields): Opening {
  const {
    automationLineage,
    consumedPendingSystemInstructionIds,
    modelOverride,
    instructionsSnapshot,
    title,
    claimsChatStart,
    commandResult,
  } = fields;
  return {
    ...(automationLineage && {
      automationLineage: {
        executionContext: automationLineage.executionContext,
      },
    }),
    ...(consumedPendingSystemInstructionIds && {
      consumedSystemInstructionIds: [...consumedPendingSystemInstructionIds],
    }),
    ...(modelOverride !== undefined && { modelOverride }),
    ...(instructionsSnapshot !== undefined && { instructionsSnapshot }),
    ...(title !== undefined && { title }),
    ...(claimsChatStart !== undefined && { claimsChatStart }),
    ...(commandResult !== undefined && {
      runNowReceipt: runNow.parse(commandResult),
    }),
  };
}

const HELD_ELSEWHERE: ReadonlySet<unknown> = new Set([
  'receipt_spent',
  'intent_changed',
  'generation_superseded',
  'peer_required',
]);
const UNSETTLED: ReadonlySet<string> = new Set([
  'pending',
  'accept_failed',
  'parked',
]);
const DEFINITE_REFUSALS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'failed_precondition',
  'capability_unavailable',
]);
export function holdsNothing(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    DEFINITE_REFUSALS.has(error.payload.kind) &&
    !HELD_ELSEWHERE.has(refusalReason(error))
  );
}

class StartWithheldError extends Error {
  constructor(readonly reason: unknown) {
    super('The start of this message was called off.');
    this.name = 'StartWithheldError';
  }
}

function waitsItsTurn(error: unknown): boolean {
  const reason = refusalReason(error);
  return (
    error instanceof CanopyOperationError &&
    error.payload.kind === 'conflict' &&
    error.payload.code === 'core.chat.turn.launch.refused' &&
    (reason === 'foreground_held' || reason === 'not_first')
  );
}

function lostOutcome(error: unknown): boolean {
  return (
    !holdsNothing(error) &&
    !(
      error instanceof CanopyOperationError &&
      (error.payload.kind === 'conflict' ||
        HELD_ELSEWHERE.has(refusalReason(error)))
    )
  );
}

const isConflict = (error: unknown): boolean =>
  error instanceof CanopyOperationError && error.payload.kind === 'conflict';

const storedNothing = (error: unknown): boolean =>
  holdsNothing(error) || (isConflict(error) && !isKeyHeld(error));

const ASK_CHAT = Symbol('ask-chat');

function namesNoFeature(
  request: ChatSendMessageRequest,
  floored: boolean,
  agent: AgentChatSendAttempt | undefined,
): boolean {
  const {
    watcherFired: _watcher,
    watcherDeliveryId: _delivery,
    hiddenContext: _hidden,
    initiationSource: source,
    ...rest
  } = request;
  void _watcher;
  void _delivery;
  void _hidden;
  return (
    (source === 'app_advisor' && !floored) ||
    carriesHostFacts(agent ? { ...rest, agentSent: undefined } : rest)
  );
}

const isPairedHandOff = (
  request: ChatSendMessageRequest,
  bridge: MainHostedTurnTarget['remoteBridge'],
): boolean => bridge !== undefined && isBotHandOff(request);

export interface MainHostedClaimProbe {
  readonly peer: MainHostedPeer;
  readonly params: CoreChatTurnLaunchParams;
  readonly startNow: boolean;
  readonly staged: boolean;
  readonly queued: boolean;
  readonly opened: boolean;
  readonly behind: boolean;
}

const CLEANUP_REFUSED_ASKS_MAX = 20;

function inspectedClaim(error: unknown): ReplayClaim | 'stopped' {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== 'core.chat.turn.launch.refused'
  )
    return 'unknown';
  const details = z
    .object({
      reason: z.string(),
      claimState: z.string().optional(),
      promptAccepted: z.literal(true).optional(),
      automaticWithdrawal: z.literal(true).optional(),
    })
    .safeParse(error.payload.details).data;
  if (details?.reason === 'stopped_before_handoff')
    return details.automaticWithdrawal ? 'never_ran' : 'stopped';
  if (
    details?.reason === 'intent_changed' &&
    details.promptAccepted &&
    (details.claimState === 'accepted' || details.claimState === 'ended')
  )
    return 'launched';
  const claim = replayClaimOf(error);
  return claim === 'unclaimed' ||
    (claim === 'never_ran' && details?.reason === 'intent_changed')
    ? claim
    : 'unknown';
}

function provedNeverLeft(error: unknown): boolean {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.chat.turn.launch.refused' &&
    z
      .object({
        reason: z.enum([
          'intent_changed',
          'stopped_before_handoff',
          'generation_superseded',
        ]),
        claimState: z.literal('ended'),
        promptNotHandedOver: z.literal(true),
        promptAccepted: z.undefined().optional(),
      })
      .safeParse(error.payload.details).success
  );
}

function endedUnopened(error: unknown): 'main' | 'stopped' | undefined {
  if (
    !(error instanceof CanopyOperationError) ||
    error.payload.code !== 'core.chat.turn.launch.refused'
  )
    return undefined;
  const details = z
    .object({
      reason: z.literal('stopped_before_handoff'),
      claimState: z.literal('stopped'),
      automaticWithdrawal: z.literal(true).optional(),
      cancelledByUser: z.literal(true).optional(),
    })
    .safeParse(error.payload.details).data;
  if (details?.automaticWithdrawal) return 'main';
  return details?.cancelledByUser ? 'stopped' : undefined;
}

async function messageInChat(
  scope: CoreChatTurnLaunchParams['scope'],
  chatId: string,
  messageId: string,
): Promise<boolean | undefined> {
  try {
    const reader = await daemonChatRouteSession(
      {},
      'electron-main:chat-messaging',
      true,
    );
    const page = await reader.query('core.chat.transcript.page', {
      scope: { ...scope, chatId },
    });
    const ids = new Set([
      ...page.messages.map(({ id }) => id),
      ...Object.keys(page.messageOrdinals ?? {}),
    ]);
    if (ids.has(messageId)) return true;
    return ids.size < page.totalMessages ? undefined : false;
  } catch {
    return undefined;
  }
}

function inspectedResult(
  answer: unknown,
  receipt: CoreChatTurnLaunchReceipt,
): ReplayClaim | 'stopped' {
  const result = CoreChatTurnLaunchResultSchema.safeParse(answer).data;
  if (
    !result ||
    result.attemptRef !== receipt.attemptRef ||
    result.admissionGeneration !== receipt.admissionGeneration
  )
    return 'unknown';
  if (result.disposition === 'rejected') return 'never_ran';
  return result.disposition === 'stopped' ? 'stopped' : 'unknown';
}

export async function readUnansweredClaim({
  peer,
  params,
  staged,
  queued,
}: MainHostedClaimProbe): Promise<
  | 'never_ran'
  | 'withdrawn'
  | 'waiting'
  | 'accepted'
  | 'rejected'
  | 'hidden'
  | 'unclaimed'
  | 'unknown'
> {
  const { scope, chatId, messageId } = params;
  const reader = await daemonChatRouteSession(
    {},
    'electron-main:chat-messaging',
    true,
  );
  const { snapshots } = await reader.query('core.chat.queue.snapshot.get', {
    scope,
    entry: { chatId, messageId },
  });
  const row = snapshots
    .filter((snapshot) => snapshot.chatId === chatId)
    .flatMap(({ queue }) => queue)
    .find((entry) => entry.supersedesUserMessageId === messageId);
  if (row)
    return typeof row.revision === 'number' && row.revision > 1
      ? 'unknown'
      : 'waiting';

  const lifetime = new AbortController();
  try {
    const client = await peer.connect(lifetime.signal);
    const answer = await client.instruction('core.chat.turn.launch', params);
    const claim = inspectedResult(answer, params.receipt);
    if ((staged || queued) && (claim === 'never_ran' || claim === 'stopped')) {
      const result = CoreChatTurnLaunchResultSchema.safeParse(answer).data;
      if (
        result?.disposition === 'stopped' ||
        (staged && result?.disposition === 'rejected' && !result.promptWritten)
      )
        return 'hidden';
    }
    if (claim === 'never_ran') return claim;
    if (claim === 'stopped') return 'rejected';
  } catch (error) {
    const typed = typedChatDaemonError(error);
    const claim = inspectedClaim(typed);
    if (claim === 'unclaimed') return claim;
    if (
      typed instanceof CanopyOperationError &&
      typed.payload.code === 'core.chat.turn.launch.refused'
    ) {
      const details = z
        .object({
          reason: z.string(),
          claimState: z.string().optional(),
          promptWritten: z.literal(true).optional(),
          promptNotHandedOver: z.literal(true).optional(),
        })
        .safeParse(typed.payload.details).data;
      if (
        details?.reason === 'generation_superseded' &&
        details.claimState === 'ended' &&
        details.promptNotHandedOver
      )
        return 'rejected';
      if (
        queued &&
        details?.reason === 'stopped_before_handoff' &&
        details.claimState === 'stopped'
      )
        return claim === 'never_ran' ? 'withdrawn' : 'hidden';
      if (
        staged &&
        !details?.promptWritten &&
        ((claim === 'stopped' && details?.claimState === 'stopped') ||
          (claim === 'never_ran' && details?.claimState === 'rejected'))
      )
        return 'hidden';
    }
    if (claim === 'never_ran') return claim;
    if (claim === 'stopped') return 'rejected';
    if (claim === 'launched') return 'accepted';
  } finally {
    lifetime.abort();
  }
  return 'unknown';
}

function deviceFilesRefusal(error: unknown): unknown {
  const reason = refusalReason(error);
  if (reason === 'attachment_path_refused' && error instanceof Error)
    return new MessageRefusedBeforeSaveError(error.message);
  return reason === 'host_send_untrusted'
    ? new MessageRefusedBeforeSaveError(filesCannotJoin().message)
    : error;
}

export type LostClaimRun = 'unknown' | 'ended' | 'none' | 'settled';

type PeerClient = Pick<
  MainHostedTurnDaemonClient,
  | 'open'
  | 'claim'
  | 'ingest'
  | 'promptStart'
  | 'settle'
  | 'terminalInput'
  | 'observeInputDelivery'
  | 'deliverInput'
  | 'openPlanReview'
  | 'withdrawPlanReview'
> &
  Partial<Pick<MainHostedTurnDaemonClient, 'recordOrgMemory'>> & {
    unansweredClaim(): MainHostedClaimProbe | undefined;
    withdrawalProbe(): MainHostedClaimProbe | undefined;
    confirmStop(
      runningOnly: boolean,
      withdrawWaiting: boolean,
    ): Promise<boolean>;
    finishCleanup(release: () => void): void;
    connectionSignal(): AbortSignal | undefined;
    wakeBasis(): MainHostedRunFacts | undefined;
    askWake(ask: MainHostedWakeAsk): Promise<MainHostedWakeAnswer>;
    noteStop(): Promise<boolean>;
    endClaimWait(): void;
    giveUpOffer(stopped: boolean): void;
    lostClaimRun(): LostClaimRun | undefined;
    sendPaired(
      target: MainHostedTurnTarget,
      request: ChatSendMessageRequest,
      billing?: CoreChatTurnBilling,
    ): Promise<void>;
    queueHostSend(
      target: MainHostedTurnTarget,
      request: ChatSendMessageRequest,
      options: {
        readonly feature: DaemonHostChatFeature;
        readonly needsMain: boolean;
      },
    ): Promise<void>;
    readonly owedHistory: MainHostedOwedHistoryClient;
  };

interface JoinedRun {
  readonly localComposer?: LocalComposerPress;
  readonly turnRunId: string;
  readonly pickup: boolean;
}
type FollowUpOutcome = 'accepted' | 'rejected' | 'turn_ended';

const waitingSends = new Map<
  string,
  {
    readonly scope: WaitingScope;
    readonly local: boolean;
    readonly namedNoPlugins: boolean;
  }
>();
const MAX_WAITING_SENDS = 512;
const messageKey = ({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: MainHostedTurnTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId, userMessageId]);

const sending = new Map<string, Promise<void>>();
const sharedSends = new Map<string, Promise<FollowUpOutcome>>();
const stoppedPairedSends = new Map<string, boolean>();

async function whileSending<T>(
  target: MainHostedTurnTarget,
  send: () => Promise<T>,
): Promise<T> {
  const key = messageKey(target);
  const before = sending.get(key);
  let resolve: () => void = () => undefined;
  const over = new Promise<void>((done) => {
    resolve = done;
  });
  sending.set(key, over);
  try {
    await before;
    return await asOneSend(send);
  } finally {
    if (sending.get(key) === over) sending.delete(key);
    resolve();
  }
}

export function sendOnItsWay(
  target: MainHostedTurnTarget,
): Promise<void> | undefined {
  return sending.get(messageKey(target));
}

const owedKey = ({ messageId, ...chat }: OwedCancel): string =>
  messageKey({ ...chat, userMessageId: messageId });

async function readWaitingScopes(peer: MainHostedPeer): Promise<void> {
  const scopes = new Map(
    [...waitingSends.values()].map(({ scope }) => [
      JSON.stringify([scope.projectId, scope.worktreeId]),
      scope,
    ]),
  );
  for (const scope of scopes.values())
    await peer.queues?.(scope).catch(() => undefined);
}

export async function mainHostedDaemonConnected(
  peer: MainHostedPeer = desktopPeer,
): Promise<void> {
  await checkSavedStops(peer).catch(() => undefined);
  await readWaitingScopes(peer);
}

let nextAtLimit: string | undefined;

async function checkSavedStops(
  peer: MainHostedPeer,
  atLimit: { readonly isLate: () => boolean } | undefined = undefined,
): Promise<void> {
  const isLate = (): boolean => atLimit?.isLate() ?? false;
  const all = await allOwedCancels();
  const start = atLimit
    ? Math.max(
        0,
        all.findIndex((owed) => owedKey(owed) === nextAtLimit),
      )
    : 0;
  const inOrder = [...all.slice(start), ...all.slice(0, start)];
  for (const [at, owed] of inOrder.entries()) {
    if (isLate()) return;
    const next = inOrder[(at + 1) % inOrder.length];
    if (atLimit && next) nextAtLimit = owedKey(next);
    if (!sending.has(owedKey(owed)))
      await checkSavedStop(owed, peer, !!atLimit).catch(() => undefined);
  }
  for (const { row, ...scope } of await allLostRows()) {
    if (isLate()) return;
    await settleLostRow(peer, scope, row).catch(() => undefined);
  }
}

const LOOK_LIMIT_MS = 5_000;

async function inTime<T>(
  work: (isLate: () => boolean) => Promise<T>,
): Promise<T | undefined> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => {
      late = true;
      resolve(undefined);
    }, LOOK_LIMIT_MS);
  });
  try {
    return await Promise.race([work(() => late), limit]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

type Look = <T>(
  work: (peer: MainHostedPeer, isLate: () => boolean) => Promise<T>,
) => Promise<T | undefined>;

const lookOnce =
  (peer: MainHostedPeer): Look =>
  (work) =>
    inTime((isLate) => work(peer, isLate));

const lookWhileBusy =
  (peer: MainHostedPeer): Look =>
  async (work) => {
    const deadlineAt = new Date(Date.now() + LOOK_LIMIT_MS).toISOString();
    let busy: { readonly error: unknown } | undefined;
    const repeat = async <T>(read: () => Promise<T>): Promise<T> => {
      try {
        return await readRepeatingWhileBusy(read, deadlineAt);
      } catch (error) {
        if (isServiceBusy(error)) busy = { error };
        throw error;
      }
    };
    const queues = peer.queues?.bind(peer);
    const row = peer.row?.bind(peer);
    const receipt = peer.receipt?.bind(peer);
    const reads: MainHostedPeer = {
      ...peer,
      ...(queues && { queues: (...asked) => repeat(() => queues(...asked)) }),
      ...(row && { row: (...asked) => repeat(() => row(...asked)) }),
      ...(receipt && {
        receipt: (...asked) => repeat(() => receipt(...asked)),
      }),
    };
    const found = await inTime((isLate) => work(reads, isLate));
    if (found === undefined && busy) throw busy.error;
    return found;
  };

async function assertStopFits(
  look: Look,
  target: MainHostedTurnTarget,
): Promise<void> {
  const others = async (): Promise<number> =>
    (await allOwedCancels()).filter(
      (owed) => owedKey(owed) !== messageKey(target),
    ).length;
  if ((await others()) < MAX_OWED) return;
  const unread = await look((peer, isLate) =>
    checkSavedStops(peer, { isLate }),
  ).then(
    () => undefined,
    (error: unknown) => ({ error }),
  );
  if ((await others()) < MAX_OWED) return;
  if (unread) throw unread.error;
  throw new MessageRefusedBeforeSaveError(
    'Too many messages that you stopped are still waiting in your chats. Remove some of them, then send this one again.',
  );
}

type StopSender = NonNullable<OwedCancel['sender']>;
const senderOf = (bridge: MainHostedTurnTarget['remoteBridge']): StopSender =>
  bridge
    ? {
        controllerDeviceId: bridge.controllerDeviceId,
        bridgeId: bridge.bridgeId,
        ownerInstance: bridge.ownerInstance,
      }
    : 'this_computer';
const isSender = (saved: OwedCancel['sender'], sender: StopSender): boolean =>
  typeof saved === 'object' && typeof sender === 'object'
    ? saved.controllerDeviceId === sender.controllerDeviceId &&
      saved.bridgeId === sender.bridgeId &&
      saved.ownerInstance === sender.ownerInstance
    : saved === sender;
const isOfDevice = (
  saved: OwedCancel['sender'],
  { controllerDeviceId }: NonNullable<MainHostedTurnTarget['remoteBridge']>,
): boolean =>
  typeof saved === 'object' && saved.controllerDeviceId === controllerDeviceId;

function sendCommandId({
  chatId,
  userMessageId,
}: MainHostedTurnTarget): string {
  return chatSendCommandId(chatId, userMessageId, (input) =>
    createHash('sha256').update(input).digest('hex'),
  );
}

async function waitingRows(
  peer: MainHostedPeer,
  { projectId, worktreeId }: WaitingScope,
): Promise<LostRow[]> {
  const chats = await peer.queues?.({ projectId, worktreeId });
  if (!chats) throw refused('row_unread');
  return chats.flatMap(({ chatId, queue }) =>
    queue.map(({ id: entryId, supersedesUserMessageId: messageId }) => ({
      chatId,
      entryId,
      ...(messageId !== undefined && { messageId }),
    })),
  );
}

export const stopMayBeLost = (
  look: Look,
  scope: WaitingScope,
  name: LostName,
): Promise<LostRow | boolean> =>
  mayHaveLostStop(scope, name, async () => {
    const rows = await look((peer) => waitingRows(peer, scope));
    if (!rows) throw refused('row_unread');
    return rows;
  });

async function isSettled(
  peer: MainHostedPeer,
  target: MainHostedTurnTarget,
  { taken, end }: { readonly taken: boolean; readonly end: boolean },
): Promise<boolean> {
  const unknown = (): undefined => undefined;
  if (!taken && !end) {
    const receipt = await peer.receipt?.(target).catch(unknown);
    if (receipt !== 'matched') return false;
  }
  return (await peer.supersede?.(target).catch(unknown)) !== undefined;
}

async function settleLostRow(
  peer: MainHostedPeer,
  scope: WaitingScope,
  row: LostRow,
): Promise<boolean> {
  const { chatId, entryId, messageId: userMessageId } = row;
  if (userMessageId === undefined) return false;
  const target = { ...scope, chatId, userMessageId };
  if (await owedRow(peer, target, entryId)) return false;
  if (!(await isSettled(peer, target, { taken: true, end: false })))
    return false;
  await forgetLostRow(scope, row);
  return true;
}

interface BeforeSend {
  readonly stop?: OwedCancel;
  readonly first: boolean;
  readonly taken?: boolean;
  readonly row?: TextRow;
  readonly unread?: unknown;
}

async function earlierTries(
  look: Look,
  target: MainHostedTurnTarget,
): Promise<Omit<BeforeSend, 'stop'>> {
  let unread: unknown;
  const noteUnread = (error: unknown): undefined => {
    unread = error;
  };
  const [receipt, read] = await Promise.all([
    look(async (peer) => peer.receipt?.(target)).catch(noteUnread),
    look(async (peer) => ({
      row: await owedRow(peer, target, undefined),
    })).catch(noteUnread),
  ]);
  return {
    first: receipt === 'missing' && read !== undefined && !read.row,
    taken:
      read?.row !== undefined ||
      (receipt !== undefined && receipt !== 'missing'),
    ...(read?.row && { row: read.row }),
    ...(unread !== undefined && { unread }),
  };
}

const isNotInChat = async (
  peer: MainHostedPeer,
  target: MainHostedTurnTarget,
): Promise<boolean> =>
  (await inTime(async () => peer.isInChat?.(target))) === false;

export async function neverReachedDaemon(
  target: MainHostedTurnTarget,
  peer: MainHostedPeer = desktopPeer,
): Promise<boolean> {
  if (await wasPairedSendUnanswered(target)) return false;
  return (
    (await earlierTries(lookOnce(peer), target)).first &&
    isNotInChat(peer, target)
  );
}

async function lookBeforeSend(
  peer: MainHostedPeer,
  target: MainHostedTurnTarget,
  bridge: MainHostedTurnTarget['remoteBridge'],
  { text, localFacts }: { readonly text: string; readonly localFacts?: string },
): Promise<BeforeSend> {
  const { userMessageId: messageId, projectId, worktreeId, chatId } = target;
  if (
    [projectId, worktreeId, chatId, messageId].some(
      (one) => one.length > MAX_ID_LENGTH,
    )
  )
    throw new MessageRefusedBeforeSaveError(
      "This message can't be sent. Send it as a new message.",
    );
  const look = lookWhileBusy(peer);
  await assertStopFits(look, target).catch(refuseUnread);
  const stop = await owedCancelOf({
    projectId,
    worktreeId,
    chatId,
    messageId,
  }).catch(refuseUnread);
  const lost = await stopMayBeLost(look, target, { chatId, messageId }).catch(
    refuseUnread,
  );
  if (
    (lost &&
      (lost === true ||
        !(await look((reads) => settleLostRow(reads, target, lost)).catch(
          refuseUnread,
        )))) ||
    (stop &&
      (!isSender(stop.sender, senderOf(bridge)) ||
        stop.textDigest !== messageTextDigest(text) ||
        stop.localFacts !== localFacts))
  )
    throw sentBefore();
  return { ...(stop && { stop }), ...(await earlierTries(look, target)) };
}
function sentBefore(): MessageRefusedBeforeSaveError {
  return new MessageRefusedBeforeSaveError(
    "This message may have been stopped before, so it can't go again. It wasn't sent. Send it as a new message.",
  );
}
function refuseUnread(error?: unknown): never {
  if (error instanceof MessageRefusedBeforeSaveError) throw error;
  if (isServiceBusy(error)) throw serviceBusySend(error);
  throw new MessageRefusedBeforeSaveError(
    "Canopy can't read which messages you stopped, so this one wasn't sent. Try again in a moment.",
  );
}

const alsoFor = (
  earlier: OwedCancel | undefined,
  next: OwedCancel,
): OwedCancel =>
  earlier &&
  (earlier.lacks ||
    earlier.textDigest !== next.textDigest ||
    (earlier.revision ?? 1) !== (next.revision ?? 1))
    ? { ...next, lacks: true }
    : next;

const editedSince = (
  row: Pick<TextRow, 'text' | 'revision'>,
  { textDigest, revision, lacks }: OwedCancel,
): boolean =>
  !lacks &&
  (messageTextDigest(row.text) !== textDigest ||
    (row.revision ?? 1) !== (revision ?? 1));

export async function checkSavedStop(
  owed: OwedCancel,
  peer: MainHostedPeer,
  end = false,
): Promise<'gone' | 'edited' | 'waits' | 'unsettled'> {
  const { projectId, worktreeId, chatId, messageId: userMessageId } = owed;
  const target = { projectId, worktreeId, chatId, userMessageId };
  const row = await owedRow(peer, target, owed.queueEntryId);
  if (row && !editedSince(row, owed)) return 'waits';
  const taken = owed.attemptRef !== undefined;
  if (!row && !(await isSettled(peer, target, { taken, end })))
    return 'unsettled';
  await forgetCancel(owed);
  return row ? 'edited' : 'gone';
}

function rememberWaiting(
  target: MainHostedTurnTarget,
  local: boolean,
  request: Pick<ChatSendMessageRequest, 'pluginSelections'> | undefined,
): void {
  const { projectId, worktreeId } = target;
  const scope = { projectId, worktreeId };
  const key = messageKey(target);
  const before = waitingSends.get(key)?.local ?? true;
  waitingSends.set(key, {
    scope,
    local: local && before,
    namedNoPlugins:
      request?.pluginSelections !== undefined &&
      !hasAnySelections(request.pluginSelections),
  });
  const [oldest] = waitingSends.keys();
  if (waitingSends.size > MAX_WAITING_SENDS && oldest !== undefined)
    waitingSends.delete(oldest);
}

export function hasWaitingSend(target: MainHostedTurnTarget): boolean {
  const key = messageKey(target);
  return waitingSends.has(key) || sending.has(key);
}

export interface WaitingRow {
  readonly text: string;
  readonly revision?: number;
  readonly locked: boolean;
  readonly waitingReason?: string;
  readonly files: readonly CoreChatQueueEntryFile[] | 'withheld' | 'unnamed';
  readonly typedHere: boolean;
}

async function queueRow(
  peer: MainHostedPeer,
  { projectId, worktreeId, chatId, userMessageId }: MainHostedTurnTarget,
): Promise<ChatQueueUpdatedEvent['queue'][number] | undefined> {
  const chats = await peer.queues?.({ projectId, worktreeId }, chatId);
  if (!chats) throw refused('row_unread');
  return chats
    .find((chat) => chat.chatId === chatId)
    ?.queue.find(
      ({ supersedesUserMessageId }) =>
        supersedesUserMessageId === userMessageId,
    );
}

type TextRow = Pick<
  MainHostedQueueRowPart,
  | 'id'
  | 'text'
  | 'revision'
  | 'editLocked'
  | 'messageId'
  | 'waitingReason'
  | 'files'
  | 'filesWithheld'
>;

async function wholeRow(
  peer: MainHostedPeer,
  {
    projectId,
    worktreeId,
    chatId,
  }: Omit<MainHostedTurnTarget, 'userMessageId'>,
  name: RowName,
): Promise<TextRow | undefined> {
  let first: MainHostedQueueRowPart | undefined;
  let text = '';
  for (;;) {
    const part = await peer.row?.(
      { projectId, worktreeId },
      { ...name, chatId, textOffset: text.length },
    );
    if (part === undefined && peer.row) return undefined;
    if (!part) throw refused('row_unread');
    first ??= part;
    if (
      part.revision !== first.revision ||
      part.textLength !== first.textLength
    )
      throw refused('row_changed');
    text += part.text;
    if (text.length >= part.textLength) return { ...part, text };
    if (!part.text) throw refused('row_unread');
  }
}

function textRowOf({
  id,
  text,
  revision,
  editLocked,
  supersedesUserMessageId: messageId,
  waitingReason,
}: ChatQueueUpdatedEvent['queue'][number]): TextRow {
  return {
    id,
    text,
    ...(revision !== undefined && { revision }),
    ...(editLocked === true && { editLocked: true as const }),
    ...(messageId !== undefined && { messageId }),
    ...(waitingReason !== undefined && { waitingReason }),
  };
}

async function owedRow(
  peer: MainHostedPeer,
  target: MainHostedTurnTarget,
  entryId: string | undefined,
): Promise<TextRow | undefined> {
  const fromQueue = async (): Promise<TextRow | undefined> => {
    const row = await queueRow(peer, target);
    return row && textRowOf(row);
  };
  if (!peer.row) return fromQueue();
  const name =
    entryId === undefined ? { messageId: target.userMessageId } : { entryId };
  return wholeRow(peer, target, name).catch(fromQueue);
}

export function pairedSendsWait(): boolean {
  return servesMainHostedRows && takesMainHostedOffers;
}

function pairedCannotWait(): CanopyOperationError {
  return Object.assign(
    new CanopyOperationError({
      kind: 'capability_unavailable',
      message:
        "A message from a paired device can't wait here while the agent works. Send it again when the agent is done.",
      details: { reason: 'paired_message_cannot_wait', effects: 'none' },
      retry: { kind: 'never' },
    }),
    { cause: new BackgroundServiceRefusedBeforeSaveError(undefined) },
  );
}

export const PLAN_MODE_CHANGED = 'plan_mode_changed';

export const TERMINAL_DRIVEN = 'terminal_driven';

export async function readPairing(
  peer: MainHostedPeer,
  sender: PairedSender,
): Promise<() => PairingState> {
  return (
    (await peer.pairing?.(sender)) ??
    ((): PairingState => ({ state: 'not_allowed' }))
  );
}

async function cancelRow(
  peer: MainHostedPeer,
  target: MainHostedTurnTarget,
  entryId: string,
  revision?: number,
): Promise<boolean> {
  const { projectId: workspaceId, worktreeId, chatId } = target;
  const lifetime = new AbortController();
  const commandId = `chat-offer-cancel-${randomUUID()}`;
  try {
    const client = await peer.connect(lifetime.signal);
    const { outcome } = rowCancel.parse(
      await client.instruction('core.chat.queue.entry.cancel', {
        scope: { workspaceId, worktreeId },
        chatId,
        commandId,
        entryId,
        ...(revision !== undefined && { entryRevision: revision }),
        _meta: { idempotencyKey: commandId },
      }),
    );
    if (outcome === 'applied' || outcome === 'already_applied') return true;
    if (outcome === 'not_found' && !(await queueRow(peer, target)))
      return false;
    throw refused('row_kept');
  } finally {
    lifetime.abort();
  }
}

function assertStillOffered(
  target: MainHostedTurnTarget,
  { request, row }: OfferedMainHostedSend,
): void {
  if (sendOnItsWay(target)) throw refused('send_on_its_way');
  const { userMessageId: messageId, projectId, worktreeId, chatId } = target;
  const owed = owedCancelNow({ projectId, worktreeId, chatId, messageId });
  if (!owed || editedSince({ text: request.text, ...row }, owed)) return;
  const state = stateOfCancel(owed);
  if (state !== 'gone')
    throw refused(state === 'leaving' ? 'stop_unsettled' : 'stopped');
}

export interface OfferedMainHostedSend {
  readonly receipt: CoreChatTurnLaunchReceipt;
  readonly row: { readonly entryId: string; readonly revision?: number };
  readonly launchRequestId: string;
  readonly intent: CoreChatTurnLaunchIntent;
  readonly runsInPlanMode: () => Promise<boolean>;
  readonly terminalDriven?: () => Promise<boolean>;
  readonly files?: NonNullable<CoreChatTurnLaunchParams['files']>;
  readonly request: ChatSendMessageRequest;
  readonly senderMayRun?: () => boolean;
  readonly assertScheduleMayRun?: () => void;
  readonly mayBeClaimed?: boolean;
}

export function createMainHostedPeer(
  target: MainHostedTurnTarget,
  peer: MainHostedPeer,
  signal: AbortSignal,
  offer?: OfferedMainHostedSend,
): PeerClient {
  const {
    projectId,
    worktreeId,
    chatId,
    userMessageId: messageId,
    remoteBridge,
  } = target;
  const scope = { workspaceId: projectId, worktreeId };
  const heldTarget = { scope: { projectId, worktreeId }, chatId };
  const launchRequestId =
    offer?.launchRequestId ??
    chatTurnLaunchRequestId(chatId, messageId, (input) =>
      createHash('sha256').update(input).digest('hex'),
    );
  let mayWait = false;
  let waitsForMain = false;
  let whole = true;
  let localFacts: string | undefined;
  let sentText = offer?.request.text ?? '';
  let stopNoted = false;
  let before: BeforeSend = { first: true };
  let mine: OwedCancel | undefined;
  let queueEnd: 'left' | 'out' | undefined;
  let staged: StagedOpening | undefined;
  let opened: ChatSendMessageRequest | undefined;
  let agentSendOpened = false;
  let agent: AgentChatSendAttempt | undefined;
  let fresh = false;
  let replayed = false;
  let toldBefore = false;
  let unsure = false;
  let takenBack: 'stopped' | 'already_settled' | undefined;
  let claiming = false;
  let replayUnclaimed = false;
  let lease: AbortSignal | undefined;
  let cleanup: { key: string; cancelled: boolean } | undefined;
  let refusedAsks = 0;
  let queuedAtSend: boolean | undefined;
  let lostClaim = offer?.mayBeClaimed === true;
  let offerVetoed = false;
  let givenUp: 'stopped' | 'unsent' | undefined;
  let lostRun: LostClaimRun = 'unknown';
  const noteLostRun = (run: LostClaimRun): void => {
    if (lostRun === 'unknown') lostRun = run;
  };
  let limitClaimWait: (() => void) | undefined;
  const claimWait = new AbortController();
  let answersQuestion = false;
  let parked = false;
  let behind = false;
  let recoveredRun: string | undefined;
  let boundRun: string | undefined;
  let startNow = false;
  let questionAnswer: ReturnType<typeof heldAsyncAnswer>;
  let admitted:
    | { receipt: CoreChatTurnLaunchReceipt; intent: CoreChatTurnLaunchIntent }
    | undefined = offer && { receipt: offer.receipt, intent: offer.intent };
  let connection: ReturnType<MainHostedPeer['connect']> | undefined;
  let claimedRun: MainHostedRunFacts | undefined;
  let wakeAsk: MainHostedWakeAsk | undefined;
  let holdsWakes = false;
  const client = async (): ReturnType<MainHostedPeer['connect']> => {
    signal.throwIfAborted();
    try {
      connection ??= peer.connect(signal);
      const connected = await connection;
      lease = connected.signal;
      holdsWakes = servesHostedWakes(connected.manifest?.schemaRevisions);
      lease?.throwIfAborted();
      return connected;
    } catch (error) {
      throw typedChatDaemonError(error);
    }
  };
  const assertSendWanted = (sentId: string): void => {
    if (isWindowSendDeparted(sentId))
      throw sendWithdrawn('The sending account changed.');
    if (
      pairedChatSendAttemptOf(sentId)?.cancelled ||
      (sentId === messageId && stopNoted)
    )
      throw sendWithdrawn();
    if (sentId !== messageId) return;
    if (opened) retrySendOf(opened)?.assertWanted();
    try {
      agent?.assertCurrent();
    } catch (error) {
      throw sendWithdrawn(
        error instanceof Error ? error.message : undefined,
        error,
      );
    }
  };
  const call = async (
    name: string,
    params: Record<string, unknown>,
    options?: Parameters<Instruction>[2],
    beforeWrite?: () => void,
  ): Promise<unknown> => {
    signal.throwIfAborted();
    const { instruction, manifest } = await client();
    if (peer.assertStoppedOwner && name === 'core.chat.message.send') {
      await peer.assertStoppedOwner();
      signal.throwIfAborted();
    }
    try {
      const read = asDaemonReads(manifest, params);
      const ask = (): Promise<unknown> =>
        options ? instruction(name, read, options) : instruction(name, read);
      const { messageId: sentId } = params;
      if (name !== 'core.chat.message.send' || typeof sentId !== 'string') {
        beforeWrite?.();
        return await ask();
      }
      checkWindowSend(sentId, true);
      beforeWrite?.();
      return await whileSendIsWanted({ recheck: peer.assertStoppedOwner }, () =>
        sendRepeatingWhileBusy(
          {
            chatId,
            messageId: sentId,
            signal,
            assertWanted: () => assertSendWanted(sentId),
          },
          ask,
        ),
      );
    } catch (error) {
      if (
        name === 'core.chat.turn.launch' &&
        error instanceof CanopyOutcomeUnknownError
      )
        throw error;
      throw typedChatDaemonError(error);
    }
  };
  const assertStartWanted = async (): Promise<void> => {
    const assertNotStopped = (): void => {
      signal.throwIfAborted();
      if (claimWait.signal.aborted) throw refused('stopped_before_handoff');
    };
    assertNotStopped();
    if (opened) retrySendOf(opened)?.assertWanted();
    if (remoteBridge) await assertPaired(remoteBridge);
    await agent?.beforeClaim();
    assertNotStopped();
  };
  const startSaved = async (
    params: CoreChatTurnLaunchParams,
  ): Promise<unknown> => {
    let withheld: { readonly error: unknown } | undefined;
    try {
      return await startRepeatingWhileBusy(
        {
          stopped: [signal, claimWait.signal],
          assertWanted: async () => {
            try {
              await assertStartWanted();
            } catch (error) {
              if (!isBusyRefusal(error)) withheld = { error };
              throw error;
            }
          },
          ...(staged && { busyMessage: SERVICE_BUSY_SEND_MESSAGE }),
        },
        () => call('core.chat.turn.launch', params),
      );
    } catch (error) {
      if (withheld) throw new StartWithheldError(withheld.error);
      throw error;
    }
  };
  const sendForRun = async (
    name: string,
    params: Record<string, unknown>,
    options?: Parameters<Instruction>[2],
  ): Promise<unknown> => {
    signal.throwIfAborted();
    const daemon = await client();
    try {
      return options
        ? await daemon.instruction(name, params, options)
        : await daemon.instruction(name, params);
    } catch (error) {
      throw typedChatDaemonError(error);
    }
  };
  const saveStopped = async (
    request: ChatSendMessageRequest,
  ): Promise<boolean> => {
    if (remoteBridge) throw refused('not_admitted');
    if (
      namesNoFeature(request, false, undefined) ||
      request.watcherFired ||
      (request.asyncQuestionId !== undefined && isBotProjectId(projectId))
    )
      throw hostStateUnwired();
    const params = stoppedSendParams(request, scope);
    const saved = CoreChatMessageSendResultSchema.parse(
      await call('core.chat.message.send', { ...params }),
    );
    if (saved.reason === CHAT_SEND_KEY_REUSED_REASON)
      throw refused('receipt_spent');
    if (
      saved.outcome === 'conflict' ||
      saved.reason === CHAT_SEND_NOT_SAVED_REASON
    )
      throw canopyUnavailableError(saved.reason);
    if (
      saved.commandId !== params.commandId ||
      saved.messageId !== messageId ||
      (saved.entityId !== undefined && saved.entityId !== chatId) ||
      (saved.outcome !== 'applied' && saved.outcome !== 'already_applied')
    )
      throw refused('not_admitted');
    return saved.outcome === 'already_applied';
  };
  const agentParams = async (
    attempt: AgentChatSendAttempt,
    params: ReturnType<typeof sendParams>,
    request: ChatSendMessageRequest,
  ): Promise<ReturnType<typeof sendParams>> => {
    const { manifest } = await client();
    await attempt.prepare(request);
    signal.throwIfAborted();
    return attempt.ask(params, request, manifest);
  };
  const sendAsAgent =
    (attempt: AgentChatSendAttempt): Instruction =>
    (name, params) =>
      whileSendIsWanted({ recheck: () => attempt.recheck() }, async () => {
        try {
          const answer = await call(name, params);
          attempt.answered(CoreChatMessageSendResultSchema.parse(answer));
          return answer;
        } catch (error) {
          attempt.failed(error);
          throw error;
        }
      });
  const probe = ({
    receipt,
    intent,
  }: NonNullable<typeof admitted>): CoreChatTurnLaunchParams => ({
    scope,
    chatId,
    messageId,
    receipt,
    intent: { ...intent, cwdRootId: REPLAY_PROBE_ROOT_ID },
    inspect: remoteBridge ? { remoteBridge } : {},
    ...(agentSendOpened && staged && { opening: staged }),
    launchRequestId,
    revision: agentSendOpened
      ? CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION
      : chatTurnLaunchRevisionOf(intent),
    host: 'electron_main',
    _meta: { idempotencyKey: launchRequestId },
  });
  const waitingRow = async (
    bridge: MainHostedTurnTarget['remoteBridge'],
  ): Promise<Record<string, unknown>> => {
    if (bridge && !pairedSendsWait()) return { remoteBridge: bridge };
    if (!servesMainHostedRows) return {};
    if (!bridge) return MAIN_HOSTED_ROW;
    const pairing = (await readPairing(peer, bridge))();
    if (pairing.state !== 'paired') throw refused('pairing_revoked');
    const { senderLabel } = pairing;
    const pairedSender: PairedSender = {
      ...bridge,
      ...(senderLabel && { senderLabel }),
    };
    return { ...MAIN_HOSTED_ROW, pairedSender };
  };
  const owedNow = (): OwedCancel | undefined => {
    if (!offer && !waitsForMain) return undefined;
    mine = alsoFor(before.stop, {
      projectId,
      worktreeId,
      chatId,
      messageId,
      ...admitted?.receipt,
      textDigest: messageTextDigest(sentText),
      ...(!whole && { lacks: true as const }),
      ...(localFacts !== undefined && { localFacts }),
      ...(offer && {
        queueEntryId: offer.row.entryId,
        ...(offer.row.revision !== undefined && {
          revision: offer.row.revision,
        }),
      }),
      sender: senderOf(remoteBridge),
    });
    return mine;
  };
  const owe = async (): Promise<void> => {
    const owed = owedNow();
    if (owed) await oweCancel(owed);
  };
  const oweAnyway = (): Promise<void> => owe().catch(() => undefined);
  const oweOrUnknown = (): Promise<void> =>
    owe().catch(() => {
      throw mainHostedSendUnsettled();
    });
  const forgetOwed = async (): Promise<boolean> => {
    if (!mine) return true;
    const owed = mine;
    mine = undefined;
    return forgetCancel(owed).catch(() => false);
  };
  const notSent = async (): Promise<void> => {
    waitsForMain = false;
    const { stop } = before;
    if (stop && mine && mine !== stop)
      await restoreCancel(mine, stop).catch(() => undefined);
    if (stop) mine = undefined;
    else await forgetOwed();
  };
  const leaveWaiting = async (typedHere = true): Promise<Error> => {
    queueEnd = 'left';
    fresh = false;
    rememberWaiting(target, typedHere, opened && asNamedBySender(opened));
    const runs = await forgetOwed();
    noteStoppedSend(target, runs ? 'waits' : 'unknown');
    return runs ? mainHostedSendQueued() : mainHostedSendUnsettled();
  };
  const placeOfStopped = async (): Promise<
    'queue' | 'chat' | 'unread' | undefined
  > =>
    stopNoted && waitsForMain
      ? queueRow(peer, target).then(
          (row) => (row ? 'queue' : 'chat'),
          () => 'unread',
        )
      : undefined;
  const takeOut = async (): Promise<void> => {
    const owed = owedNow();
    if (!owed) return;
    await oweCancel(owed).catch(() => undefined);
    try {
      const row = await queueRow(peer, target);
      if (row && messageTextDigest(row.text) !== owed.textDigest) return;
      if (row) await cancelRow(peer, target, row.id, row.revision);
      queueEnd = 'out';
      if (stopNoted) noteStoppedSend(target, 'returned');
      await forgetOwed();
    } catch {}
  };
  const isQueued = (): Promise<boolean | undefined> =>
    queueRow(peer, target).then(
      (row) => row !== undefined,
      () => undefined,
    );
  const toldToWait = async (reason?: string): Promise<Error> => {
    if (whole) return leaveWaiting(reason !== SENDER_AGENT);
    fresh = false;
    await takeOut();
    const { ChatTurnBusyError } =
      await import('../services/chat-queue-service');
    return new ChatTurnBusyError();
  };
  const askFirstTry = async (): Promise<{
    readonly claim: ReplayClaim;
    readonly neverLeft?: boolean;
    readonly unopened?: 'main' | 'stopped';
    readonly movedOn?: boolean;
  }> => {
    if (!admitted) return { claim: 'unclaimed' };
    const params = probe(admitted);
    const known = (claim: ReplayClaim | 'stopped'): ReplayClaim =>
      claim === 'stopped' ? 'unknown' : claim;
    return call('core.chat.turn.launch', params).then(
      (answer) => ({ claim: known(inspectedResult(answer, params.receipt)) }),
      (error: unknown) => {
        const reason = refusalReason(error);
        if (reason === undefined) throw error;
        return {
          claim: known(inspectedClaim(error)),
          neverLeft: provedNeverLeft(error),
          unopened: endedUnopened(error),
          movedOn: reason === 'generation_superseded',
        };
      },
    );
  };
  const probeClaim = async (): Promise<ReplayClaim> =>
    (await askFirstTry()).claim;
  const whereUnopened = async (): Promise<'saved' | 'dropped'> => {
    if (staged || queuedAtSend) return 'dropped';
    const inChat =
      queuedAtSend === false || (await messageInChat(scope, chatId, messageId));
    if (inChat === undefined) throw replayNotSent('unknown');
    return inChat ? 'saved' : 'dropped';
  };
  const repeated = async (
    automatic: boolean,
    resume: boolean,
  ): Promise<{
    readonly alreadyAccepted: boolean;
    readonly notSent?: 'saved' | 'dropped';
    readonly unclaimed?: true;
  }> => {
    const { claim, neverLeft, unopened, movedOn } = await askFirstTry();
    if (neverLeft && !resume)
      return { alreadyAccepted: false, notSent: 'saved' };
    if (!resume && (unopened === 'main' || (unopened === 'stopped' && staged)))
      return { alreadyAccepted: false, notSent: await whereUnopened() };
    if (claim === 'launched') return { alreadyAccepted: true };
    if (claim === 'unclaimed') {
      if (automatic) replayUnclaimed = true;
      return { alreadyAccepted: false, unclaimed: true };
    }
    if (movedOn && !automatic) return { alreadyAccepted: false };
    throw replayNotSent(claim);
  };
  const answerLaunched = async (): Promise<boolean> => {
    if (!admitted) return false;
    const params = probe(admitted);
    const claim = await call('core.chat.turn.launch', params).then(
      (answer) => inspectedResult(answer, params.receipt),
      (error: unknown): ReplayClaim | 'stopped' => {
        const reason = refusalReason(error);
        if (reason === undefined) throw error;
        if (reason === 'intent_changed' || reason === 'receipt_spent')
          return refusedClaimRan(error) ? 'launched' : 'never_ran';
        return inspectedClaim(error);
      },
    );
    if (claim === 'unclaimed') {
      replayUnclaimed = true;
      return false;
    }
    if (claim === 'launched') return true;
    if (claim === 'unknown') throw new CanopyOutcomeUnknownError();
    throw refused('stopped_before_handoff');
  };
  type Withdrawal = z.output<typeof cancelled>['attemptStop'];
  const withdraw = async (
    receipt: CoreChatTurnLaunchReceipt,
    turnRunId: string,
    unlessQueued = false,
    user = false,
    runningOnly = false,
    withdrawWaiting = false,
    invoke: Instruction = call,
  ): Promise<Withdrawal> => {
    const { attemptStop } = cancelled.parse(
      await invoke(CANCEL, {
        chatId,
        reason: 'user',
        attempt: {
          scope,
          messageId,
          eventNamespace: wakeAsk?.eventNamespace ?? 'initial',
          ...receipt,
          turnRunId,
          stopRequestId: `${user ? 'chat-stop' : 'chat-withdraw'}:${receipt.attemptRef}`,
          ...((user || withdrawWaiting) && {
            launchRequestId: wakeAsk?.launchRequestId ?? launchRequestId,
          }),
          ...(runningOnly && { runningOnly: true }),
          ...(withdrawWaiting && !runningOnly && { withdrawWaiting: true }),
          ...(unlessQueued && { unlessQueued: true }),
        },
      }),
    );
    if (attemptStop !== 'not_found') await forgetOwed();
    return attemptStop;
  };
  const askClaim = async (
    params: CoreChatTurnLaunchParams,
    { attemptRef, admissionGeneration }: CoreChatTurnLaunchReceipt,
    cancelledByUser: boolean,
  ): Promise<{ turnRunId: string; open: boolean } | 'none'> => {
    let answer: unknown;
    try {
      if (!params.inspect) throw refused('not_admitted');
      answer = await call('core.chat.turn.launch', params);
    } catch (error) {
      if (lostOutcome(error)) throw error;
      if (
        params.inspect?.remoteBridge &&
        error instanceof CanopyOperationError &&
        error.payload.kind === 'failed_precondition' &&
        error.payload.code === 'core.chat.turn.launch.refused'
      ) {
        const revoked = z
          .strictObject({ reason: z.literal('pairing_revoked'), turnRunId: id })
          .safeParse(error.payload.details).data;
        if (revoked) {
          refusedAsks = 0;
          return { turnRunId: revoked.turnRunId, open: true };
        }
      }
      const state = inspectedClaim(error);
      if (
        state !== 'unknown' ||
        refusalReason(error) === 'generation_superseded'
      ) {
        cleanup = undefined;
        const over = provedNeverLeft(error) ? 'ended' : 'none';
        noteLostRun(
          state === 'launched' || state === 'stopped' ? 'settled' : over,
        );
      }
      if (refusalReason(error) !== 'pairing_unknown') refusedAsks += 1;
      return 'none';
    }
    refusedAsks = 0;
    const run = CoreChatTurnLaunchResultSchema.safeParse(answer).data;
    if (
      run?.attemptRef !== attemptRef ||
      run.admissionGeneration !== admissionGeneration
    )
      return 'none';
    if (
      run.disposition !== 'pending' &&
      run.disposition !== 'outcome_unknown' &&
      run.disposition !== 'main_hosted'
    ) {
      cleanup = undefined;
      noteLostRun(run.disposition === 'stopped' ? 'settled' : 'none');
    }
    if (run.disposition === 'main_hosted')
      return { turnRunId: run.turnRunId, open: true };
    if (
      run.disposition === 'pending' ||
      run.disposition === 'outcome_unknown' ||
      (cancelledByUser && run.disposition === 'parked')
    )
      return { turnRunId: run.turnRunId, open: false };
    return 'none';
  };
  const endLostClaim = async (
    params: CoreChatTurnLaunchParams,
    receipt: CoreChatTurnLaunchReceipt,
    key: string,
    cancelledByUser: boolean,
    withdrawWaiting: boolean,
  ): Promise<z.output<typeof ended>['disposition']> => {
    const answered = (
      stop: Withdrawal,
    ): z.output<typeof ended>['disposition'] =>
      stop === 'stopped' ? 'ended' : stop;
    const stopAttempt = (runId: string): Promise<Withdrawal> =>
      withdraw(
        receipt,
        runId,
        !cancelledByUser,
        cancelledByUser,
        false,
        withdrawWaiting,
      );
    const guardedQueue = !fresh || (!cancelledByUser && queuedAtSend !== false);
    if (!recoveredRun && !guardedQueue && (!remoteBridge || cancelledByUser)) {
      const stop = await stopAttempt(launchRequestId);
      if (stop !== 'not_found') {
        cleanup = undefined;
        return answered(stop);
      }
    }
    for (let ask = 0; ask < 2; ask += 1) {
      const run: { turnRunId: string; open: boolean } | 'none' = recoveredRun
        ? { turnRunId: recoveredRun, open: true }
        : await askClaim(params, receipt, cancelledByUser);
      if (run === 'none') break;
      if (run.open) {
        recoveredRun = run.turnRunId;
        const { disposition } = ended.parse(
          await sendForRun(END, {
            ...heldTarget,
            turnRunId: run.turnRunId,
            outcome: cancelledByUser ? 'cancelled' : 'failed',
            ...(peer.takesPromptNotHandedOver &&
              (replayed && !replayUnclaimed
                ? { turnHandedNothingOver: true as const }
                : { promptNotHandedOver: true as const })),
            _meta: { idempotencyKey: `${key}:${run.turnRunId}` },
          }),
        );
        if (disposition !== 'not_found') {
          cleanup = undefined;
          noteLostRun('ended');
          await forgetOwed();
        }
        if (!startNow || disposition === 'not_found') return disposition;
        if (cancelledByUser) return answered(await stopAttempt(run.turnRunId));
        const claim = await probeClaim().catch(() => undefined);
        return claim === 'never_ran' ? 'ended' : 'already_settled';
      }
      if (guardedQueue) return 'not_found';
      const stop = await stopAttempt(run.turnRunId).catch(
        (error: unknown): Withdrawal => {
          if (holdsNothing(error)) return 'not_found';
          throw error;
        },
      );
      if (stop === 'stopped') return 'ended';
    }
    return remoteBridge && !cancelledByUser && !guardedQueue
      ? answered(await stopAttempt(launchRequestId))
      : 'not_found';
  };
  const claimAnswer = async (answer: Promise<unknown>): Promise<unknown> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_resolve, reject) => {
      limitClaimWait = (): void => {
        timer ??= setTimeout(
          () => reject(new CanopyOutcomeUnknownError()),
          LOOK_LIMIT_MS,
        );
      };
    });
    if (stopNoted) limitClaimWait?.();
    try {
      return await Promise.race([answer, late]);
    } finally {
      limitClaimWait = undefined;
      clearTimeout(timer);
    }
  };
  const assertMayClaim = (offered: OfferedMainHostedSend): void => {
    try {
      if (stopNoted && lostClaim) throw refused('stopped');
      assertStillOffered(target, offered);
    } catch (error) {
      offerVetoed = refusalReason(error) === 'stopped';
      throw error;
    }
  };
  const claimProbe = (): MainHostedClaimProbe | undefined =>
    admitted && {
      peer,
      params: probe(admitted),
      startNow,
      staged: !!staged,
      queued: queuedAtSend === true,
      opened: recoveredRun !== undefined,
      behind: behind && !lostClaim,
    };
  const nobodyKnows = (): Error => {
    unsure = true;
    return new CanopyOutcomeUnknownError();
  };
  const neverRuns = async (
    owed: OwedCancel | undefined,
    error: unknown,
  ): Promise<unknown> => {
    if (!owed) return error;
    const saved = await oweCancel(owed).then(
      () => true,
      () => false,
    );
    return saved ? error : nobodyKnows();
  };
  const lostAnswer = async (
    sent: MainHostedTurnTarget,
    { first }: BeforeSend,
    owed: () => OwedCancel | undefined,
    error: unknown,
  ): Promise<unknown> => {
    if (!first) return new CanopyOutcomeUnknownError();
    const heard = await neverRuns(owed(), error);
    const ran = await inTime(async () => peer.isInChat?.(sent));
    return ran === false ? heard : new CanopyOutcomeUnknownError();
  };
  const answerTo = (
    { commandId, messageId: sentId }: ReturnType<typeof sendParams>,
    answer: unknown,
  ): SendAnswer => {
    const sent = CoreChatMessageSendResultSchema.parse(answer);
    const took =
      sent.outcome === 'applied' || sent.outcome === 'already_applied';
    if (
      sent.commandId !== commandId ||
      (sent.messageId === undefined ? took : sent.messageId !== sentId) ||
      (sent.entityId !== undefined && sent.entityId !== chatId)
    )
      throw new CanopyOutcomeUnknownError();
    return sent;
  };
  const assertPaired = async (
    bridge: NonNullable<MainHostedTurnTarget['remoteBridge']>,
  ): Promise<() => void> => {
    const { checkVoicePairing } = await import('../voice/voice-bridge');
    const pairing = await peer.pairing?.(bridge);
    const assertStillPaired = (): void => {
      const paired = pairing
        ? pairing().state === 'paired'
        : checkVoicePairing(bridge).paired;
      if (!paired) throw refused('pairing_revoked');
    };
    assertStillPaired();
    return assertStillPaired;
  };
  const assertKept = async (
    userMessageId: string,
    bridge: NonNullable<MainHostedTurnTarget['remoteBridge']>,
  ): Promise<void> => {
    const { assertPairedMessageKept } = await import('./paired-send-answer');
    try {
      await assertPairedMessageKept({
        projectId,
        worktreeId,
        chatId,
        userMessageId,
        remoteBridge: bridge,
      });
    } finally {
      await assertPaired(bridge);
    }
  };
  const sendWaiting = async (
    followUp: ChatSendMessageRequest,
    intent: CoreChatTurnLaunchIntent,
    bridge: MainHostedTurnTarget['remoteBridge'],
    run?: JoinedRun,
    assertDeliverable?: () => void,
  ): Promise<FollowUpOutcome> => {
    const params = sendParams(followUp, scope, intent);
    const row = {
      ...(await waitingRow(bridge)),
      ...(run && { expectedTurnRunId: run.turnRunId }),
      ...(isPairedHandOff(followUp, bridge) && {
        ...MAIN_HOSTED_ROW,
        botModeOrigins: BOT_MODE_ORIGINS_FLOOR,
      }),
    };
    const waiting = { ...target, userMessageId: params.messageId };
    const same = JSON.stringify([params, row]);
    const running = sharedSends.get(same);
    if (running) return running;
    const sent = whileSending(waiting, () =>
      sendReserved(
        params,
        followUp,
        row,
        waiting,
        bridge,
        run,
        assertDeliverable,
      ),
    ).finally(() => sharedSends.delete(same));
    sharedSends.set(same, sent);
    return sent;
  };
  const takeOutStopped = async (
    waiting: MainHostedTurnTarget,
    owed: OwedCancel,
  ): Promise<boolean> =>
    (await inTime(async () => {
      const row = await owedRow(peer, waiting, undefined);
      if (!row || editedSince(row, owed)) return false;
      return cancelRow(peer, waiting, row.id, row.revision);
    })) === true;
  const pairedStop = (
    attempt: PairedChatSendAttempt,
    waiting: MainHostedTurnTarget,
    bridge: MainHostedTurnTarget['remoteBridge'],
    { text }: { readonly text: string },
    { stop, first, row }: BeforeSend,
  ): {
    readonly hold: () => Promise<void>;
    readonly end: (stored: boolean) => Promise<Error>;
  } => {
    const owed = alsoFor(stop, {
      projectId,
      worktreeId,
      chatId,
      messageId: waiting.userMessageId,
      textDigest: messageTextDigest(row?.text ?? text),
      ...(row?.revision !== undefined && { revision: row.revision }),
      sender: senderOf(bridge),
    });
    let saving: Promise<void> | undefined;
    const hold = (): Promise<void> => (saving ??= oweCancel(owed));
    const isSaved = (): Promise<boolean> =>
      hold().then(
        () => true,
        () => false,
      );
    const told = (neverRan: boolean): Error => {
      noteStoppedSend(waiting, neverRan ? 'returned' : 'unknown');
      return neverRan
        ? new MainHostedSendStoppedError(false)
        : new CanopyOutcomeUnknownError();
    };
    const end = async (stored: boolean): Promise<Error> => {
      if (!stored && first) {
        if (saving && !stop) {
          await isSaved();
          await forgetCancel(owed).catch(() => false);
        }
        return told(await isNotInChat(peer, waiting));
      }
      const saved = await isSaved();
      const out = await takeOutStopped(waiting, owed);
      if (!saved && !out) attempt.unsettled = new OwedCancelNotSavedError();
      const neverRan =
        out || (saved && first && (await isNotInChat(peer, waiting)));
      const [oldest] = stoppedPairedSends.keys();
      if (stoppedPairedSends.size >= MAX_WAITING_SENDS && oldest !== undefined)
        stoppedPairedSends.delete(oldest);
      stoppedPairedSends.set(messageKey(waiting), neverRan);
      return told(neverRan);
    };
    return { hold, end };
  };
  const stoppedBefore = async (
    waiting: MainHostedTurnTarget,
    neverRan: boolean,
  ): Promise<Error> => {
    const owed = owedCancelNow({
      projectId,
      worktreeId,
      chatId,
      messageId: waiting.userMessageId,
    });
    if (owed) await takeOutStopped(waiting, owed);
    return neverRan
      ? new MainHostedPromptNotSentError(SEND_AS_NEW, false)
      : new CanopyOutcomeUnknownError();
  };
  const sendReserved = async (
    params: ReturnType<typeof sendParams>,
    followUp: ChatSendMessageRequest,
    row: Record<string, unknown>,
    waiting: MainHostedTurnTarget,
    bridge: MainHostedTurnTarget['remoteBridge'],
    run?: JoinedRun,
    assertDeliverable?: () => void,
  ): Promise<FollowUpOutcome> => {
    const waitsPaired = bridge && pairedSendsWait() ? bridge : undefined;
    const attempt =
      waitsPaired && pairedChatSendAttemptOf(waiting.userMessageId);
    const stoppedEarlier = stoppedPairedSends.get(messageKey(waiting));
    if (attempt && waitsPaired && stoppedEarlier !== undefined) {
      const error = await stoppedBefore(waiting, stoppedEarlier);
      await assertPaired(waitsPaired);
      throw error;
    }
    const stoppedHere = async (): Promise<boolean> => {
      if (!waitsPaired) return false;
      const stop = await owedCancelOf({
        projectId,
        worktreeId,
        chatId,
        messageId: params.messageId,
      }).catch(refuseUnread);
      return stop !== undefined && isOfDevice(stop.sender, waitsPaired);
    };
    if (waitsPaired && (await stoppedHere())) {
      await assertKept(params.messageId, waitsPaired);
      return 'accepted';
    }
    if (attempt) forgetStoppedSend(waiting);
    const known = servesMainHostedRows
      ? await lookBeforeSend(peer, waiting, bridge, params)
      : undefined;
    if (known?.stop?.lacks) throw sentBefore();
    if (waitsPaired && (known?.stop || (await stoppedHere()))) {
      await assertKept(params.messageId, waitsPaired);
      return 'accepted';
    }
    const stopping =
      attempt && known && pairedStop(attempt, waiting, bridge, params, known);
    if (attempt)
      await Promise.race([
        (connection ??= peer.connect(signal)).catch(() => undefined),
        attempt.pressed,
      ]);
    if (bridge) await assertPaired(bridge);
    const unanswered =
      waitsPaired !== undefined && (await wasPairedSendUnanswered(waiting));
    const throwIfStopped = async (stored: boolean): Promise<void> => {
      if (stopping && attempt?.cancelled)
        throw await stopping.end(stored || unanswered);
    };
    await throwIfStopped(false);
    if (waitsPaired) await notePairedSendLeft(waiting);
    const settled = async (): Promise<void> => {
      if (waitsPaired && !unanswered) await forgetRefusedPairedSend(waiting);
    };
    let assertStillPaired: (() => void) | undefined;
    try {
      if (bridge) assertStillPaired = await assertPaired(bridge);
      assertDeliverable?.();
      if (attempt?.cancelled) await throwIfStopped(false);
    } catch (error) {
      await settled();
      throw error;
    }
    if (attempt) attempt.hold = stopping?.hold;
    const keepStoppable = (): void => {
      if (!stopping || !attempt) return;
      attempt.hold = async (): Promise<void> => {
        await stopping.end(true);
        forgetStoppedSend(waiting);
        if (attempt.unsettled) throw attempt.unsettled;
      };
      keepUnansweredPairedSend(waiting, attempt);
    };
    let notWritten: (() => void) | undefined;
    const sent = await whileSendIsWanted(
      {
        assertWanted: () => {
          assertStillPaired?.();
          assertDeliverable?.();
        },
      },
      () =>
        call('core.chat.message.send', { ...params, ...row }, undefined, () => {
          notWritten = run?.localComposer?.writing();
        })
          .then((answer) => answerTo(params, answer))
          .catch(async (error: unknown): Promise<typeof ASK_CHAT> => {
            if (notWritten && holdsNothing(error)) notWritten();
            if (waitsPaired) {
              const refusedHere = holdsNothing(error);
              const lost = !refusedHere && !isConflict(error);
              if (lost) await notePairedSendLost(waiting);
              else await settled();
              await throwIfStopped(lost);
              if (refusedHere)
                throw params.hostAttachments
                  ? deviceFilesRefusal(error)
                  : error;
              if (lost) rememberWaiting(waiting, false, followUp);
              return ASK_CHAT;
            }
            if (!known || storedNothing(error))
              throw bridge && params.hostAttachments
                ? deviceFilesRefusal(error)
                : error;
            rememberWaiting(waiting, !bridge, followUp);
            if (isKeyHeld(error)) throw new CanopyOutcomeUnknownError();
            const owed = (): OwedCancel =>
              alsoFor(known.stop, {
                projectId,
                worktreeId,
                chatId,
                messageId: params.messageId,
                textDigest: messageTextDigest(params.text),
                sender: senderOf(bridge),
              });
            throw await lostAnswer(waiting, known, owed, error);
          }),
    );
    if (sent === ASK_CHAT || (waitsPaired && sent.outcome === 'conflict')) {
      if (!waitsPaired) return 'rejected';
      const mayBeThere = sent === ASK_CHAT;
      if (!mayBeThere) await settled();
      await throwIfStopped(mayBeThere);
      await assertKept(params.messageId, waitsPaired).catch(
        async (error: unknown) => {
          await throwIfStopped(mayBeThere);
          if (mayBeThere) keepStoppable();
          throw error;
        },
      );
      await throwIfStopped(true);
      await forgetPairedSend(waiting);
      rememberWaiting(waiting, false, followUp);
      return 'accepted';
    }
    if (
      known &&
      !waitsPaired &&
      ((sent.outcome === 'already_applied' && !sent.launchReceipt) ||
        sent.reason === CHAT_SEND_KEY_REUSED_REASON)
    )
      throw new CanopyOutcomeUnknownError();
    const taken =
      sent.turnDispatch !== 'failed' &&
      (sent.outcome === 'applied' || sent.outcome === 'already_applied');
    if (waitsPaired && taken) await forgetPairedSend(waiting);
    else await settled();
    await throwIfStopped(taken);
    if (taken && known) rememberWaiting(waiting, !bridge, followUp);
    if (waitsPaired && taken && sent.outcome === 'already_applied') {
      await assertKept(params.messageId, waitsPaired);
      await throwIfStopped(true);
    }
    if (taken && known?.stop) {
      const forgotten = await forgetCancel(known.stop).catch(() => false);
      await throwIfStopped(true);
      if (!forgotten) throw new CanopyOutcomeUnknownError();
    }
    if (taken) {
      if (attempt?.cancelled) await throwIfStopped(true);
      return 'accepted';
    }
    if (
      run &&
      sent.outcome === 'conflict' &&
      sent.reason === CORE_CHAT_FOLLOW_UP_ENDED
    ) {
      notWritten?.();
      if (run.pickup) return 'turn_ended';
    }
    return 'rejected';
  };
  const claimLost = async (error: unknown): Promise<unknown> =>
    toldBefore ? nobodyKnows() : neverRuns(owedNow(), error);
  const refusedClaim = async (error: unknown): Promise<unknown> => {
    const startBusy = fresh && isStartBusy(error);
    if (startBusy && !staged) markRefusedAfterSave(error);
    if (!admitted || !waitsForMain) return error;
    const row = await queueRow(peer, target).catch(() => null);
    if (toldBefore) return row ? leaveWaiting() : nobodyKnows();
    const waitsInQueue = row ?? (row === null && queuedAtSend === true);
    if (startBusy && !stopNoted && waitsInQueue) return toldToWait();
    if (row === undefined) {
      if (fresh) markRefusedAfterSave(error);
      return error;
    }
    if (row && stopNoted && whole) return leaveWaiting();
    if (!fresh) {
      if (!mine) return nobodyKnows();
      if (row && editedSince(row, mine)) return leaveWaiting();
      return row ? neverRuns(mine, error) : nobodyKnows();
    }
    if (!stopNoted) {
      const stop = await withdraw(
        admitted.receipt,
        launchRequestId,
        false,
        false,
        false,
        true,
      ).catch(() => undefined);
      if (stop && stop !== 'not_found') {
        fresh = false;
        takenBack = stop;
        if (stop === 'stopped') markRefusedAfterSave(error);
        return error;
      }
    }
    return neverRuns(owedNow(), error);
  };
  return {
    finishCleanup(release) {
      staged = undefined;
      if (!cleanup || !admitted || signal.aborted || lease?.aborted) {
        release();
        return;
      }
      const params = probe(admitted);
      let delay = 1000;
      let timer: ReturnType<typeof setTimeout>;
      const done = (): void => {
        clearTimeout(timer);
        lease?.removeEventListener('abort', done);
        signal.removeEventListener('abort', done);
        release();
      };
      const retry = async (): Promise<void> => {
        const pending = cleanup;
        if (!pending || signal.aborted || lease?.aborted) return done();
        if (offer && !lease) connection = undefined;
        try {
          const look = (): ReturnType<typeof askClaim> =>
            askClaim(params, params.receipt, false);
          const run = offer ? await inTime(look) : await look();
          if (
            run !== undefined &&
            run !== 'none' &&
            run.open &&
            (!recoveredRun || recoveredRun === run.turnRunId)
          ) {
            recoveredRun = run.turnRunId;
            const end = (): ReturnType<typeof endLostClaim> =>
              endLostClaim(
                params,
                params.receipt,
                pending.key,
                pending.cancelled,
                false,
              );
            await (offer ? inTime(end) : end());
          }
        } catch {}
        if (refusedAsks >= CLEANUP_REFUSED_ASKS_MAX) cleanup = undefined;
        if (!cleanup || signal.aborted || lease?.aborted) return done();
        delay = Math.min(delay * 2, 30000);
        timer = setTimeout(retry, delay);
        timer.unref?.();
      };
      lease?.addEventListener('abort', done, { once: true });
      signal.addEventListener('abort', done, { once: true });
      timer = setTimeout(retry, delay);
      timer.unref?.();
    },
    async confirmStop(runningOnly, withdrawWaiting) {
      if (takenBack === 'stopped') return true;
      if (!admitted || (!fresh && !boundRun && !recoveredRun)) return false;
      const run = boundRun ?? recoveredRun ?? launchRequestId;
      if (!signal.aborted)
        return (
          (await withdraw(
            admitted.receipt,
            run,
            false,
            true,
            runningOnly,
            withdrawWaiting,
          )) === 'stopped'
        );
      const retry = new AbortController();
      try {
        const client = await peer.connect(retry.signal);
        return (
          (await withdraw(
            admitted.receipt,
            run,
            false,
            true,
            runningOnly,
            withdrawWaiting,
            client.instruction.bind(client),
          )) === 'stopped'
        );
      } finally {
        retry.abort();
      }
    },
    unansweredClaim: () => (lostClaim && !offer ? claimProbe() : undefined),
    connectionSignal: () => lease,
    wakeBasis: () => (holdsWakes ? claimedRun : undefined),
    async askWake(ask) {
      await client();
      if (!holdsWakes) throw refused('host_unavailable');
      const { receipt, intent } = ask.after;
      const params: CoreChatTurnLaunchParams = {
        scope,
        chatId,
        messageId,
        receipt,
        intent,
        host: 'electron_main',
        wake: ask.wake,
        launchRequestId: ask.launchRequestId,
        revision: intent.billing
          ? CORE_CHAT_TURN_LAUNCH_BILLING_REVISION
          : CORE_CHAT_TURN_LAUNCH_WAKE_REVISION,
        _meta: { idempotencyKey: ask.launchRequestId },
      };
      const answer = held.safeParse(
        await call('core.chat.turn.launch', params),
      );
      if (!answer.success) throw new CanopyOutcomeUnknownError();
      const { attemptRef, admissionGeneration, turnRunId } = answer.data;
      wakeAsk = ask;
      admitted = { receipt: { attemptRef, admissionGeneration }, intent };
      claimedRun = { ...admitted, turnRunId };
      boundRun = turnRunId;
      const { approvalMode, planMode } = answer.data;
      return {
        turnRunId,
        ...(approvalMode && { approvalMode }),
        ...(planMode !== undefined && { planMode }),
      };
    },
    withdrawalProbe: claimProbe,
    endClaimWait: () => claimWait.abort(),
    async noteStop() {
      stopNoted = true;
      claimWait.abort();
      limitClaimWait?.();
      if (queueEnd === 'out') noteStoppedSend(target, 'returned');
      else if (!queueEnd) await owe();
      return mayWait || offer !== undefined;
    },
    giveUpOffer(stopped) {
      givenUp = stopped ? 'stopped' : 'unsent';
    },
    lostClaimRun: () => (offer && lostClaim ? lostRun : undefined),
    async sendPaired(_, request, billing) {
      if (
        request.projectId !== projectId ||
        request.worktreeId !== worktreeId ||
        request.chatId !== chatId ||
        request.userMessageId !== messageId
      )
        throw refused('not_admitted');
      const { assertDaemonHoldsInstructions, assertOwnWorkspaceId } =
        await import('../services/main-hosted-send-checks');
      assertOwnWorkspaceId(request);
      if (!remoteBridge || !pairedSendsWait()) throw refused('pairing_revoked');
      await withStoredChoices({ ...request, remoteInput: true });
      const followUp = mainHostedFollowUp(asNamedBySender(request), true);
      if (namesInstructions(followUp)) throw pairedCannotWait();
      await assertDaemonHoldsInstructions(followUp, remoteBridge);
      const intent = await peer.intent(followUp, billing);
      if ((await sendWaiting(followUp, intent, remoteBridge)) !== 'accepted')
        throw refused('not_admitted');
    },
    async queueHostSend(_, request, { feature, needsMain }) {
      if (
        remoteBridge ||
        request.projectId !== projectId ||
        request.worktreeId !== worktreeId ||
        request.chatId !== chatId ||
        request.userMessageId !== messageId
      )
        throw refused('not_admitted');
      const hostSend = mainHostedHostSend(request, feature);
      const named = asNamedBySender(request);
      const intent = await peer.intent(named, {
        from: 'no_composer',
        sender: feature,
      });
      const params = sendParams(named, scope, intent, hostSend);
      signal.throwIfAborted();
      const sent = answerTo(
        params,
        await call('core.chat.message.send', {
          ...params,
          ...(needsMain && MAIN_HOSTED_ROW),
        }),
      );
      if (
        sent.turnDispatch === 'failed' ||
        (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
      )
        throw refused('not_admitted');
      if (sent.outcome === 'applied' && sent.queued !== true)
        throw new CanopyOutcomeUnknownError();
    },
    async open(_, asked, { guarded, hostFeature, stopped }) {
      const retry = retrySendOf(asked);
      const scheduled =
        asked.initiationSource === 'automation' &&
        !hostFeature &&
        !stopped &&
        !remoteBridge &&
        agentChatSendAttemptOf(asked) === undefined;
      const request =
        retry || scheduled ? withoutEmptyBotOrigins(asked) : asked;
      const noBotStarted = !retry && request !== asked;
      if (
        request.chatId !== chatId ||
        request.userMessageId !== messageId ||
        request.projectId !== projectId ||
        request.worktreeId !== worktreeId
      )
        throw refused('not_admitted');
      if (stopped) {
        if (request.remoteInput || remoteBridge || guarded || hostFeature)
          throw refused('not_admitted');
        return { alreadyAccepted: await saveStopped(request) };
      }
      agent = agentChatSendAttemptOf(request);
      if (agent && (guarded || remoteBridge || hostFeature))
        throw hostStateUnwired();
      const sender = hostFeature || agent ? undefined : agentSenderOf(request);
      if (sender?.kind === 'invalid') throw agentSenderRefused();
      const agentSend = sender?.kind === 'none' ? undefined : sender?.agentSend;
      if (agentSend) {
        if (remoteBridge || hostAttachmentsOf(request))
          throw agentSenderRefused();
        const served = await peer.servesAgentSenders?.();
        if (served === false) throw agentSenderRefused();
        if (
          sender?.kind === 'proven' &&
          request.initiationSource !== 'automation'
        )
          throw hostStateUnwired();
        if (!served) throw agentSenderRefused();
      }
      if (request.remoteInput && !remoteBridge && sender?.kind !== 'external')
        throw refused('pairing_revoked');
      const automationSend =
        agent !== undefined && request.automationDispatch !== undefined;
      if (automationSend && hostAttachmentsOf(request))
        throw agentSenderRefused();
      const facts =
        agentSend || automationSend
          ? withoutAgentSenderFacts(request)
          : request;
      const hostSend = hostFeature && mainHostedHostSend(request, hostFeature);
      startNow =
        retry !== undefined ||
        (hostFeature === 'usage-resume' && isPinnedUsageResumeSend(request));
      if (hostSend && (guarded || remoteBridge)) throw refused('not_admitted');
      staged =
        hostSend || retry
          ? undefined
          : stageOpening(facts, !!guarded || !!remoteBridge, !!remoteBridge);
      if (noBotStarted && !staged) throw hostStateUnwired();
      if (automationSend && !staged?.automationStartBanner)
        throw hostStateUnwired();
      const floored = isPairedHandOff(request, remoteBridge);
      if (
        !hostSend &&
        (namesNoFeature(facts, floored, agent) ||
          (facts.watcherFired && !staged))
      )
        throw hostStateUnwired();
      questionAnswer =
        remoteBridge || hostSend || staged
          ? undefined
          : heldAsyncAnswer(request);
      if (
        !questionAnswer &&
        request.asyncQuestionId !== undefined &&
        isBotProjectId(projectId)
      )
        throw refused('not_admitted');
      mayWait =
        servesMainHostedRows &&
        !staged &&
        !remoteBridge &&
        !hostSend &&
        !retry &&
        !questionAnswer &&
        !agent &&
        !agentSend;
      agentSendOpened = agentSend !== undefined || automationSend;
      const agentAnswer = heldAgentAnswer(request);
      if (agentAnswer && (!staged || sender?.kind !== 'external'))
        throw agentSenderRefused();
      answersQuestion =
        questionAnswer !== undefined ||
        agentAnswer !== undefined ||
        request.asyncQuestionId !== undefined;
      const named = asNamedBySender(request);
      whole = daemonCarriesWhole(named);
      localFacts = factsTheQueueLacks(named);
      sentText = request.text;
      opened = request;
      const endStopped = (certain: boolean): void => {
        if (stopNoted && !remoteBridge && !hostSend && !agent && !agentSend)
          noteStoppedSend(target, certain ? 'returned' : 'unknown');
      };
      const sendOpening = async (): Promise<{
        intent: CoreChatTurnLaunchIntent;
        sent: SendAnswer;
        approvalMode?: CoreChatTurnLaunchIntent['approval']['mode'];
      }> => {
        const intent = questionAnswer?.intent ?? (await peer.intent(named));
        const plain = sendParams(named, scope, intent, hostSend);
        if (questionAnswer) {
          signal.throwIfAborted();
          return { intent, sent: await questionAnswer.save(plain) };
        }
        if (staged && plain.hostAttachments) {
          const listed = (await client()).manifest?.schemaRevisions?.get(
            'core.chat.turn.launch',
          );
          if ((listed ?? 1) < CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION)
            throw hostStateUnwired();
          staged = {
            ...staged,
            stagedPrompt: {
              ...staged.stagedPrompt,
              hostAttachments: plain.hostAttachments,
            },
          };
        }
        const pairedFullWindow = await planStartsFromFullWindow(
          messageId,
          remoteBridge,
        );
        const params = agent ? await agentParams(agent, plain, request) : plain;
        const send: Instruction = agent
          ? sendAsAgent(agent)
          : agentAnswer
            ? async (): Promise<unknown> =>
                agentAnswerAsSend(
                  await call(
                    'core.chat.question.respond',
                    agentAnswerParams(agentAnswer, intent),
                  ),
                  agentAnswer,
                  params.commandId,
                )
            : call;
        signal.throwIfAborted();
        waitsForMain = mayWait;
        checkWindowSend(messageId);
        retry?.assertWanted();
        if (stopNoted || !whole)
          await owe().catch(async (error: unknown) => {
            endStopped(before.first);
            await notSent();
            throw error;
          });
        let runs = intent;
        const saveIn = (
          settings?: CoreChatTurnLaunchIntent,
        ): Promise<unknown> =>
          send('core.chat.message.send', {
            ...params,
            ...(settings && { launchIntent: settings }),
            ...(waitsForMain && MAIN_HOSTED_ROW),
            ...(staged && !remoteBridge && { stagePrompt: true }),
            ...(remoteBridge && { remoteBridge }),
            ...(pairedFullWindow && { pairedFullWindow }),
            ...(agentSend && { agentSend }),
            ...(floored && {
              stagePrompt: true,
              botModeOrigins: BOT_MODE_ORIGINS_FLOOR,
            }),
            ...(noBotStarted &&
              !agentSend && { botModeOrigins: NO_BOT_MODE_ORIGINS }),
            ...(startNow && { mainHosted: true as const }),
            ...(hostSend && !startNow && { mainClaims: true as const }),
          });
        const sent = await saveIn()
          .catch((error: unknown) => {
            const allowed =
              hostFeature === 'usage-resume'
                ? allowedApprovalMode(error)
                : undefined;
            if (
              allowed === undefined ||
              !isStricterApprovalMode(allowed, intent.approval.mode)
            )
              throw error;
            runs = {
              ...intent,
              approval: { ...intent.approval, mode: allowed },
            };
            return saveIn(runs);
          })
          .then((answer) => answerTo(params, answer))
          .catch(async (error: unknown) => {
            const typed = typedChatDaemonError(error);
            if (
              hostFeature === HOOK_CHAT_FEATURE &&
              typed instanceof CanopyOperationError &&
              typed.payload.kind === 'conflict'
            )
              throw replayNotSent('unknown');
            const held = waitsForMain && isKeyHeld(error);
            const certain = !waitsForMain || storedNothing(error);
            if (certain || held) await notSent();
            const heard = held
              ? new CanopyOutcomeUnknownError()
              : certain
                ? error
                : await lostAnswer(target, before, owedNow, error);
            endStopped(before.first && heard === error);
            return throwBusyResume(heard);
          });
        return {
          intent: runs,
          sent,
          ...(runs !== intent && { approvalMode: runs.approval.mode }),
        };
      };
      forgetStoppedSend(target);
      const { intent, sent, approvalMode } = await (mayWait
        ? whileSending(target, async () => {
            before = await lookBeforeSend(peer, target, remoteBridge, {
              text: sentText,
              localFacts,
            });
            mine = before.stop;
            if (!whole && !before.stop && !before.first)
              throw before.unread !== undefined &&
                !before.taken &&
                !mayBeSavedBefore({ chatId, messageId })
                ? serviceBusySend(before.unread)
                : nobodyKnows();
            if (before.stop?.lacks) whole = false;
            return sendOpening();
          })
        : sendOpening());
      if (
        hostFeature === HOOK_CHAT_FEATURE &&
        sent.reason === CHAT_SEND_KEY_REUSED_REASON
      )
        throw replayNotSent('unknown');
      if (remoteBridge && sent.outcome === 'conflict')
        throw refused('key_reused');
      const plan = planSendAttemptOf(messageId);
      plan?.answered(sent);
      if (sent.turnDispatch === 'failed') {
        await notSent();
        throw refused(remoteBridge ? 'dispatch_failed' : 'not_admitted');
      }
      if (
        remoteBridge &&
        sent.outcome === 'already_applied' &&
        !sent.launchReceipt
      )
        throw refused('receipt_missing');
      if (
        (sent.outcome !== 'applied' && sent.outcome !== 'already_applied') ||
        !sent.launchReceipt
      ) {
        await notSent();
        const savedBefore =
          sent.outcome === 'already_applied' ||
          sent.reason === CHAT_SEND_KEY_REUSED_REASON;
        throw mayWait && savedBefore
          ? new CanopyOutcomeUnknownError()
          : refused('not_admitted');
      }
      fresh = sent.outcome === 'applied';
      replayed = !fresh;
      queuedAtSend = sent.queued;
      toldBefore = mayWait && !fresh && !before.stop;
      admitted = { receipt: sent.launchReceipt, intent };
      if (whole && (await placeOfStopped()) === 'queue')
        throw await leaveWaiting();
      if (stopNoted) await oweAnyway();
      const first: Awaited<ReturnType<typeof repeated>> = fresh
        ? { alreadyAccepted: false }
        : questionAnswer
          ? { alreadyAccepted: await answerLaunched() }
          : await repeated(
              !!(hostSend || plan || remoteBridge || agent || agentSendOpened),
              hostFeature === 'usage-resume',
            );
      if (first.notSent) toldBefore = false;
      return {
        ...first,
        ...(staged && { staged: true }),
        ...(sent.queued !== undefined && { queued: sent.queued }),
        ...(!fresh && { replayed: true }),
        ...(replayUnclaimed && { unclaimed: true }),
        ...(approvalMode && { approvalMode }),
      };
    },
    async claim(_, fields) {
      if (!admitted) throw refused('not_admitted');
      if (offer) {
        if (lostClaim) assertMayClaim(offer);
        const { mode } = (await peer.intent(offer.request)).approval;
        if (mode !== offer.intent.approval.mode) throw approvalWidened(mode);
        if ((await offer.runsInPlanMode()) !== offer.request.planMode)
          throw refused(PLAN_MODE_CHANGED);
        await (connection ??= peer.connect(signal)).catch(() => undefined);
        if (await offer.terminalDriven?.()) throw refused(TERMINAL_DRIVEN);
        assertMayClaim(offer);
        offer.assertScheduleMayRun?.();
        if (offer.senderMayRun?.() === false) throw refused('pairing_revoked');
      }
      const prompt = fields.stagedPrompt;
      if (
        staged &&
        !isDeepStrictEqual(
          opened && hostAttachmentsOf(opened),
          staged.stagedPrompt.hostAttachments,
        )
      )
        throw refused('not_admitted');
      const ids = fields.constituentUserMessageIds;
      if (
        (prompt &&
          (!staged || prompt.original_text !== staged.stagedPrompt.text)) ||
        (fields.automationStartBanner && !staged) ||
        (ids?.length &&
          (ids.length !== staged?.constituentUserMessageIds?.length ||
            ids.some(
              (value, index) =>
                value !== staged?.constituentUserMessageIds?.[index],
            )))
      )
        throw refused('not_admitted');
      const params: CoreChatTurnLaunchParams & {
        host: 'electron_main';
        opening: ReturnType<typeof opening>;
      } = {
        scope,
        chatId,
        messageId,
        ...admitted,
        launchRequestId,
        revision: staged?.stagedPrompt.hostAttachments
          ? CORE_CHAT_TURN_LAUNCH_STAGED_FILES_REVISION
          : agentSendOpened
            ? CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION
            : chatTurnLaunchRevisionOf(admitted.intent),
        host: 'electron_main',
        ...(offer?.files?.length && { files: offer.files }),
        opening: { ...opening(fields), ...staged },
        _meta: { idempotencyKey: launchRequestId },
      };
      await questionAnswer?.beforeClaim();
      await agent?.beforeClaim();
      claiming = true;
      const launched =
        offer || lostClaim || answersQuestion
          ? call('core.chat.turn.launch', params)
          : startSaved(params);
      const answer = await (offer ? claimAnswer(launched) : launched).catch(
        async (error: unknown) => {
          if (error instanceof StartWithheldError) {
            claiming = false;
            agent?.claimRefused();
            throw error.reason;
          }
          const reason = refusalReason(error);
          if (
            remoteBridge &&
            !offer &&
            !fresh &&
            reason === 'peer_required' &&
            (await probeClaim().then(
              (claim) => claim !== 'unclaimed',
              () => true,
            ))
          )
            throw new CanopyOutcomeUnknownError();
          const itsTurn = waitsItsTurn(error);
          if (itsTurn || holdsNothing(error)) agent?.claimRefused(itsTurn);
          if (holdsNothing(error) || (startNow && reason !== undefined))
            claiming = false;
          if (
            toldBefore &&
            !lostClaim &&
            provedNeverLeft(error) &&
            (await queueRow(peer, target).catch(() => null)) === undefined
          ) {
            claiming = false;
            toldBefore = false;
            throw new MainHostedPromptNotSentError(SEND_AS_NEW);
          }
          if (waitsForMain && isStillQueued(error)) {
            const queued = await isQueued();
            if (queued) throw await toldToWait(reason);
            if (queued === false && !HELD_ELSEWHERE.has(reason)) {
              claiming = false;
              if (toldBefore) throw nobodyKnows();
              if (fresh && !(itsTurn && queuedAtSend))
                markRefusedAfterSave(error);
              throw error;
            }
          }
          if (offer) {
            if (lostOutcome(error)) lostClaim = true;
            throw error;
          }
          if (holdsNothing(error)) throw await refusedClaim(error);
          if (claiming && lostOutcome(error)) lostClaim = true;
          else if (claiming && !waitsForMain) behind = waitsItsTurn(error);
          throw await claimLost(error);
        },
      );
      const result = held.safeParse(answer);
      if (!result.success) {
        const { data } = z
          .object({
            disposition: z.string(),
            reason: z.string().optional(),
            promptWritten: z.literal(true).optional(),
          })
          .safeParse(answer);
        if (
          !data ||
          data.disposition === 'outcome_unknown' ||
          data.disposition === 'pending' ||
          (remoteBridge && !offer && UNSETTLED.has(data.disposition))
        ) {
          lostClaim = true;
          const unknown = new CanopyOutcomeUnknownError();
          throw offer ? unknown : await claimLost(unknown);
        }
        const { disposition, reason, promptWritten } = data;
        if (remoteBridge && !offer && disposition === 'accepted')
          throw refused('already_opened');
        const error = refused(
          ((disposition === 'rejected' || disposition === 'stopped') &&
            reason) ||
            'host_unavailable',
          remoteBridge && {
            disposition,
            ...(promptWritten && { promptWritten }),
          },
        );
        if (disposition === 'rejected') agent?.claimRefused();
        if (disposition !== 'parked') {
          claiming = false;
          throw offer ? error : await refusedClaim(error);
        }
        if (waitsForMain && (await isQueued())) throw await toldToWait();
        parked = true;
        if (!offer) lostClaim = true;
        throw waitsForMain ? await claimLost(error) : error;
      }
      if (
        result.data.attemptRef !== admitted.receipt.attemptRef ||
        result.data.admissionGeneration !== admitted.receipt.admissionGeneration
      ) {
        const error = refused('not_admitted');
        throw offer ? error : await claimLost(error);
      }
      agent?.claimed();
      if (!stopNoted) await forgetOwed();
      const { approvalMode } = result.data;
      const asked = admitted.intent.approval.mode;
      if (approvalMode !== undefined && approvalMode !== asked) {
        if (offer && isStricterApprovalMode(approvalMode, asked))
          return { ...result.data, stricterMode: approvalMode };
        throw refused('host_unavailable');
      }
      const plan = planSendAttemptOf(messageId);
      if (plan) plan.started = true;
      lostClaim = false;
      boundRun = result.data.turnRunId;
      claimedRun = {
        receipt: admitted.receipt,
        intent: params.intent,
        turnRunId: boundRun,
      };
      return result.data;
    },
    async terminalInput(params, metadata) {
      const { inputId, input } = params;
      if (input.action === 'retain') {
        if (input.agentSend) {
          const { revalidateAgentSenderRequest } =
            await import('../agent-messaging/sender-context');
          const sender = input.agentSend;
          if (
            sender.userMessageId !== inputId ||
            sender.projectId !== projectId ||
            sender.worktreeId !== worktreeId ||
            sender.chatId !== chatId ||
            sender.text !== input.text ||
            sender.agentSenderProvenance?.acceptedInputId !== inputId ||
            sender.hiddenContext?.kind !== 'agent-sender-context' ||
            !sender.agentSent
          )
            throw refused('not_admitted');
          await revalidateAgentSenderRequest(sender);
        } else if (input.nativeAutomationRunInputId !== inputId)
          throw refused('not_admitted');
      }
      const body =
        input.action === 'retain'
          ? {
              action: input.action,
              text: input.text,
              ...(input.nativeAutomationRunInputId && {
                nativeAutomationRunInputId: input.nativeAutomationRunInputId,
              }),
              ...(input.agentSend && {
                agentSend: {
                  version: 1,
                  agentSent: input.agentSend.agentSent,
                  provenance: input.agentSend.agentSenderProvenance,
                  hiddenContext: input.agentSend.hiddenContext,
                },
              }),
            }
          : input;
      return retention.parse(
        await call(TERMINAL, { ...params, input: body }, { metadata }),
      );
    },
    ...(peer.servesOrgMemory && {
      async recordOrgMemory(
        params: MainHostedOrgMemoryParams,
      ): Promise<z.output<typeof recorded>> {
        return recorded.parse(await sendForRun(ORG_MEMORY, { ...params }));
      },
    }),
    owedHistory: {
      async render(params) {
        return CoreChatTurnOwedHistoryRenderResultSchema.parse(
          await sendForRun('core.chat.turn.owedHistory.render', { ...params }),
        );
      },
      async clear(params) {
        const { idempotencyKey } = params._meta;
        return CoreChatTurnOwedHistoryClearResultSchema.parse(
          await sendForRun(
            'core.chat.turn.owedHistory.clear',
            { ...params },
            { metadata: { idempotencyKey } },
          ),
        );
      },
    },
    async observeInputDelivery(params) {
      return observed.parse(
        await sendForRun(OBSERVE, params, { metadata: params._meta }),
      );
    },
    async deliverInput(_, input) {
      const { request } = input;
      if (
        !admitted ||
        request.projectId !== projectId ||
        request.worktreeId !== worktreeId ||
        request.chatId !== chatId ||
        request.userMessageId === messageId
      )
        return { outcome: 'rejected' };
      if (request.remoteInput && !input.remoteBridge)
        throw refused('pairing_revoked');
      const followUp = mainHostedFollowUp(
        request,
        !!input.remoteBridge,
        input.localComposer,
      );
      if (
        input.remoteBridge &&
        pairedSendsWait() &&
        namesInstructions(followUp)
      )
        throw pairedCannotWait();
      const { assertDaemonHoldsInstructions, assertRightAccountPays } =
        await import('../services/main-hosted-send-checks');
      if (input.remoteBridge)
        await assertDaemonHoldsInstructions(followUp, input.remoteBridge);
      const joins =
        followUp.sendWhileRunning === 'steer' &&
        !(input.remoteBridge && pairedSendsWait());
      if (!input.taken)
        await assertRightAccountPays(request, joins, input.localComposer);
      await assertDaemonAppliesSessionRules(followUp, true);
      const intent = await peer.intent(followUp, await input.pairedBilling?.());
      if (
        !(await mainHostedRunAdmits(
          input.turnRunId,
          followUp.userMessageId,
          intent.approval.mode,
          joins,
        ))
      )
        return { outcome: 'rejected' };
      return {
        outcome: await sendWaiting(
          followUp,
          intent,
          input.remoteBridge,
          input.remoteBridge
            ? undefined
            : {
                turnRunId: input.turnRunId,
                pickup: input.kind === 'queue_pickup',
                localComposer: input.localComposer,
              },
          input.assertDeliverable,
        ),
      };
    },
    async openPlanReview(_, input, _meta) {
      return CoreChatPlanReviewOpenResultSchema.parse(
        await call('core.chat.planReview.open', {
          ...heldTarget,
          ...input,
          _meta,
        }),
      );
    },
    async withdrawPlanReview(_, input, _meta) {
      return CoreChatPlanReviewWithdrawResultSchema.parse(
        await call('core.chat.planReview.withdraw', {
          ...heldTarget,
          ...input,
          _meta,
        }),
      );
    },
    async promptStart(_, { turnRunId }, _meta) {
      return CoreChatTurnPromptStartResultSchema.parse(
        await sendForRun(PROMPT_START, {
          ...heldTarget,
          turnRunId,
          userMessageId: messageId,
          _meta,
        }),
      );
    },
    async ingest(_, frame, _meta) {
      return CoreChatProviderEventIngestResultSchema.parse(
        await sendForRun('core.chat.providerEvent.ingest', {
          ...heldTarget,
          ...frame,
          _meta,
        }),
      );
    },
    async settle(_, turn, _meta) {
      if (!turn.turnRunId) {
        const { withdrawWaiting = false } = turn;
        const notFound = {
          disposition: 'not_found' as const,
          ...((unsure || toldBefore) && { unsure: true as const }),
          ...(toldBefore && !unsure && !lostClaim && { told: true as const }),
        };
        if (takenBack)
          return {
            disposition: takenBack === 'stopped' ? 'ended' : takenBack,
          };
        const stopped = stopNoted || offerVetoed || givenUp === 'stopped';
        if (offer && admitted && lostClaim && (stopped || givenUp)) {
          const params = probe(admitted);
          cleanup = { key: _meta.idempotencyKey, cancelled: stopped };
          await inTime(() =>
            endLostClaim(
              params,
              params.receipt,
              _meta.idempotencyKey,
              stopped,
              false,
            ),
          );
          return notFound;
        }
        if (offer || !admitted || (!fresh && !(replayUnclaimed && lostClaim)))
          return notFound;
        const { receipt } = admitted;
        if (lostClaim) {
          const cancelledByUser = turn.outcome === 'cancelled';
          if (parked && !cancelledByUser) return notFound;
          if (!parked)
            cleanup = { key: _meta.idempotencyKey, cancelled: cancelledByUser };
          const disposition = await endLostClaim(
            probe(admitted),
            receipt,
            _meta.idempotencyKey,
            cancelledByUser,
            withdrawWaiting,
          );
          if (disposition === 'ended') cleanup = undefined;
          return disposition === 'not_found' ? notFound : { disposition };
        }
        if (claiming) return notFound;
        const place = await placeOfStopped();
        if (place === 'unread' && !withdrawWaiting) {
          await oweOrUnknown();
          return { disposition: 'not_found', held: true };
        }
        if (place === 'queue' && !(whole && withdrawWaiting)) {
          if (whole) await leaveWaiting();
          else await takeOut();
          return {
            disposition: 'not_found',
            ...(whole ? { waits: true } : { held: true }),
          };
        }
        const stop = await withdraw(
          receipt,
          launchRequestId,
          false,
          turn.outcome === 'cancelled',
          false,
          withdrawWaiting || turn.outcome === 'withdrawn',
        ).catch(async (error: unknown) => {
          await oweOrUnknown();
          throw error;
        });
        if (place === 'queue' && stop === 'stopped')
          noteStoppedSend(target, 'returned');
        return { disposition: stop === 'stopped' ? 'ended' : stop };
      }
      await forgetOwed();
      const { promptNotHandedOver, ...end } = turn;
      return ended.parse(
        await sendForRun(END, {
          ...heldTarget,
          ...end,
          ...(promptNotHandedOver &&
            peer.takesPromptNotHandedOver && { promptNotHandedOver }),
          _meta,
        }),
      );
    },
  };
}

export function resetWaitingSendsForTests(): void {
  waitingSends.clear();
  resetStoppedSendsForTests();
  sending.clear();
  sharedSends.clear();
  stoppedPairedSends.clear();
  resetPairedSendsForTests();
  nextAtLimit = undefined;
}
