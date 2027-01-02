import { AsyncLocalStorage } from 'node:async_hooks';
import { refusesApprovalMode } from '../agent-messaging/passing-refusals';
import type { CanopyEffectiveManifest } from '@canopy/core-client';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import type { AgentSendAcceptanceFacts } from '@canopy/desktop-shared/lib/chat-send-actions';
import type { ChatSendMessageRequest } from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION,
  CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION,
  CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION,
  CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION,
  CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION,
  CORE_CHAT_MESSAGE_SEND_WRITTEN_BY_PERSON_REVISION,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
} from '@canopy/protocol/canopy-core';

import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { agentSendOnWire } from './agent-send-wire';
import type { AutomationRunSendWatch } from './daemon-automation-run-send';
import { isStartBusy } from './service-overload-repeat';

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;

type Reached =
  | 'main'
  | 'asked'
  | 'refused'
  | 'conflict'
  | 'staged'
  | 'claiming'
  | 'saved';

const LAUNCH = 'core.chat.turn.launch';

export type DaemonRevisions = Pick<CanopyEffectiveManifest, 'schemaRevisions'>;

export const namesNoBots = ({
  agentSenderProvenance: provenance,
}: Pick<ChatSendMessageRequest, 'agentSenderProvenance'>): boolean => {
  const named = parseBotModeOrigins(provenance?.botModeOrigins);
  return named.kind === 'set' && named.origins.length === 0;
};

export function asDaemonReads<T extends object>(
  daemon: DaemonRevisions | undefined,
  params: T,
): T {
  if (
    !('writtenByPerson' in params) ||
    (daemon?.schemaRevisions?.get('core.chat.message.send') ?? 1) >=
      CORE_CHAT_MESSAGE_SEND_WRITTEN_BY_PERSON_REVISION
  )
    return params;
  const known = { ...params };
  Reflect.deleteProperty(known, 'writtenByPerson');
  return known;
}

export const servesAutomationMessages = (
  daemon: DaemonRevisions | undefined,
  request: Pick<ChatSendMessageRequest, 'agentSenderProvenance'>,
): boolean =>
  (daemon?.schemaRevisions?.get('core.chat.message.send') ?? 1) >=
  (namesNoBots(request)
    ? CORE_CHAT_MESSAGE_SEND_AUTOMATION_DISPATCH_REVISION
    : CORE_CHAT_MESSAGE_SEND_LIMITED_TURNS_REVISION);

export const mayQueueAgentSend = (
  daemon: DaemonRevisions | undefined,
  request: Pick<
    ChatSendMessageRequest,
    'agentSenderProvenance' | 'automationDispatch' | 'agentSendSetup'
  >,
): boolean =>
  request.agentSenderProvenance !== undefined &&
  request.automationDispatch === undefined &&
  (daemon?.schemaRevisions?.get(LAUNCH) ?? 1) >=
    CORE_CHAT_TURN_LAUNCH_AGENT_QUEUE_REVISION &&
  (request.agentSendSetup?.startedChat !== true ||
    (daemon?.schemaRevisions?.get('core.chat.message.send') ?? 1) >=
      CORE_CHAT_MESSAGE_SEND_QUEUED_SETUP_REVISION);

const REFUSED_KINDS: ReadonlySet<string> = new Set([
  'invalid_argument',
  'permission_denied',
  'failed_precondition',
  'capability_unavailable',
  'not_found',
]);

const BUSY_REASONS: ReadonlySet<unknown> = new Set([
  'agent_send_queue_unserved',
  'automation_owner_differs',
]);

function refusalReason(error: CanopyOperationError): unknown {
  const { details } = error.payload;
  return typeof details === 'object' && details !== null
    ? Reflect.get(details, 'reason')
    : undefined;
}

function refusedBeforeSend(
  kind:
    | 'cancelled'
    | 'capability_unavailable'
    | 'failed_precondition'
    | 'invalid_argument',
  message: string,
  reason?: 'host_state_unwired' | 'unserved',
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    message,
    ...(reason && {
      details: { reason, operation: 'core.chat.message.send' },
    }),
    retry: { kind: 'never' },
  });
}

export const AGENT_START_BUSY_MESSAGE =
  'The message is in the chat, but its turn did not start because the background service is busy. Do not send it again before checking the chat.';

export class AgentTurnNotStartedError extends Error {
  constructor(cause?: unknown) {
    super(
      isStartBusy(cause)
        ? AGENT_START_BUSY_MESSAGE
        : 'The message is in the chat, but its turn did not start. Do not send it again before checking the chat.',
    );
    Object.assign(this, { cause });
    this.name = 'AgentTurnNotStartedError';
  }
}

export class AgentTurnUnconfirmedError extends Error {
  constructor(cause?: unknown) {
    super(
      'Whether this message was sent could not be confirmed. Do not send it again before checking the chat.',
    );
    Object.assign(this, { cause });
    this.name = 'AgentTurnUnconfirmedError';
  }
}

export class AgentSendWithdrawnError extends Error {
  constructor() {
    super('Message withdrawn.');
    this.name = 'AgentSendWithdrawnError';
  }
}

type AutomationFacts = Pick<
  ChatSendMessageRequest,
  'automationDispatch' | 'agentSenderProvenance'
>;

export function sendingAutomationId({
  automationDispatch: dispatch,
  agentSenderProvenance: provenance,
}: AutomationFacts): string | undefined {
  if (!dispatch || !provenance) return undefined;
  const { sender } = provenance;
  if (sender.kind !== 'pipeline')
    return sender.kind === 'project' || sender.kind === 'bot'
      ? dispatch.scheduleId
      : undefined;
  return (dispatch.scheduleId ?? sender.automationId) === sender.automationId
    ? sender.automationId
    : undefined;
}

export const isAutomationSend = (request: AutomationFacts): boolean =>
  sendingAutomationId(request) !== undefined;

export function withoutAutomationSendFacts(
  request: ChatSendMessageRequest,
): ChatSendMessageRequest {
  const {
    automationDispatch: _dispatch,
    agentSendSetup: _setup,
    turnOverride: _override,
    ...rest
  } = request;
  void _dispatch;
  void _setup;
  void _override;
  return rest;
}

interface AgentChatSendChecks {
  readonly commandId?: string;
  readonly model?: () => ChatSendMessageRequest['model'];
  readonly refresh?: (request: ChatSendMessageRequest) => Promise<void>;
  readonly assertCurrent?: () => void;
  readonly assertReady?: () => Promise<void>;
}

export class AgentChatSendAttempt {
  reached: Reached = 'main';
  acceptance: AgentSendAcceptanceFacts | undefined;
  reason: string | undefined;
  busy = false;
  revision = 0;
  cancelled = false;
  withdrawn = false;
  handedOff = false;
  private asks = 0;
  private staged = false;
  private ownWay = false;
  private prepared: ChatSendMessageRequest | undefined;

  constructor(
    readonly userMessageId: string,
    private readonly checks: AgentChatSendChecks = {},
  ) {}

  async prepare(request: ChatSendMessageRequest): Promise<void> {
    if (this.asks > 0) return;
    await this.checks.refresh?.(request);
    this.prepared = request;
  }

  async recheck(): Promise<void> {
    if (this.prepared) await this.checks.refresh?.(this.prepared);
  }

  ask(
    params: SendParams,
    request: ChatSendMessageRequest,
    daemon: DaemonRevisions | undefined,
    startsInDaemon = false,
  ): SendParams {
    if (
      (daemon?.schemaRevisions?.get(LAUNCH) ?? 1) <
      CORE_CHAT_TURN_LAUNCH_AGENT_SENDER_REVISION
    )
      throw refusedBeforeSend(
        'capability_unavailable',
        'The background service is an older version that cannot take an agent’s message. Restart Canopy and try again.',
        'unserved',
      );
    if (
      startsInDaemon &&
      request.automationDispatch &&
      !servesAutomationMessages(daemon, request)
    )
      throw refusedBeforeSend(
        'capability_unavailable',
        'The background service is an older version that cannot take an automation’s message. Restart the app and try again.',
        'unserved',
      );
    if (request.automationDispatch && !isAutomationSend(request))
      throw refusedBeforeSend(
        'invalid_argument',
        'Only an automation’s own message carries its start notice.',
      );
    const mayQueue = startsInDaemon && mayQueueAgentSend(daemon, request);
    const agentSend = agentSendOnWire(
      request,
      startsInDaemon,
      mayQueue && request.agentSendSetup?.startedChat === true,
    );
    if (
      !agentSend.success ||
      request.agentSenderProvenance?.acceptedInputId !== this.userMessageId
    )
      throw refusedBeforeSend(
        'invalid_argument',
        'An agent message needs its verified sender.',
      );
    const model = this.checks.model?.();
    if (model !== undefined && request.model !== model)
      throw refusedBeforeSend(
        'failed_precondition',
        'This chat’s model cannot be paid for now. Sign in to its provider or add AI Credits.',
      );
    this.assertCurrent();
    this.reached = 'asked';
    this.asks += 1;
    this.staged = !startsInDaemon && request.automationDispatch !== undefined;
    const { commandId } = this.checks;
    return {
      ...params,
      ...(commandId !== undefined && {
        commandId,
        _meta: { idempotencyKey: commandId },
      }),
      agentSend: agentSend.data,
      ...(mayQueue && { mayQueueAgentSend: true as const }),
    };
  }

  readonly watch: AutomationRunSendWatch = {
    asked: () => {
      this.ownWay = true;
      this.staged = false;
      this.reached = 'asked';
      this.asks += 1;
    },
    answered: (sent) => {
      this.revision = sent.revision;
      this.reason = sent.reason;
      if (sent.outcome === 'conflict') this.reached = 'conflict';
      else if (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
        this.refused();
      else {
        this.reached = 'saved';
        this.acceptance = {
          acceptedInputId: this.userMessageId,
          disposition: sent.queued === true ? 'queued' : 'started',
          acceptedAt: new Date().toISOString(),
        };
      }
    },
    failed: (error) => this.failed(error),
  };

  get stoppable(): boolean {
    return (
      !this.handedOff &&
      !this.ownWay &&
      (this.reached === 'asked' ||
        this.reached === 'staged' ||
        this.reached === 'claiming' ||
        this.reached === 'saved')
    );
  }

  get neverSaved(): boolean {
    return (
      this.reached === 'main' ||
      this.reached === 'refused' ||
      this.reached === 'staged' ||
      (this.reached === 'asked' && this.staged)
    );
  }

  assertCurrent(): void {
    if (this.cancelled)
      throw refusedBeforeSend('cancelled', 'Message withdrawn.');
    this.checks.assertCurrent?.();
  }

  async assertReady(): Promise<void> {
    await this.checks.assertReady?.();
  }

  async beforeClaim(): Promise<void> {
    await this.assertReady();
    this.assertCurrent();
    if (this.reached === 'staged') this.reached = 'claiming';
  }

  claimed(): void {
    if (this.reached === 'claiming') this.reached = 'saved';
  }

  claimRefused(busy = false): void {
    if (this.reached !== 'claiming') return;
    this.reached = 'staged';
    this.busy = busy;
  }

  tryAgain(): void {
    this.reached = 'main';
    this.ownWay = false;
    this.busy = false;
    this.reason = undefined;
    this.asks = 0;
  }

  answered(sent: SendResult): void {
    this.revision = sent.revision;
    this.reason = sent.reason;
    if (sent.outcome === 'conflict') this.reached = 'conflict';
    else if (sent.outcome !== 'applied' && sent.outcome !== 'already_applied')
      this.refused();
    else if (sent.agentSendAcceptance?.acceptedInputId === this.userMessageId) {
      this.reached = this.staged ? 'staged' : 'saved';
      this.acceptance = sent.agentSendAcceptance;
    }
  }

  failed(error: unknown): void {
    if (!(error instanceof CanopyOperationError)) return;
    this.busy = BUSY_REASONS.has(refusalReason(error));
    if (refusesApprovalMode(error)) this.refused();
    else if (error.payload.kind === 'conflict') this.reached = 'conflict';
    else if (REFUSED_KINDS.has(error.payload.kind)) this.refused();
  }

  private refused(): void {
    if (this.asks === 1) this.reached = 'refused';
  }
}

const current = new AsyncLocalStorage<AgentChatSendAttempt>();

export function runAgentChatSendAttempt<Result>(
  attempt: AgentChatSendAttempt,
  run: () => Promise<Result>,
): Promise<Result> {
  return current.run(attempt, run);
}

export function agentChatSendAttemptOf(
  request: Pick<
    ChatSendMessageRequest,
    'userMessageId' | 'agentSenderProvenance'
  >,
): AgentChatSendAttempt | undefined {
  const attempt = current.getStore();
  return request.agentSenderProvenance &&
    attempt?.userMessageId === request.userMessageId
    ? attempt
    : undefined;
}

type SendTarget = Pick<
  ChatSendMessageRequest,
  'projectId' | 'worktreeId' | 'chatId'
>;
const chatKey = ({ projectId, worktreeId, chatId }: SendTarget): string =>
  JSON.stringify([projectId, worktreeId, chatId]);
const pendingSends = new Map<string, Set<AgentChatSendAttempt>>();

function keepIn<T>(
  sends: Map<string, Set<T>>,
  target: SendTarget,
  send: T,
): () => void {
  const key = chatKey(target);
  const inChat = sends.get(key) ?? new Set<T>();
  inChat.add(send);
  sends.set(key, inChat);
  return () => {
    inChat.delete(send);
    if (!inChat.size && sends.get(key) === inChat) sends.delete(key);
  };
}

export function registerPendingAgentSend(
  target: SendTarget,
  attempt: AgentChatSendAttempt,
): () => void {
  return keepIn(pendingSends, target, attempt);
}

export function stopPendingAgentSend(
  target: SendTarget,
  id: string,
  withdraws = false,
): boolean {
  let stopped = false;
  for (const attempt of pendingSends.get(chatKey(target)) ?? []) {
    if (
      attempt.userMessageId !== id ||
      !(attempt.stoppable || attempt.reached === 'main')
    )
      continue;
    attempt.cancelled = true;
    if (withdraws) attempt.withdrawn = true;
    stopped = true;
  }
  return stopped;
}

export function pendingAgentSendIn(target: SendTarget): string | undefined {
  for (const attempt of pendingSends.get(chatKey(target)) ?? [])
    if (attempt.stoppable) return attempt.userMessageId;
  return undefined;
}

export class PairedChatSendAttempt {
  cancelled = false;
  hold: (() => Promise<void>) | undefined;
  unsettled: Error | undefined;
  private press: () => void = () => undefined;
  private end: () => void = () => undefined;
  readonly pressed = new Promise<void>((resolve) => {
    this.press = resolve;
  });
  private readonly over = new Promise<void>((resolve) => {
    this.end = resolve;
  });

  constructor(readonly userMessageId: string) {}

  async stop(): Promise<void> {
    this.cancelled = true;
    this.press();
    const held = await this.hold?.().then(
      () => true,
      () => false,
    );
    if (held) return;
    await this.over;
    if (this.unsettled) throw this.unsettled;
  }

  finish(): void {
    this.end();
  }
}

type PairedTarget = SendTarget & { readonly userMessageId: string };
const currentPaired = new AsyncLocalStorage<PairedChatSendAttempt>();
const pairedSends = new Map<string, Set<PairedChatSendAttempt>>();
const unansweredSends = new Map<string, PairedChatSendAttempt>();
const MAX_UNANSWERED_SENDS = 512;
const pairedKey = (target: SendTarget, id: string): string =>
  JSON.stringify([chatKey(target), id]);

export async function runPairedChatSend<Result>(
  target: PairedTarget,
  save: () => Promise<Result>,
): Promise<Result> {
  const attempt = new PairedChatSendAttempt(target.userMessageId);
  const unregister = keepIn(pairedSends, target, attempt);
  try {
    const saved = await currentPaired.run(attempt, save);
    unansweredSends.delete(pairedKey(target, target.userMessageId));
    return saved;
  } finally {
    unregister();
    attempt.finish();
  }
}

export function pairedChatSendAttemptOf(
  userMessageId: string,
): PairedChatSendAttempt | undefined {
  const attempt = currentPaired.getStore();
  return attempt?.userMessageId === userMessageId ? attempt : undefined;
}

export function keepUnansweredPairedSend(
  target: SendTarget,
  attempt: PairedChatSendAttempt,
): void {
  const [oldest] = unansweredSends.keys();
  if (unansweredSends.size >= MAX_UNANSWERED_SENDS && oldest !== undefined)
    unansweredSends.delete(oldest);
  unansweredSends.set(pairedKey(target, attempt.userMessageId), attempt);
}

function stoppablePairedSends(
  target: SendTarget,
  id: string | undefined,
): PairedChatSendAttempt[] {
  const onTheirWay = [...(pairedSends.get(chatKey(target)) ?? [])];
  if (id === undefined) return onTheirWay;
  const named = onTheirWay.filter(({ userMessageId }) => userMessageId === id);
  const unanswered = unansweredSends.get(pairedKey(target, id));
  return named.length || !unanswered ? named : [unanswered];
}

export function isPairedSendPending(target: SendTarget, id: string): boolean {
  return stoppablePairedSends(target, id).length > 0;
}

export function stopPendingPairedSends(
  target: SendTarget,
  id?: string,
): Promise<void> | undefined {
  const sends = stoppablePairedSends(target, id);
  if (!sends.length) return undefined;
  return Promise.all(sends.map((send) => send.stop())).then(() => undefined);
}

export function resetPairedSendsForTests(): void {
  pairedSends.clear();
  unansweredSends.clear();
}
