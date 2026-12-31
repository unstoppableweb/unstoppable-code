import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import type { AgentHostRoute } from '@canopy/desktop-shared/node/agent-host-route/selector';
import type {
  ChatCancelIpcRequest,
  ChatCancelResult,
  ChatSendMessageRequest,
  ChatSendMessageResult,
} from '@canopy/desktop-shared/types';
import {
  CoreChatTurnLaunchIntentSchema,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import { CHAT_SEND_STEERED_REASON } from '@canopy/protocol/remote-control/shell/input-delivery';
import {
  resolveChatTurnCancelRoute,
  stopAdmittedTurn,
  type DaemonChatTurnStop,
} from './core-chat-turn-adapter';
import { resolveChatMessagingRoute } from './daemon-chat-messaging-route';
import {
  assertDaemonChatWriter,
  typedChatDaemonError,
} from './daemon-chat-session';
import { isDaemonRoutableChatWriteCaller } from './daemon-routable-caller';
import {
  launchAdmittedTurn,
  type DaemonChatTurnLaunchWrites,
} from './daemon-chat-turn-launch-route';

/*
 * CAN-9199 CQ-2b-1a: `chat:send-message` under the daemon route. The send
 * commits through `core.chat.message.send` on this computer's own caller,
 * then its admitted turn launches through `core.chat.turn.launch` by the
 * receipt the send minted. Main's chat queue and send engine are never
 * reached, and nothing falls back in process. A send carrying anything the
 * wire or the launch intent cannot carry is refused typed before any read.
 */

type SendParams = CanopyInstructionParams<'core.chat.message.send'>;
type SendResult = CanopyInstructionResult<'core.chat.message.send'>;
type Scope = { workspaceId: string; worktreeId: string };

/** The request fields the send params or the launch intent carry. */
const DAEMON_SEND_FIELDS: ReadonlySet<string> = new Set([
  'projectId',
  'worktreeId',
  'chatId',
  'userMessageId',
  'text',
  'sendWhileRunning',
  'steerTurnId',
  'selectedRepoId',
  'model',
  'thinkingLevel',
  'modelConfig',
  'codexFastModeEnabled',
  'approvalMode',
]);
const MODEL_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  'thinkingLevel',
  'speed',
  'fastMode',
  'contextWindow',
]);

export interface DaemonChatSendLaunchDependencies {
  /** The IPC sender's own caller; a remote device or none is refused. */
  readonly caller: () => CanopyCallerDescriptor | undefined;
  readonly send: (
    params: SendParams,
    options: {
      caller: CanopyCallerDescriptor;
      metadata: { idempotencyKey: string };
    },
  ) => Promise<SendResult>;
  /** The scope's catalog root at this cwd (never app-managed), else null. */
  readonly findWorkerRoot: (
    scope: Scope,
    cwd: string,
  ) => Promise<{ id: string } | null>;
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
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly writes?: DaemonChatTurnLaunchWrites;
  /**
   * CAN-9912 L6: trusted main-process initiation attribution (for example a
   * PR status bar workflow chat), never accepted from an untrusted composer
   * IPC request.
   */
  readonly trustedInitiationSource?: 'hook';
}

/**
 * The turns this computer launched on the daemon, by chat AND message, for
 * an exact Stop (CQ-2b-1a Stop): held from a launch that claimed its attempt
 * until a Stop of it answers. One turn's binding never replaces or removes
 * another's, so a send parked behind a running turn leaves that turn's
 * binding intact. A chat without one keeps the INTERIM Stop.
 */
interface LaunchBinding {
  readonly chat: string;
  readonly messageId: string;
  readonly attemptRef: string;
  readonly admissionGeneration: number;
  readonly turnRunId: string;
  /** Launched parked: the turn run it waits behind, else null. */
  readonly blockingTurnId: string | null;
}
const launchBindings = new Map<string, LaunchBinding>();
const MAX_LAUNCH_BINDINGS = 512;
/** The namespace core-daemon's standard send mints every launch attempt under. */
const LAUNCH_EVENT_NAMESPACE = 'initial';

const chatKey = (
  projectId: string,
  worktreeId: string,
  chatId: string,
): string => JSON.stringify([projectId, worktreeId, chatId]);

const bindingKey = (chat: string, messageId: string): string =>
  JSON.stringify([chat, messageId]);

function holdLaunchBinding(binding: LaunchBinding): void {
  const key = bindingKey(binding.chat, binding.messageId);
  launchBindings.delete(key);
  if (launchBindings.size >= MAX_LAUNCH_BINDINGS) {
    const oldest = launchBindings.keys().next().value;
    if (oldest !== undefined) launchBindings.delete(oldest);
  }
  launchBindings.set(key, binding);
}

/** Drops exactly this binding, never a newer one held under its key. */
function releaseLaunchBinding(binding: LaunchBinding): void {
  const key = bindingKey(binding.chat, binding.messageId);
  if (launchBindings.get(key) === binding) launchBindings.delete(key);
}

/**
 * The turns a Stop may mean. An exact Stop names its message. A plain Stop
 * means the running turn: the newest launch that was not parked, then the
 * parked ones in launch order, each tried only once the turn blocking it
 * answered already_settled in the same Stop (see stopDaemonLaunchedTurn).
 */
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

function hostStateUnwired(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'capability_unavailable',
    message: 'This message carries settings the core cannot take yet.',
    details: {
      reason: 'host_state_unwired',
      operation: 'core.chat.message.send',
    },
    retry: { kind: 'never' },
  });
}

function launchRefused(reason: string, message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    code: 'core.chat.turn.launch.refused',
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

function carriesOnlyWireFields(req: ChatSendMessageRequest): boolean {
  const only = (
    value: object,
    allowed: ReadonlySet<string>,
    checked?: string,
  ): boolean =>
    Object.entries(value).every(
      ([field, entry]) =>
        entry === undefined || field === checked || allowed.has(field),
    );
  return (
    // Usage attribution other than the person's own has no wire field yet.
    (req.initiationSource === undefined || req.initiationSource === 'user') &&
    only(req, DAEMON_SEND_FIELDS, 'initiationSource') &&
    (req.modelConfig === undefined ||
      only(req.modelConfig, MODEL_CONFIG_FIELDS)) &&
    // Two thinking levels that disagree name no one setting to launch with.
    (req.thinkingLevel === undefined ||
      req.modelConfig?.thinkingLevel === undefined ||
      req.thinkingLevel === req.modelConfig.thinkingLevel)
  );
}

/** The value-free launch intent; refused before the send when it can't be built. */
async function buildLaunchIntent(
  req: ChatSendMessageRequest,
  scope: Scope,
  deps: DaemonChatSendLaunchDependencies,
): Promise<CoreChatTurnLaunchIntent> {
  const unbound = launchRefused(
    'cwd_unbound',
    'This chat has no folder to run in.',
  );
  let cwd: string;
  try {
    cwd = deps.resolveCwd(req.projectId, req.worktreeId, req.selectedRepoId);
  } catch {
    throw unbound;
  }
  const root = await deps.findWorkerRoot(scope, cwd);
  if (root === null) throw unbound;
  const config = req.modelConfig;
  const fast =
    config?.fastMode === true || req.codexFastModeEnabled === true
      ? 'fast'
      : null;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse({
    cwdRootId: root.id,
    model: {
      selectedModelId: req.model ?? null,
      thinkingLevel: req.thinkingLevel ?? config?.thinkingLevel ?? null,
      speed: config?.speed ?? fast,
      contextWindow: config?.contextWindow ?? null,
    },
    approval: {
      // A send naming no mode asks, the least the chat may run with.
      mode: req.approvalMode ?? 'ask',
      policyRevision: deps.approvalRevision(req),
    },
  });
  if (!intent.success) throw hostStateUnwired();
  return intent.data;
}

function sendParams(
  req: ChatSendMessageRequest,
  scope: Scope,
  launchIntent: CoreChatTurnLaunchIntent,
  trustedInitiationSource?: 'hook',
): SendParams {
  const commandId = `chat-send:${req.chatId}:${req.userMessageId}`;
  return {
    scope,
    commandId,
    _meta: { idempotencyKey: commandId },
    chatId: req.chatId,
    messageId: req.userMessageId,
    text: req.text,
    ...(trustedInitiationSource === 'hook'
      ? { initiationSource: 'hook' as const }
      : {}),
    // CAN-9908: stored on the send's attempt, so a queued send a launch never
    // claimed still carries the settings a steer or drain checks.
    launchIntent,
    ...(req.sendWhileRunning === undefined
      ? {}
      : { sendWhileRunning: req.sendWhileRunning }),
    ...(req.steerTurnId === undefined ? {} : { steerTurnId: req.steerTurnId }),
  };
}

/**
 * The daemon route's composer send, or `undefined` when this computer runs
 * chat turns in process (its INTERIM body then answers as before).
 */
export async function routeChatSendToDaemon(
  req: ChatSendMessageRequest,
  deps: DaemonChatSendLaunchDependencies,
): Promise<ChatSendMessageResult | undefined> {
  if (resolveChatMessagingRoute(deps)() !== 'daemon') return undefined;
  const caller = deps.caller();
  assertDaemonChatWriter(caller, 'core.chat.message.send');
  // Refused above; never a fall-through to the in-process body.
  if (caller === undefined) throw canopyCapabilityUnavailableError();
  if (!carriesOnlyWireFields(req)) throw hostStateUnwired();
  const scope = { workspaceId: req.projectId, worktreeId: req.worktreeId };
  const intent = await buildLaunchIntent(req, scope, deps);
  const params = sendParams(req, scope, intent, deps.trustedInitiationSource);
  // One id per press, derived from the message: a lost reply, a replay of an
  // accepted send and a restart all launch under the same key.
  const launchRequestId = `chat-turn:${req.chatId}:${req.userMessageId}`;
  const sent = await deps.send(params, {
    caller,
    metadata: { idempotencyKey: params.commandId },
  });
  const replayed = sent.outcome === 'already_applied';
  // CAN-9908: a steered send's replay names the steer; a launch may lose to one.
  if (replayed && sent.reason === CHAT_SEND_STEERED_REASON)
    return { disposition: 'already_accepted' };
  // An unconfirmed steer's replay throws its unknown outcome.
  const resend = { caller, metadata: { idempotencyKey: params.commandId } };
  const steered = async (): Promise<boolean> =>
    (await deps.send(params, resend)).reason === CHAT_SEND_STEERED_REASON;
  const launched = await launchAdmittedTurn(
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
    },
  ).catch(async (error: unknown) => {
    // A replay whose settings moved since the press: its turn already
    // launched under the first ones.
    if (
      replayed &&
      error instanceof CanopyOperationError &&
      (error.payload.details as { reason?: unknown } | undefined)?.reason ===
        'intent_changed'
    )
      return null;
    if (sent.launchReceipt && (await steered())) return null;
    throw error;
  });
  if (
    launched === null ||
    (launched.disposition === 'stopped' && (await steered()))
  )
    return { disposition: 'already_accepted' };
  // Not a refusal: the same send again replays this launch.
  if (launched.disposition === 'outcome_unknown')
    throw typedChatDaemonError(new CanopyOutcomeUnknownError());
  const chat = chatKey(req.projectId, req.worktreeId, req.chatId);
  if (
    launched.disposition === 'stopped' ||
    launched.disposition === 'rejected'
  ) {
    // Only this message's own binding; the chat's running turn keeps its.
    launchBindings.delete(bindingKey(chat, req.userMessageId));
    throw launchRefused(launched.reason, 'The turn did not start.');
  }
  holdLaunchBinding({
    chat,
    messageId: req.userMessageId,
    attemptRef: launched.attemptRef,
    admissionGeneration: launched.admissionGeneration,
    turnRunId: launched.turnRunId,
    blockingTurnId:
      launched.disposition === 'parked' ? launched.blockingTurnId : null,
  });
  return {
    disposition: replayed ? 'already_accepted' : 'dispatched',
  };
}

/**
 * The daemon route's Stop of a turn this computer launched: the exact,
 * attempt-bound `core.chat.turn.cancel` (L3 D4-Stop's `stopAdmittedTurn`).
 * `undefined` keeps the INTERIM Stop: another route, a remote or one-window
 * session (the attempt arm is this computer's own), no binding for the
 * message it names (or, for a plain Stop, for the chat), or no bound attempt
 * still running. A plain Stop reaches a parked send only after the turn it
 * waits behind answered already_settled in this same Stop: a turn running
 * with no binding here (main restarted, or its binding evicted) is stopped
 * by the INTERIM body, never by withdrawing the send parked behind it.
 */
export async function stopDaemonLaunchedTurn(
  req: ChatCancelIpcRequest,
  deps: {
    readonly caller: () => CanopyCallerDescriptor | undefined;
    readonly oneWindow: boolean;
    readonly route?: () => AgentHostRoute;
    readonly platform?: () => PlatformOperatingSystem | null;
    readonly stop?: DaemonChatTurnStop;
  },
): Promise<ChatCancelResult | undefined> {
  if (deps.oneWindow || resolveChatTurnCancelRoute(deps)() !== 'daemon')
    return undefined;
  const candidates = stopCandidates(
    chatKey(req.projectId, req.worktreeId, req.chatId),
    req.expectedUserMessageId,
  );
  if (
    candidates.length === 0 ||
    !isDaemonRoutableChatWriteCaller(deps.caller())
  )
    return undefined;
  const settledRuns = new Set<string>();
  for (const binding of candidates) {
    if (
      req.expectedUserMessageId === undefined &&
      binding.blockingTurnId !== null &&
      !settledRuns.has(binding.blockingTurnId)
    )
      continue;
    // A lost reply throws and keeps the binding: the retry replays the same
    // stopRequestId, which the daemon answers idempotently.
    const answer = await stopAdmittedTurn(
      {
        chatId: req.chatId,
        attempt: {
          scope: { workspaceId: req.projectId, worktreeId: req.worktreeId },
          messageId: binding.messageId,
          eventNamespace: LAUNCH_EVENT_NAMESPACE,
          attemptRef: binding.attemptRef,
          admissionGeneration: binding.admissionGeneration,
          turnRunId: binding.turnRunId,
          stopRequestId: `chat-stop:${binding.attemptRef}`,
        },
      },
      deps,
    );
    releaseLaunchBinding(binding);
    if (answer.attemptStop === 'already_settled')
      settledRuns.add(binding.turnRunId);
    if (answer.attemptStop === 'stopped')
      return req.expectedUserMessageId === undefined
        ? {}
        : { outcome: 'stop_requested' };
  }
  return undefined;
}
