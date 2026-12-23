import { createHash } from 'node:crypto';
import { CanopyOutcomeUnknownError } from '@canopy/core-client/outcome';
import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
} from '@canopy/core-runtime/runtime/errors';
import type { PlatformOperatingSystem } from '@canopy/core-runtime';
import { isWorkflowChatScope } from '@canopy/desktop-shared/node/agent-host-route/chat-lifecycle';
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
import {
  CoreChatMessageSendHostSendSchema,
  CoreChatTurnLaunchIntentSchema,
  type CORE_CHAT_HOST_SEND_FEATURES,
  chatSendCommandId,
  chatTurnLaunchRequestId,
  type CanopyCallerDescriptor,
  type CanopyInstructionParams,
  type CanopyInstructionResult,
  type CoreChatTurnLaunchIntent,
} from '@canopy/protocol/canopy-core';
import { narrowApprovalMode } from '@canopy/desktop-shared/lib/send-approval-narrowing';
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
import { runAsTrustedHostSend } from './daemon-host-send-trust';
import { stopDaemonChatRetry } from './daemon-chat-sessions-route';
import { logMainProcessWarn } from '../lib/main-process-logging';
import {
  isDaemonRoutableChatWriteCaller,
  isMainFeatureChatCaller,
} from './daemon-routable-caller';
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
  // CAN-9908 L2 wire-field parity: carried on the launch intent and honored
  // by the daemon launch.
  'inputMode',
  'planMode',
  'deferredToolsAllowed',
  'providerType',
  'executionHarness',
  'codexProposalMode',
  // Echoes of the chat's own state. Only whether the send named a session
  // crosses (the intent's `resume`); the daemon resumes the session and
  // instruction snapshot its chat store holds, as another computer's send
  // resumes only the session stored for the chat (CAN-9343).
  'sdkSessionId',
  'codexReconstructionSeedId',
  'globalInstructionsSnapshot',
  // Only when empty (checked in carriesOnlyWireFields). A daemon launch
  // carries the approval mode and revision, never session rules: a deny rule
  // dropped under full access would let its tool run, so a send with rules
  // stays refused until they reach the daemon.
  'sessionApprovalRules',
  // Checked in carriesOnlyWireFields: only the chat surface, no selections.
  'interfaceMode',
  'pluginSelections',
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
  /**
   * The chat's committed approval mode (its workspace default when it stores
   * none): the send's own mode can only narrow it (CAN-4469). Without it the
   * send's mode is the bound, as a hook chat's freshly created tab is.
   */
  readonly committedApprovalMode?: (chat: {
    projectId: string;
    worktreeId: string;
    chatId: string;
    userMessageId: string;
  }) => Promise<ApprovalMode>;
  readonly route?: () => AgentHostRoute;
  readonly platform?: () => PlatformOperatingSystem | null;
  readonly writes?: DaemonChatTurnLaunchWrites;
  /**
   * CAN-9912 L6: trusted main-process initiation attribution (for example a
   * PR status bar workflow chat), never accepted from an untrusted composer
   * IPC request.
   */
  readonly trustedInitiationSource?: 'hook';
  /**
   * CAN-9908: set only by Electron main's own send wiring for one of its
   * features (never from an IPC, Remote Control, Portal or MCP request). With
   * it, and only with it and that feature's exact `desktop-main:<feature>`
   * caller, a send may carry main's own facts (see {@link HOST_SEND_FIELDS}).
   */
  readonly trustedHostSend?: TrustedHostSend;
}

export interface TrustedHostSend {
  readonly feature: (typeof CORE_CHAT_HOST_SEND_FEATURES)[number];
  /**
   * Where the person who started it pressed it: this computer, or another
   * device (a Resume pressed on a paired computer or a controller). A remote
   * one is refused typed: the daemon send carries no remote-input
   * provenance yet, so it would be recorded as this computer's.
   */
  readonly initiator: 'local' | 'remote';
  /**
   * A Resume's account-proxy connection: refused typed while set, because a
   * daemon launch runs native billing with the account proxy off.
   */
  readonly requiredAccountProxyConnectionId?: string;
  /**
   * A Resume that keeps main's usage-limit registry entry. Accepted: this
   * route never touches that main-owned registry, so it is kept by
   * construction.
   */
  readonly preserveUsageLimitRegistry?: boolean;
}

/**
 * CAN-9908: the request fields only main's own sends carry. Without a
 * trusted host send each is refused typed (`host_send_untrusted`), never
 * stripped. `watcherDeliveryId` is main's own ingress check, run before the
 * route (`assertWatcherDeliveryIngress`); it does not cross.
 */
const HOST_SEND_FIELDS = [
  'autoResume',
  'resumesInterruptedTurn',
  'hiddenContext',
  'watcherFired',
  'watcherDeliveryId',
  'internalRow',
  'agentSent',
  'managedDelegationDeliveryId',
] as const satisfies readonly (keyof ChatSendMessageRequest)[];

/** What a send may carry: the wire's fields, and main's own for a host send. */
const HOST_AND_DAEMON_SEND_FIELDS: ReadonlySet<string> = new Set([
  ...DAEMON_SEND_FIELDS,
  ...HOST_SEND_FIELDS,
]);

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

function accountProxyUnwired(): CanopyOperationError {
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

const carriesHostFacts = (req: ChatSendMessageRequest): boolean =>
  req.initiationSource === 'automation' ||
  HOST_SEND_FIELDS.some((field) => req[field] !== undefined);

/**
 * The host send's wire facts, or a typed refusal: main's facts only from a
 * trusted host send by that feature's exact caller, and only the kinds the
 * daemon stores and launches (a watcher's hidden context, a managed delegate).
 */
function hostSendOf(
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
  if (trusted.requiredAccountProxyConnectionId !== undefined)
    throw accountProxyUnwired();
  const parsed = CoreChatMessageSendHostSendSchema.safeParse({
    feature: trusted.feature,
    ...(req.initiationSource === 'automation' && {
      initiationSource: 'automation',
    }),
    ...(req.autoResume && { autoResume: req.autoResume }),
    ...(req.resumesInterruptedTurn === true && {
      resumesInterruptedTurn: true,
    }),
    ...(req.hiddenContext && { hiddenContext: req.hiddenContext }),
    ...(req.watcherFired && { watcherFired: req.watcherFired }),
    ...(req.internalRow && { internalRow: req.internalRow }),
    ...(req.agentSent && { agentSent: req.agentSent }),
    ...(req.managedDelegationDeliveryId !== undefined && {
      managedDelegationDeliveryId: req.managedDelegationDeliveryId,
    }),
  });
  // Another hidden-context kind, an agent chat's sender or a malformed fact
  // has no daemon form: refused, never sent without it.
  if (!parsed.success) throw hostStateUnwired();
  return parsed.data;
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
    // Usage attribution: the person's own, or main's automation (a trusted
    // host send only; checked in hostSendOf).
    (req.initiationSource === undefined ||
      req.initiationSource === 'user' ||
      req.initiationSource === 'automation') &&
    only(req, HOST_AND_DAEMON_SEND_FIELDS, 'initiationSource') &&
    (req.modelConfig === undefined ||
      only(req.modelConfig, MODEL_CONFIG_FIELDS)) &&
    // Two thinking levels that disagree name no one setting to launch with.
    (req.thinkingLevel === undefined ||
      req.modelConfig?.thinkingLevel === undefined ||
      req.thinkingLevel === req.modelConfig.thinkingLevel) &&
    // Session approval rules do not reach a daemon launch yet (see above).
    (req.sessionApprovalRules === undefined ||
      req.sessionApprovalRules.length === 0) &&
    // Only the input modes the launch intent names; checked before any read.
    (req.inputMode === undefined ||
      req.inputMode === 'typed' ||
      req.inputMode === 'voice') &&
    // The Claude Code terminal interface runs its turn in the terminal.
    req.interfaceMode !== 'claude-code' &&
    // Plugin selections are composed in process (CAN-4123); none crosses.
    (req.pluginSelections === undefined ||
      !hasAnySelections(req.pluginSelections))
  );
}

const sha256 = (input: string): string =>
  createHash('sha256').update(input).digest('hex');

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
  // A send naming no mode asks, the least the chat may run with.
  const sent = req.approvalMode ?? 'ask';
  const mode = deps.committedApprovalMode
    ? narrowApprovalMode(
        await deps.committedApprovalMode({
          projectId: req.projectId,
          worktreeId: req.worktreeId,
          chatId: req.chatId,
          userMessageId: req.userMessageId,
        }),
        sent,
      )
    : sent;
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
      mode,
      policyRevision: deps.approvalRevision(req),
    },
    // CAN-9908: the composer's settings, honored by the daemon launch.
    mode: {
      planMode: req.planMode ?? null,
      codexProposalMode: req.codexProposalMode ?? null,
    },
    capabilities: { deferredToolsAllowed: req.deferredToolsAllowed ?? null },
    harness: {
      providerType: req.providerType ?? null,
      executionHarness: req.executionHarness ?? null,
    },
    ...(req.inputMode === undefined ? {} : { inputMode: req.inputMode }),
    // CAN-9343: only whether the window named a session or a Codex seed,
    // never either id; a seed alone never resumes the stored session.
    resume: req.sdkSessionId !== undefined,
    reseed: req.codexReconstructionSeedId !== undefined,
  });
  if (!intent.success) throw hostStateUnwired();
  return intent.data;
}

function sendParams(
  req: ChatSendMessageRequest,
  scope: Scope,
  launchIntent: CoreChatTurnLaunchIntent,
  trustedInitiationSource?: 'hook',
  hostSend?: SendParams['hostSend'],
): SendParams {
  const commandId = chatSendCommandId(req.chatId, req.userMessageId, sha256);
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
    ...(hostSend ? { hostSend } : {}),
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
  // CAN-9908: main's own facts only from a trusted host send, checked first
  // so an untrusted caller's are refused as such, never as unwired.
  const hostSend = hostSendOf(req, caller, deps.trustedHostSend);
  if (hostSend && deps.trustedInitiationSource !== undefined)
    throw hostStateUnwired();
  if (!carriesOnlyWireFields(req)) throw hostStateUnwired();
  const scope = { workspaceId: req.projectId, worktreeId: req.worktreeId };
  const intent = await buildLaunchIntent(req, scope, deps);
  // The idempotency key derives from the caller's own message id: a host
  // send retried under the same id replays, never sends twice.
  const params = sendParams(
    req,
    scope,
    intent,
    deps.trustedInitiationSource,
    hostSend,
  );
  // CAN-9908: only main's own trusted host send passes main's messaging
  // route with `hostSend` (daemon-host-send-trust.ts); every other send runs
  // outside that scope.
  const send: DaemonChatSendLaunchDependencies['send'] = (sent, options) =>
    hostSend
      ? runAsTrustedHostSend(hostSend.feature, () => deps.send(sent, options))
      : deps.send(sent, options);
  // One id per press, derived from the message: a lost reply, a replay of an
  // accepted send and a restart all launch under the same key.
  const launchRequestId = chatTurnLaunchRequestId(
    req.chatId,
    req.userMessageId,
    sha256,
  );
  const sent = await send(params, {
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
    (await send(params, resend)).reason === CHAT_SEND_STEERED_REASON;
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

/** Main's own Stop, for a chat whose turn may run in Electron main. */
export interface InMainChatStop {
  /** Whether main has a turn this chat's Stop would end, read at the call. */
  readonly hasTurn: () => boolean;
  readonly stop: () => Promise<ChatCancelResult>;
}

/**
 * The daemon's retry Stop failed and this chat has no launch binding, so the
 * turn to stop may be main's: main's Stop runs whatever the daemon answered.
 * The daemon's error is reported only when main had no turn to stop, since a
 * retry waiting there may still run.
 */
async function stopInMainAfterRetryError(
  inMain: InMainChatStop | undefined,
  retryError: unknown,
  warn: (message: string, error: unknown) => void,
): Promise<ChatCancelResult> {
  if (!inMain) throw retryError;
  const hadTurn = inMain.hasTurn();
  try {
    const stopped = await inMain.stop();
    // An exact Stop says whether its own turn was there.
    if (stopped.outcome ? stopped.outcome === 'stop_requested' : hadTurn) {
      warn('[chat-stop] Daemon retry stop failed', retryError);
      return stopped;
    }
  } catch (error) {
    if (hadTurn) throw error;
    warn('[chat-stop] Stop in Electron main failed', error);
  }
  throw retryError;
}

/**
 * A workflow assistant or Pipeline Assistant chat. The daemon refuses every
 * retry call for one (`isDaemonWorkflowChatScope`, chat-host-sessions.ts) and
 * never retries its turns, so a Stop has nothing to ask it.
 */
function isWorkflowChat(req: ChatCancelIpcRequest): boolean {
  return (
    req.projectId.toLowerCase() === PIPELINE_EDITOR_PROJECT_ID ||
    isWorkflowChatScope(req.worktreeId)
  );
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
    readonly remoteStopAuthorized?: () => boolean;
    readonly cancelRetry?: () => Promise<void>;
    /** A custom route supplies its own provider Stop transport. */
    readonly stopRetry?: typeof stopDaemonChatRetry;
    readonly route?: () => AgentHostRoute;
    readonly platform?: () => PlatformOperatingSystem | null;
    readonly stop?: DaemonChatTurnStop;
    /** Main's own Stop; without it a failed retry Stop is thrown. */
    readonly inMain?: InMainChatStop;
    /** Where a refused retry Stop is logged; tests inject one. */
    readonly warn?: (message: string, error: unknown) => void;
  },
): Promise<ChatCancelResult | undefined> {
  if (deps.oneWindow || resolveChatTurnCancelRoute(deps)() !== 'daemon')
    return undefined;
  const caller = deps.caller();
  const local: boolean = isDaemonRoutableChatWriteCaller(caller);
  if (!local) {
    // A paired bridge may dismiss waiting work, never spend a local attempt.
    if (
      req.expectedUserMessageId === undefined &&
      caller?.grants.includes('core.chat.write') &&
      deps.remoteStopAuthorized?.() &&
      !isWorkflowChat(req)
    )
      await deps.cancelRetry?.();
    return undefined;
  }
  // Snapshot this press's candidates before any daemon round trip. A
  // later desktop send must never become this Stop's target.
  const candidates = stopCandidates(
    chatKey(req.projectId, req.worktreeId, req.chatId),
    req.expectedUserMessageId,
  );
  if (!candidates.length && isWorkflowChat(req)) return undefined;
  // Disarm waiting work first so a timer cannot dispatch across the
  // provider lookup. Dismissal leaves the worker binding intact.
  if (req.expectedUserMessageId === undefined) await deps.cancelRetry?.();
  // Only the daemon has a launch binding for a synthetic input. Never
  // connect an injected route to this computer's production session.
  const stopRetry =
    deps.stopRetry ?? (deps.route ? undefined : stopDaemonChatRetry);
  let retryStopped = false;
  if (req.expectedUserMessageId === undefined || !candidates.length) {
    try {
      retryStopped = (await stopRetry?.(req)) === true;
    } catch (error) {
      const warn = deps.warn ?? logMainProcessWarn;
      // No launch binding here (always so for a Stop aimed at the retry's
      // own message): main's Stop runs, and the error is reported if main had
      // no turn. A plain Stop with bindings logs it, as the retry cancel
      // above does, and still stops those turns below.
      if (!candidates.length)
        return stopInMainAfterRetryError(deps.inMain, error, warn);
      warn('[chat-stop] Daemon retry stop failed', error);
    }
  }
  if (retryStopped)
    return req.expectedUserMessageId === undefined
      ? {}
      : { outcome: 'stop_requested' };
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
