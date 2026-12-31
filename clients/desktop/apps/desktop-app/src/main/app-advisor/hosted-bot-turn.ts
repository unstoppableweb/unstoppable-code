import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import {
  destroySession,
  getLiveRoutedSession,
} from '@canopy/core-runtime/node/agent/session';
import { ChatTurnBusyError } from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import {
  isBotDecisionWatcher,
  type VoiceBridgeIdentity,
} from '@canopy/protocol/canopy-core';
import { parseExternalAgentSender } from '@canopy/protocol/remote-control/shell/external-agent-sender';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import { isAgentSendLive } from '../agent-messaging/live-agent-sends';
import type { BotSilentTurnTarget } from '../bots/silent-turn';
import { runningMainHostedTurn } from '../canopy-runtime/daemon-chat-provider-event-route';
import type { DaemonHostChatFeature } from '../canopy-runtime/daemon-host-chat-send';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { isSendStepLive } from '../pipelines/live-send-steps';
import {
  assertChatPairingAuthorized,
  type ChatPairingCheck,
} from '../services/chat-dispatch-authorization';
import type { BotTurnSelection } from './bot-turn-selection';
import type * as DaemonBotTurnModule from './daemon-bot-turn';

type DaemonBotTurnSend = DaemonBotTurnModule.DaemonBotTurnSend;
type DaemonBotTurnChecks = DaemonBotTurnModule.DaemonBotTurnChecks;

type HostedBotDeliveryKind = 'watcher' | 'workflow' | 'agent' | 'canopy-agent';

const SENDER_FACTS = [
  'agentSent',
  'agentSenderProvenance',
  'managedDelegationDeliveryId',
  'autoResume',
  'resumesInterruptedTurn',
  'watcherFired',
  'watcherDeliveryId',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];
type SenderFact = (typeof SENDER_FACTS)[number] | 'watcherContext';

function senderFacts(request: ChatSendMessageRequest): readonly SenderFact[] {
  const facts: SenderFact[] = SENDER_FACTS.filter(
    (fact) => request[fact] !== undefined && request[fact] !== false,
  );
  if (request.hiddenContext?.kind === 'canopy-watcher-event')
    facts.push('watcherContext');
  return facts;
}

type Source = ChatSendMessageRequest['initiationSource'];
const PLAIN_SOURCES: readonly Source[] = [undefined, 'user', 'portal'];

interface HostedBotKind {
  readonly feature?: DaemonHostChatFeature;
  readonly sources: readonly Source[];
  readonly facts: readonly SenderFact[];
  readonly unchanged: readonly (keyof ChatSendMessageRequest)[];
  readonly admits: (request: ChatSendMessageRequest) => boolean;
  readonly stored: (request: ChatSendMessageRequest) => ChatSendMessageRequest;
}

const HOSTED_BOT_KINDS: Readonly<Record<HostedBotDeliveryKind, HostedBotKind>> =
  {
    watcher: {
      feature: 'watcher-delivery',
      sources: [...PLAIN_SOURCES, 'unknown'],
      facts: ['watcherFired', 'watcherDeliveryId', 'watcherContext'],
      unchanged: ['botModeOrigins', 'remoteInput'],
      admits: isWatcherMessage,
      stored: storedWatcherMessage,
    },
    workflow: {
      sources: [undefined, 'user', 'automation'],
      facts: ['agentSent', 'agentSenderProvenance'],
      unchanged: [
        'text',
        'agentSent',
        'agentSenderProvenance',
        'hiddenContext',
        'initiationSource',
        'automationDispatch',
        'turnOverride',
        'botModeOrigins',
      ],
      admits: isRunningWorkflowMessage,
      stored: (request) => request,
    },
    agent: {
      sources: ['user'],
      facts: ['agentSent'],
      unchanged: [
        'text',
        'agentSent',
        'remoteInput',
        'initiationSource',
        'botModeOrigins',
      ],
      admits: isOutsideAgentMessage,
      stored: (request) => request,
    },
    'canopy-agent': {
      sources: [undefined],
      facts: ['agentSent', 'agentSenderProvenance'],
      unchanged: [
        'text',
        'agentSent',
        'agentSenderProvenance',
        'hiddenContext',
        'initiationSource',
        'pluginSelections',
        'deferredToolsAllowed',
        'botModeOrigins',
      ],
      admits: isCheckedAgentMessage,
      stored: (request) => request,
    },
  };

interface HostedBotDelivery {
  readonly kind: HostedBotDeliveryKind;
  readonly request: ChatSendMessageRequest;
  readonly message: string;
  readonly started: readonly unknown[];
  readonly progress: HostedBotDeliveryProgress;
  readonly assertCurrent: (() => void) | undefined;
  readonly canCommit?: ChatPairingCheck;
  over: boolean;
}

export function ownRefusal(
  error: unknown,
  { refusal }: HostedBotDeliveryProgress,
): unknown {
  const cause =
    error instanceof CanopyOperationError ? error.runtimeCause : undefined;
  return refusal && cause === refusal.error ? cause : error;
}

export interface HostedBotDeliveryProgress {
  saving: boolean;
  unanswered?: boolean;
  askedOfDaemon?: BotTurnSelection;
  unstartedInDaemon?: boolean;
  handedOff?: boolean;
  refusal?: { readonly error: unknown };
  savedUnstarted?: () => boolean;
  readonly beforeSave?: () => Promise<void>;
}

const deliveries = new AsyncLocalStorage<HostedBotDelivery>();

const messageKey = ({
  projectId,
  worktreeId,
  chatId,
  userMessageId,
}: BotSilentTurnTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId, userMessageId]);

const unchangedFacts = (
  kind: HostedBotDeliveryKind,
  request: ChatSendMessageRequest,
): readonly unknown[] =>
  HOSTED_BOT_KINDS[kind].unchanged.map((field) => request[field]);

export function runAsHostedBotDelivery<T>(
  kind: HostedBotDeliveryKind,
  request: ChatSendMessageRequest,
  deliver: () => Promise<T>,
  progress: HostedBotDeliveryProgress = { saving: false },
  assertCurrent?: () => void,
  canCommit?: ChatPairingCheck,
): Promise<T> {
  const delivery: HostedBotDelivery = {
    kind,
    request,
    message: messageKey(request),
    started: structuredClone(unchangedFacts(kind, request)),
    progress,
    assertCurrent,
    ...(canCommit && { canCommit }),
    over: false,
  };
  return deliveries.run(delivery, () =>
    deliver().finally(() => {
      delivery.over = true;
    }),
  );
}

export function runAsHostedBotAgentDelivery<T>(
  request: ChatSendMessageRequest,
  canCommit: ChatPairingCheck,
  deliver: () => Promise<T>,
  progress: HostedBotDeliveryProgress,
): Promise<T> {
  return runAsHostedBotDelivery(
    'agent',
    request,
    deliver,
    progress,
    () => assertChatPairingAuthorized(canCommit),
    canCommit,
  );
}

export function isHostedBotAgentDelivery(
  request: ChatSendMessageRequest,
): boolean {
  return ownDelivery(request)?.kind === 'agent';
}

export function isHostedBotDecisionDelivery(
  request: ChatSendMessageRequest,
): boolean {
  return (
    ownDelivery(request)?.kind === 'watcher' &&
    isBotDecisionWatcher(request.watcherFired)
  );
}

function ownDelivery(
  request: ChatSendMessageRequest,
): HostedBotDelivery | undefined {
  const delivery = deliveries.getStore();
  return delivery?.over === false && delivery.message === messageKey(request)
    ? delivery
    : undefined;
}

export function askedOfDaemon(
  request: ChatSendMessageRequest,
): BotTurnSelection | undefined {
  return ownDelivery(request)?.progress.askedOfDaemon;
}

function admits(
  { kind, started }: HostedBotDelivery,
  request: ChatSendMessageRequest,
): boolean {
  const rules = HOSTED_BOT_KINDS[kind];
  return (
    isDeepStrictEqual(
      started,
      structuredClone(unchangedFacts(kind, request)),
    ) &&
    rules.sources.includes(request.initiationSource) &&
    senderFacts(request).every((fact) => rules.facts.includes(fact)) &&
    rules.admits(request)
  );
}

const sendRefused = (): Error =>
  canopyCapabilityUnavailableError(
    'A Bot cannot take this message on the background service yet.',
  );

function assertStillAdmitted(delivery: HostedBotDelivery): void {
  try {
    if (!admits(delivery, delivery.request)) throw sendRefused();
    delivery.assertCurrent?.();
  } catch (error) {
    delivery.progress.refusal = { error };
    throw error;
  }
}

function isWatcherMessage({ watcherFired }: ChatSendMessageRequest): boolean {
  return (
    watcherFired !== undefined && watcherFired.combinedWatchers === undefined
  );
}

function isRunningWorkflowMessage(request: ChatSendMessageRequest): boolean {
  const { agentSent, agentSenderProvenance, hiddenContext } = request;
  const sender = agentSenderProvenance?.sender;
  if (sender?.kind !== 'pipeline') return false;
  const { executionId, stepId, automationId } = sender;
  return (
    executionId !== undefined &&
    stepId !== undefined &&
    agentSenderProvenance?.acceptedInputId === request.userMessageId &&
    agentSent !== undefined &&
    'sender' in agentSent &&
    isDeepStrictEqual(agentSent.sender, sender) &&
    hiddenContext?.kind === 'agent-sender-context' &&
    (request.automationDispatch === undefined || automationId !== undefined) &&
    isSendStepLive({ executionId, stepId })
  );
}

function isOutsideAgentMessage(request: ChatSendMessageRequest): boolean {
  const sender = parseExternalAgentSender(request.agentSent);
  return (
    sender !== null &&
    isDeepStrictEqual(
      structuredClone(sender),
      structuredClone(request.agentSent),
    ) &&
    request.remoteInput === true &&
    request.hiddenContext === undefined &&
    request.remoteSenderLabel === undefined
  );
}

export function namesItsBots(
  provenance: ChatSendMessageRequest['agentSenderProvenance'],
): boolean {
  const { kind } = parseBotModeOrigins(provenance?.botModeOrigins);
  return (
    kind === 'set' || (kind === 'none' && provenance?.sender.kind === 'project')
  );
}

function isCheckedAgentMessage(request: ChatSendMessageRequest): boolean {
  const { agentSent, agentSenderProvenance, hiddenContext } = request;
  const sender = agentSenderProvenance?.sender;
  return (
    (sender?.kind === 'bot' || sender?.kind === 'project') &&
    agentSenderProvenance?.acceptedInputId === request.userMessageId &&
    namesItsBots(agentSenderProvenance) &&
    agentSent !== undefined &&
    'sender' in agentSent &&
    isDeepStrictEqual(agentSent.sender, sender) &&
    hiddenContext?.kind === 'agent-sender-context' &&
    request.botModeOrigins === undefined &&
    request.turnOverride === undefined &&
    request.automationDispatch === undefined &&
    isAgentSendLive(request)
  );
}

function storedWatcherMessage(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const { delegationNoticeBatchId: _batch, ...message } = request;
  void _batch;
  if (message.initiationSource === 'unknown') delete message.initiationSource;
  return message;
}

export function storedHostedBotDelivery(
  request: ChatSendMessageRequest,
): readonly [
  message: ChatSendMessageRequest,
  feature: DaemonHostChatFeature | undefined,
] {
  const delivery = ownDelivery(request);
  if (!delivery) throw sendRefused();
  const { stored, feature } = HOSTED_BOT_KINDS[delivery.kind];
  return [stored(request), feature];
}

function isPairedDeviceSend(
  request: ChatSendMessageRequest,
  canCommit: ChatPairingCheck | undefined,
  remoteBridge: VoiceBridgeIdentity | undefined,
): boolean {
  return (
    canCommit !== undefined &&
    request.remoteInput === true &&
    remoteBridge !== undefined
  );
}

function deliveredUnderOwnPairing(
  delivery: HostedBotDelivery,
  request: ChatSendMessageRequest,
  canCommit: ChatPairingCheck | undefined,
  remoteBridge: VoiceBridgeIdentity | undefined,
): boolean {
  return delivery.kind === 'agent'
    ? delivery.canCommit !== undefined &&
        canCommit === delivery.canCommit &&
        canCommit() &&
        remoteBridge === undefined
    : canCommit === undefined &&
        (request.remoteInput !== true ||
          (remoteBridge === undefined && isHostedBotDecisionDelivery(request)));
}

export function assertHostedBotSend(
  request: ChatSendMessageRequest,
  canCommit: ChatPairingCheck | undefined,
  remoteBridge?: VoiceBridgeIdentity,
): void {
  const remote = canCommit !== undefined || request.remoteInput === true;
  const delivery = ownDelivery(request);
  const taken = delivery
    ? deliveredUnderOwnPairing(delivery, request, canCommit, remoteBridge) &&
      admits(delivery, request)
    : senderFacts(request).length === 0 &&
      PLAIN_SOURCES.includes(request.initiationSource) &&
      (!remote || isPairedDeviceSend(request, canCommit, remoteBridge));
  if (!taken) throw sendRefused();
}

export class BotStillReplyingError extends ChatTurnBusyError {
  readonly code = 'background_service_unavailable';

  constructor() {
    super();
    this.message =
      'This Bot is still replying. Send your message when it finishes.';
  }
}

export function refuseHostedBotFollowUp(request: ChatSendMessageRequest): void {
  const running = runningMainHostedTurn(request, { includePending: true });
  if (running && running.target.userMessageId !== request.userMessageId)
    throw new BotStillReplyingError();
}

export async function sendHostedBotToDaemon(
  request: ChatSendMessageRequest,
  selection: BotTurnSelection,
  send: DaemonBotTurnSend,
  options: {
    readonly canCommit: ChatPairingCheck | undefined;
    readonly remoteBridge: VoiceBridgeIdentity | undefined;
    readonly beforeCommit?: () => void;
    readonly onTurnAccepted?: (sessionDisposed: boolean) => void;
  },
): Promise<'dispatched' | 'already_accepted'> {
  const { sendBotTurnToDaemon } = await import('./daemon-bot-turn');
  const delivery = ownDelivery(request);
  const kind = delivery && HOSTED_BOT_KINDS[delivery.kind];
  const progress = delivery?.progress;
  const mayHoldIt = progress?.saving === true;
  const assertCurrent = (): void => {
    if (delivery) assertStillAdmitted(delivery);
    if (options.canCommit) assertChatPairingAuthorized(options.canCommit);
    options.beforeCommit?.();
  };
  assertCurrent();
  const checks: DaemonBotTurnChecks = {
    feature: kind?.feature ?? resumeFeatureOf(request),
    remoteBridge: options.remoteBridge,
    canCommit: options.canCommit,
    assertCurrent,
    beforeSave: async (): Promise<void> => {
      await progress?.beforeSave?.();
      assertCurrent();
    },
    onSave: (step): void => {
      if (!progress) return;
      if (step === 'asked') {
        progress.saving = true;
        progress.askedOfDaemon = selection;
      }
      if (step === 'refused' && !mayHoldIt) {
        progress.saving = false;
        delete progress.askedOfDaemon;
      }
      progress.unanswered = step === 'unanswered';
      if (step === 'saved')
        progress.savedUnstarted = (): boolean => !progress.handedOff;
    },
  };
  let disposition: 'dispatched' | 'already_accepted';
  try {
    disposition = await sendBotTurnToDaemon(
      kind ? kind.stored(request) : request,
      selection,
      send,
      checks,
    );
  } catch (error) {
    if (progress) progress.unstartedInDaemon = progress.saving;
    throw progress?.refusal ? progress.refusal.error : error;
  }
  if (delivery) {
    delivery.over = true;
    delivery.progress.handedOff = true;
  }
  options.onTurnAccepted?.(false);
  if (getLiveRoutedSession(request))
    void endBotTurnSession(request, {
      retainDelegations: true,
    }).catch((error: unknown) =>
      logMainProcessWarn(
        "[bots] The app's session did not end after core-daemon took the turn",
        {
          error:
            error instanceof CanopyOperationError
              ? error.payload.kind
              : 'unknown',
        },
      ),
    );
  return disposition;
}

function resumeFeatureOf(
  request: ChatSendMessageRequest,
): DaemonHostChatFeature | undefined {
  return request.resumesInterruptedTurn === true ? 'usage-resume' : undefined;
}

function endBotTurnSession(
  target: Pick<BotSilentTurnTarget, 'projectId' | 'worktreeId' | 'chatId'>,
  options?: Pick<
    NonNullable<Parameters<typeof destroySession>[3]>,
    'retainDelegations' | 'suppressObservabilityInterrupt'
  >,
): Promise<void> {
  const { projectId, worktreeId, chatId } = target;
  return destroySession(projectId, worktreeId, chatId, options);
}
