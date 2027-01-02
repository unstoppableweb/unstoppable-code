import { randomUUID } from 'node:crypto';
import {
  isWorkerAgentEditorAppTool,
  isDelegateAttemptRef,
  namesFirstBotAgents,
  isWorkerAgentHostWithdrawal,
  WORKER_AGENT_HOST_REQUESTS_PENDING_MAX,
  WORKER_AGENT_HOST_REQUEST_CODEX_AMBIENT_REVISION,
  WORKER_AGENT_HOST_REQUEST_ACP_SECRETS_REVISION,
  WORKER_AGENT_HOST_REQUEST_CODEX_SECRETS_REVISION,
  WorkerAgentHostResultSchema,
  type WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS,
  type WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS,
  type WorkerAgentHelperRouteUnavailableReason,
  type WorkerAgentHostActionRequest,
  type WorkerAgentHostRequest,
  type WorkerAgentHostRequestKind,
  type WorkerAgentHostRequestRespondResult,
  type WorkerAgentHostRequestsItem,
  type WorkerAgentHostResult,
} from '@canopy/protocol/canopy-core';

import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
} from '../../../runtime/errors';
import type {
  CanopyDispatcherInstructionHandlerMap,
  CanopyDispatcherStreamHandlerMap,
} from '../../../runtime/types';
import type {
  AgentHostAnswerStatusByKind,
  AgentHostSelfCustodyHandlers,
} from './self-custody-handlers';
import { OWNER_OPENCODE_SIGN_IN_OUTDATED } from './opencode-sign-in-variables';
import { OWNER_SHELL_VARIABLES_OUTDATED } from './turn-shell-variables';

export const AGENT_HOST_OWNER_WAIT_MS = 10_000;
export const AGENT_HOST_REQUEST_DEADLINE_MS = 60_000;
export const AGENT_HOST_REQUEST_DEADLINE_MAX_MS = 600_000;
export const AGENT_HOST_REQUEST_LONG_WAIT_MAX_MS = 60 * 60_000;
export const AGENT_SECRET_LAUNCH_TTL_MS = 24 * 60 * 60_000;
const SETTLED_MEMORY = 512;

const LEGACY_OWNER_ROUTE_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot give background helpers a route. Update the app.',
};

const LEGACY_OWNER_APPROVAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot check tool calls for background Claude workers. Update the app.',
};

const LEGACY_OWNER_TURN_CREDENTIAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot vouch for background chat turns. Update the app.',
};

const LEGACY_OWNER_MODEL_DEFAULT_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot choose a model for background chat turns. Update the app.',
};

const LEGACY_OWNER_VOICE_PAIRING_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot check a paired device for background voice turns. Update the app.',
};

const LEGACY_OWNER_PROMPT_SUGGESTION_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message: 'This version of the desktop app takes no suggested prompts.',
};

const LEGACY_OWNER_INPUT_HISTORY_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app cannot check an agent's history for a steered message. Update the app.",
};

function withoutSteeredInput(
  item: WorkerAgentHostRequest,
): WorkerAgentHostRequest {
  if (item.request.kind !== 'chatTurn.mainHosted.steer') return item;
  const { input: _unread, ...request } = item.request;
  void _unread;
  return { ...item, request };
}

function withoutUnrecordedStarter(
  item: WorkerAgentHostRequest,
): WorkerAgentHostRequest {
  if (item.request.kind !== 'owner.appTool.run') return item;
  const { starterUnrecorded: _unread, ...request } = item.request;
  void _unread;
  return { ...item, request };
}

const LEGACY_OWNER_COMMENT_NOTICE_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message: 'This version of the desktop app takes no comment notices.',
};

const LEGACY_OWNER_TURN_BILLING_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot bill background chat turns. Update the app.',
};

const LEGACY_OWNER_DELEGATE_PAYER_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot check who pays for a delegate. Update the app.',
};

const LEGACY_OWNER_DELEGATE_ITEMS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app cannot prepare an Agent's own items. Update the app.",
};

function attestNeedsTurnBilling(
  request: WorkerAgentHostActionRequest,
): boolean {
  return (
    request.kind === 'owner.turnCredential.attest' &&
    (request.chatRouting !== undefined ||
      request.subscriptionBillingOverride !== undefined ||
      request.executionContext !== undefined ||
      (request.binding.route !== 'native' &&
        request.binding.route !== 'apiKey'))
  );
}

const LEGACY_OWNER_INTERFACE_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot open files for background chat turns. Update the app.',
};

const LEGACY_OWNER_TURN_MCP_SERVERS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app gives background chat turns no MCP servers. Update the app.',
};

const LEGACY_OWNER_TURN_CAPABILITIES_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't check a chat's skills and plugins for background turns. Update the app.",
};

const LEGACY_OWNER_APP_TOOLS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't run its tools for background chat turns. Update the app.",
};

const LEGACY_OWNER_VOICE_ROUTE_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't check who pays for a voice reply. Update the app.",
  voiceRefused: true,
};

const LEGACY_OWNER_AGENT_SECRETS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't give secrets to background chat turns. Update the app.",
};

const LEGACY_OWNER_BOT_TOOLS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't run its tools for background Bot turns. Update the app.",
};

const LEGACY_OWNER_BOT_AGENTS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't run its tools for this Bot's agent. Update the app.",
};

const LEGACY_OWNER_OPENCODE_CREDENTIAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't pay for this OpenCode turn. Update the app.",
};

const LEGACY_OWNER_TURN_MODEL_GATEWAY_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't check AI gateway settings for background turns. Update the app.",
};

const LEGACY_OWNER_VISUALS_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't draw visuals for background chat turns. Update the app.",
};

const LEGACY_OWNER_SHELL_VARIABLES_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message: OWNER_SHELL_VARIABLES_OUTDATED,
};

const LEGACY_OWNER_OPENCODE_SIGN_IN_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message: OWNER_OPENCODE_SIGN_IN_OUTDATED,
};

const LEGACY_OWNER_COPILOT_SIGN_IN_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    "This version of the desktop app can't lend its Copilot sign-in. Update the app.",
};

function legacyOwnerOfferAnswer(
  request: WorkerAgentHostActionRequest,
  flags: { readonly botOrigins: boolean; readonly schedule: boolean },
): WorkerAgentHostResult {
  return request.kind === 'chatTurn.mainHosted.offer'
    ? {
        status: 'chatTurn.mainHosted.offer',
        offerId: request.offerId,
        declined:
          namesUnreadBots(request, flags) || namesUnreadSchedule(request, flags)
            ? 'never'
            : 'wait',
      }
    : { status: 'failure', message: 'Update the desktop app.' };
}

function namesUnreadBots(
  request: WorkerAgentHostActionRequest,
  flags: { readonly botOrigins: boolean },
): boolean {
  return (
    request.kind === 'chatTurn.mainHosted.offer' &&
    request.sender?.botModeOrigins !== undefined &&
    !flags.botOrigins
  );
}

function namesUnreadSchedule(
  request: WorkerAgentHostActionRequest,
  flags: { readonly schedule: boolean },
): boolean {
  return (
    request.kind === 'chatTurn.mainHosted.offer' &&
    request.sender?.automationScheduleId !== undefined &&
    !flags.schedule
  );
}

function offerNeedsFlags(
  request: WorkerAgentHostActionRequest,
  flags: {
    readonly persistent: boolean;
    readonly agentSender: boolean;
    readonly botOrigins: boolean;
    readonly schedule: boolean;
    readonly billing: boolean;
  },
): boolean {
  if (request.kind !== 'chatTurn.mainHosted.offer') return false;
  const persistent =
    request.intent.model.thinkingLevel === 'persistent' ||
    request.intent.model.persistent !== undefined;
  return (
    (persistent && !flags.persistent) ||
    (request.agentSend !== undefined && !flags.agentSender) ||
    (request.intent.billing !== undefined && !flags.billing) ||
    namesUnreadBots(request, flags) ||
    namesUnreadSchedule(request, flags)
  );
}

const TURN_CREDENTIAL_KINDS: ReadonlySet<WorkerAgentHostActionRequest['kind']> =
  new Set(['owner.turnCredential.attest', 'owner.turnCredential.release']);

const LEGACY_OWNER_TERMINAL_REFUSAL: WorkerAgentHostResult = {
  status: 'failure',
  message:
    'This version of the desktop app cannot answer Claude terminals run by the background service. Update the app.',
};

const CLAUDE_TERMINAL_KINDS: ReadonlySet<WorkerAgentHostActionRequest['kind']> =
  new Set([
    'claudeTerminal.launch.credentials',
    'claudeTerminal.approval.card',
    'claudeTerminal.prompt.facts',
    'claudeTerminal.botMode.check',
    'claudeTerminal.hook.observed',
  ]);

const CLAUDE_WORKER_APPROVAL_KINDS: ReadonlySet<
  WorkerAgentHostActionRequest['kind']
> = new Set([
  'claudeWorker.approval.open',
  'claudeWorker.approval.check',
  'claudeWorker.approval.close',
]);

const selfCustodyRefusal = (message: string): WorkerAgentHostResult => ({
  status: 'failure',
  message,
});

const ANSWER_FOR: Readonly<AgentHostAnswerStatusByKind> = {
  'helper.policy.check': 'policy',
  'helper.route.resolve': 'route',
  'helper.route.release': 'released',
  'helper.route.waitForQuota': 'quota.ready',
  'chatTurn.mainHosted.history': 'chatTurn.mainHosted.history',
  'chatTurn.mainHosted.capabilities': 'chatTurn.mainHosted.capabilities',
  'chatTurn.mainHosted.steer': 'chatTurn.mainHosted.steer',
  'chatTurn.mainHosted.stop': 'chatTurn.mainHosted.stop',
  'chatTurn.mainHosted.offer': 'chatTurn.mainHosted.offer',
  'owner.voice.pairing': 'voice.pairing',
  'owner.claudeMod.surfacePush': 'claudeMod.pushed',
  'owner.app.isPackaged': 'packaged',
  'owner.wakeLock.acquire': 'wakeLock.acquired',
  'owner.wakeLock.release': 'wakeLock.released',
  'owner.model.routing': 'model.routing',
  'owner.model.invocation': 'model.invocation',
  'claudeWorker.approval.open': 'claudeWorker.approval.opened',
  'claudeWorker.approval.check': 'claudeWorker.approval.decision',
  'claudeWorker.approval.close': 'claudeWorker.approval.closed',
  'owner.turnCredential.attest': 'turnCredential.attested',
  'owner.turnCredential.release': 'turnCredential.released',
  'owner.model.default': 'model.default',
  'claudeTerminal.launch.credentials': 'claudeTerminal.launch.credentials',
  'claudeTerminal.approval.card': 'claudeTerminal.approval.answer',
  'claudeTerminal.prompt.facts': 'claudeTerminal.prompt.facts',
  'claudeTerminal.botMode.check': 'claudeTerminal.botMode.verdict',
  'claudeTerminal.hook.observed': 'claudeTerminal.hook.projected',
  'owner.promptSuggestion.offer': 'promptSuggestion.taken',
  'owner.interface.fileCommentsChanged': 'interface.fileCommentsAnnounced',
  'owner.interface.planCommentsChanged': 'interface.planCommentsAnnounced',
  'owner.interface.showFiles': 'interface.filesShown',
  'owner.turn.capabilities': 'turn.capabilities',
  'owner.appTool.run': 'appTool.ran',
  'owner.turn.mcpServers.release': 'turn.mcpServers.released',
  'owner.agentSecrets': 'agentSecrets.answered',
  'owner.botTool.run': 'botTool.ran',
  'owner.turn.modelGateway': 'turn.modelGateway',
  'owner.visual.render': 'visual.rendered',
  'owner.delegate.agentItems': 'delegate.agentItems',
  'owner.turn.shellVariables': 'turn.shellVariables',
  'owner.openCode.signIn': 'openCode.signIn',
  'owner.copilot.signIn': 'copilot.signIn',
  'owner.cursor.feedback': 'cursor.feedback',
};

function answerFits(
  kind: WorkerAgentHostActionRequest['kind'],
  result: WorkerAgentHostResult,
): boolean {
  return (
    result.status === 'failure' ||
    result.status === ANSWER_FOR[kind] ||
    (result.status === 'unavailable' && kind === 'helper.route.resolve')
  );
}

export function agentHostRequestNotFoundError(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'not_found',
    code: 'worker.agent.hostRequestNotFound',
    message: 'This host request was not raised here.',
    retry: { kind: 'never' },
  });
}

export function agentHostOwnerUnavailableError(): CanopyOperationError {
  return canopyCapabilityUnavailableError(
    'No desktop owner answers this agent worker.',
  );
}

export function agentHostSelfCustodyError(): CanopyOperationError {
  return canopyCapabilityUnavailableError(
    'This daemon answers its own agent host requests and takes no owner.',
  );
}

export class AgentHostRequestRefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHostRequestRefusedError';
  }
}

export class AgentHostRouteUnavailableError extends AgentHostRequestRefusedError {
  readonly reason: WorkerAgentHelperRouteUnavailableReason;
  constructor(reason: WorkerAgentHelperRouteUnavailableReason) {
    super(
      "This helper route runs on the desktop app's proxy, so it is not available to the background service.",
    );
    this.name = 'AgentHostRouteUnavailableError';
    this.reason = reason;
  }
}

export class AgentHostVoiceRefusedError extends AgentHostRequestRefusedError {
  constructor(message: string) {
    super(message);
    this.name = 'AgentHostVoiceRefusedError';
  }
}

type Subscriber = (item: WorkerAgentHostRequestsItem) => void;

type SelfAnswer = (
  request: WorkerAgentHostActionRequest,
  signal: AbortSignal,
) => Promise<WorkerAgentHostResult>;

interface Pending {
  readonly request: WorkerAgentHostRequest;
  readonly self: boolean;
  readonly expiresAt: number;
  readonly settle: (result: WorkerAgentHostResult) => void;
  readonly expire: () => void;
}

export interface AgentHostRequestHandlers {
  instructions: CanopyDispatcherInstructionHandlerMap<
    typeof WORKER_AGENT_HOST_REQUEST_INSTRUCTION_DEFINITIONS
  >;
  streams: CanopyDispatcherStreamHandlerMap<
    typeof WORKER_AGENT_HOST_REQUEST_STREAM_DEFINITIONS
  >;
}

export interface AgentHostStandIn {
  readonly handlers: AgentHostSelfCustodyHandlers;
  readonly kinds: ReadonlySet<WorkerAgentHostRequestKind>;
  readonly bySelfKinds?: ReadonlySet<WorkerAgentHostRequestKind>;
  readonly active: () => boolean;
}

export interface AgentHostRequestBrokerOptions {
  ownerWaitMs?: number;
  deadlineMs?: number;
  selfCustody?: AgentHostSelfCustodyHandlers;
  standIn?: AgentHostStandIn;
}

const selfAnswers = (
  handlers: AgentHostSelfCustodyHandlers,
): ReadonlyMap<string, SelfAnswer> =>
  new Map(
    Object.entries(handlers).flatMap(([kind, handler]) =>
      handler ? [[kind, handler as SelfAnswer] as const] : [],
    ),
  );

export class AgentHostRequestBroker {
  private readonly pending = new Map<string, Pending>();
  private readonly settled = new Map<string, string>();
  private subscriber: Subscriber | null = null;
  private subscriberAnswersClaudeTerminals = false;
  private subscriberAnswersAnyProviderDefaults = false;
  private subscriberReadsTurnBilling = false;
  private subscriberKnowsCodexSecrets = false;
  private subscriberKnowsCodexAmbient = false;
  private subscriberKnowsAcpSecrets = false;
  private subscriberKnowsCopilotTurns = false;
  private subscriberServesCoworkCopilot = false;
  private subscriberLendsCopilotSignIn = false;
  private subscriberListsDelegateItems = false;
  private subscriberSetsBaseBranch = false;
  private endCurrent: (() => void) | null = null;
  private readonly ownerWaiters = new Set<() => void>();
  private readonly ownerSubscribedListeners = new Set<() => void>();
  private readonly ownerLostListeners = new Set<() => void>();
  private closed = false;
  private readonly ownerWaitMs: number;
  private readonly deadlineMs: number;
  private readonly selfCustody: ReadonlyMap<string, SelfAnswer> | null;
  private readonly standIn: {
    readonly answers: ReadonlyMap<string, SelfAnswer>;
    readonly kinds: ReadonlySet<WorkerAgentHostRequestKind>;
    readonly bySelfKinds: ReadonlySet<WorkerAgentHostRequestKind>;
    readonly active: () => boolean;
  } | null;
  private readonly answeredSelf = new WeakSet<WorkerAgentHostResult>();
  private readonly lifetime = new AbortController();

  constructor(options: AgentHostRequestBrokerOptions = {}) {
    this.ownerWaitMs = options.ownerWaitMs ?? AGENT_HOST_OWNER_WAIT_MS;
    this.deadlineMs = options.deadlineMs ?? AGENT_HOST_REQUEST_DEADLINE_MS;
    this.selfCustody = options.selfCustody
      ? selfAnswers(options.selfCustody)
      : null;
    this.standIn =
      options.standIn && !options.selfCustody
        ? {
            answers: selfAnswers(options.standIn.handlers),
            kinds: options.standIn.kinds,
            bySelfKinds: options.standIn.bySelfKinds ?? new Set(),
            active: options.standIn.active,
          }
        : null;
  }

  standsIn(): boolean {
    if (this.closed || this.subscriber || !this.standIn) return false;
    try {
      return this.standIn.active();
    } catch {
      return false;
    }
  }

  answeredHere(result: WorkerAgentHostResult): boolean {
    return this.answeredSelf.has(result);
  }

  private selfAnswerFor(
    kind: WorkerAgentHostRequestKind,
    bySelf: boolean,
  ): SelfAnswer | undefined {
    if (this.selfCustody) return this.selfCustody.get(kind);
    if (bySelf && this.standIn?.bySelfKinds.has(kind))
      return this.standIn.answers.get(kind);
    if (!this.standIn?.kinds.has(kind)) return undefined;
    return bySelf || this.standsIn()
      ? this.standIn.answers.get(kind)
      : undefined;
  }

  ownerKnowsCodexSecrets(): boolean {
    return this.subscriber !== null && this.subscriberKnowsCodexSecrets;
  }

  ownerKnowsCodexAmbient(): boolean {
    return this.ownerKnowsCodexSecrets() && this.subscriberKnowsCodexAmbient;
  }

  ownerKnowsAcpSecrets(): boolean {
    return this.subscriber !== null && this.subscriberKnowsAcpSecrets;
  }

  ownerKnowsCopilotSecrets(): boolean {
    return (
      this.subscriber !== null &&
      this.subscriberKnowsAcpSecrets &&
      this.subscriberKnowsCopilotTurns
    );
  }

  ownerServesCoworkCopilot(): boolean {
    return this.subscriber !== null && this.subscriberServesCoworkCopilot;
  }

  ownerLendsCopilotSignIn(): boolean {
    return this.subscriber !== null && this.subscriberLendsCopilotSignIn;
  }

  ownerSetsBaseBranch(): boolean {
    return this.subscriber !== null && this.subscriberSetsBaseBranch;
  }

  ownerSubscribed(): boolean {
    return this.subscriber !== null;
  }

  canAwaitDesktopOwner(): boolean {
    return !this.closed && this.selfCustody === null && !this.ownerSubscribed();
  }

  ownerAnswersClaudeTerminals(): boolean {
    return this.subscriber !== null && this.subscriberAnswersClaudeTerminals;
  }

  ownerAnswersAnyProviderDefaults(): boolean {
    return (
      this.subscriber !== null && this.subscriberAnswersAnyProviderDefaults
    );
  }

  ownerReadsTurnBilling(): boolean {
    return this.subscriber !== null && this.subscriberReadsTurnBilling;
  }

  ownerListsDelegateItems(): boolean {
    return this.subscriber !== null && this.subscriberListsDelegateItems;
  }

  onOwnerSubscribed(listener: () => void): () => void {
    this.ownerSubscribedListeners.add(listener);
    return () => {
      this.ownerSubscribedListeners.delete(listener);
    };
  }

  onOwnerLost(listener: () => void): () => void {
    this.ownerLostListeners.add(listener);
    return () => {
      this.ownerLostListeners.delete(listener);
    };
  }

  private ownerLost(): void {
    for (const listener of Array.from(this.ownerLostListeners)) listener();
  }

  async raise(
    request: WorkerAgentHostActionRequest,
    signal: AbortSignal,
    options: {
      deadlineMs?: number;
      outlastsBroker?: true;
      holdWithoutOwner?: true;
      bySelf?: true;
      waitsLong?: true;
    } = {},
  ): Promise<WorkerAgentHostResult> {
    signal.throwIfAborted();
    if (this.closed) throw agentHostOwnerUnavailableError();
    const bySelf = options.bySelf === true;
    let selfAnswer = this.selfAnswerFor(request.kind, bySelf);
    if (this.selfCustody && !selfAnswer)
      return selfCustodyRefusal(
        'This daemon does not support this agent host request.',
      );
    if (!selfAnswer && !options.holdWithoutOwner) {
      try {
        await this.waitForOwner(signal);
      } catch (error) {
        if (!signal.aborted)
          selfAnswer = this.selfAnswerFor(request.kind, bySelf);
        if (!selfAnswer) throw error;
      }
    }
    if (this.closed) throw agentHostOwnerUnavailableError();
    if (this.pending.size >= WORKER_AGENT_HOST_REQUESTS_PENDING_MAX)
      throw canopyCapabilityUnavailableError(
        'Too many agent host requests are waiting for the desktop owner.',
      );
    const deadlineMs = Math.min(
      options.deadlineMs ?? this.deadlineMs,
      options.waitsLong
        ? request.kind === 'owner.agentSecrets' &&
          request.call.op === 'ambient.codex'
          ? AGENT_SECRET_LAUNCH_TTL_MS
          : AGENT_HOST_REQUEST_LONG_WAIT_MAX_MS
        : options.outlastsBroker
          ? AGENT_HOST_REQUEST_DEADLINE_MAX_MS
          : this.deadlineMs,
    );
    const deadline = AbortSignal.timeout(deadlineMs);
    const withdrawOn = AbortSignal.any([signal, deadline]);
    const expiresAt = performance.now() + deadlineMs;
    const raised: WorkerAgentHostRequest = {
      requestId: randomUUID(),
      deadlineAt: new Date(Date.now() + deadlineMs).toISOString(),
      request,
    };
    return new Promise<WorkerAgentHostResult>((resolve, reject) => {
      const withdrawnError = (): Error => {
        const reason: unknown = withdrawOn.reason;
        return reason instanceof Error
          ? reason
          : new Error('The agent host request was withdrawn.');
      };
      const withdraw = (): void => {
        if (this.pending.get(raised.requestId)?.request !== raised) return;
        withdrawOn.removeEventListener('abort', withdraw);
        this.pending.delete(raised.requestId);
        this.remember(raised.requestId);
        if (!selfAnswer)
          this.subscriber?.({ withdrawn: true, requestId: raised.requestId });
        reject(
          withdrawOn.aborted
            ? withdrawnError()
            : new DOMException(
                'The agent host request passed its deadline.',
                'TimeoutError',
              ),
        );
      };
      if (withdrawOn.aborted) {
        reject(withdrawnError());
        return;
      }
      withdrawOn.addEventListener('abort', withdraw, { once: true });
      this.pending.set(raised.requestId, {
        request: raised,
        self: selfAnswer !== undefined,
        expiresAt,
        expire: withdraw,
        settle: (result) => {
          withdrawOn.removeEventListener('abort', withdraw);
          resolve(result);
        },
      });
      if (selfAnswer) void this.answerSelf(raised, selfAnswer, withdrawOn);
      else this.subscriber?.(raised);
    });
  }

  private async answerSelf(
    { requestId, request }: WorkerAgentHostRequest,
    answer: SelfAnswer,
    withdrawn: AbortSignal,
  ): Promise<void> {
    let result: WorkerAgentHostResult;
    try {
      const answered = WorkerAgentHostResultSchema.safeParse(
        await answer(
          request,
          AbortSignal.any([withdrawn, this.lifetime.signal]),
        ),
      );
      result =
        answered.success && answerFits(request.kind, answered.data)
          ? answered.data
          : selfCustodyRefusal(
              'This daemon could not answer this agent host request.',
            );
    } catch {
      result = selfCustodyRefusal(
        'This daemon could not answer this agent host request.',
      );
    }
    this.answeredSelf.add(result);
    if (this.pending.has(requestId)) this.respond(requestId, result);
  }

  respond(
    requestId: string,
    result: WorkerAgentHostResult,
  ): WorkerAgentHostRequestRespondResult {
    let pending = this.pending.get(requestId);
    if (pending && performance.now() >= pending.expiresAt) {
      pending.expire();
      pending = undefined;
    }
    if (pending) {
      const kind = pending.request.request.kind;
      if (!answerFits(kind, result)) {
        this.pending.delete(requestId);
        this.remember(requestId);
        pending.settle({
          status: 'failure',
          message: 'The desktop owner answered with the wrong kind of result.',
        });
        throw canopyInvalidArgumentError(
          'This answer does not fit the host request it settles.',
        );
      }
      this.pending.delete(requestId);
      const settledAt = this.remember(requestId);
      pending.settle(result);
      return { requestId, outcome: 'applied', settledAt };
    }
    const settledAt = this.settled.get(requestId);
    if (settledAt !== undefined)
      return { requestId, outcome: 'already_settled', settledAt };
    throw agentHostRequestNotFoundError();
  }

  subscribe(
    subscriber: Subscriber,
    end: () => void,
    capabilities: {
      readonly claudeTerminals?: boolean;
      readonly anyProviderDefaults?: boolean;
      readonly turnBilling?: boolean;
      readonly codexSecrets?: boolean;
      readonly codexAmbient?: boolean;
      readonly acpSecrets?: boolean;
      readonly delegateItems?: boolean;
      readonly baseBranchTool?: boolean;
      readonly copilotTurns?: boolean;
      readonly coworkCopilot?: boolean;
      readonly copilotSignIn?: boolean;
    } = {},
  ): () => void {
    if (this.selfCustody) throw agentHostSelfCustodyError();
    if (this.subscriber) this.ownerLost();
    const previousEnd = this.endCurrent;
    this.subscriber = subscriber;
    this.subscriberAnswersClaudeTerminals =
      capabilities.claudeTerminals === true;
    this.subscriberAnswersAnyProviderDefaults =
      capabilities.anyProviderDefaults === true;
    this.subscriberReadsTurnBilling = capabilities.turnBilling === true;
    this.subscriberKnowsCodexSecrets = capabilities.codexSecrets === true;
    this.subscriberKnowsCodexAmbient = capabilities.codexAmbient === true;
    this.subscriberKnowsAcpSecrets = capabilities.acpSecrets === true;
    this.subscriberKnowsCopilotTurns = capabilities.copilotTurns === true;
    this.subscriberServesCoworkCopilot = capabilities.coworkCopilot === true;
    this.subscriberLendsCopilotSignIn = capabilities.copilotSignIn === true;
    this.subscriberListsDelegateItems = capabilities.delegateItems === true;
    this.subscriberSetsBaseBranch = capabilities.baseBranchTool === true;
    this.endCurrent = end;
    previousEnd?.();
    for (const { request, self } of Array.from(this.pending.values()))
      if (!self) subscriber(request);
    for (const wake of Array.from(this.ownerWaiters)) wake();
    for (const listener of Array.from(this.ownerSubscribedListeners))
      listener();
    return () => {
      if (this.subscriber !== subscriber) return;
      this.subscriber = null;
      this.subscriberAnswersClaudeTerminals = false;
      this.endCurrent = null;
      this.ownerLost();
    };
  }

  close(): void {
    this.closed = true;
    this.lifetime.abort();
    if (this.subscriber) this.ownerLost();
    for (const [requestId, pending] of Array.from(this.pending)) {
      this.pending.delete(requestId);
      this.remember(requestId);
      pending.settle({
        status: 'failure',
        message: 'The agent worker is shutting down.',
      });
    }
    const end = this.endCurrent;
    this.subscriber = null;
    this.subscriberAnswersClaudeTerminals = false;
    this.endCurrent = null;
    end?.();
    for (const wake of Array.from(this.ownerWaiters)) wake();
    this.ownerSubscribedListeners.clear();
    this.ownerLostListeners.clear();
  }

  handlers(): AgentHostRequestHandlers {
    return {
      instructions: {
        'worker.agent.hostRequest.respond': ({ requestId, result }) => {
          if (this.selfCustody || this.pending.get(requestId)?.self)
            return Promise.reject(agentHostRequestNotFoundError());
          try {
            return Promise.resolve(this.respond(requestId, result));
          } catch (error) {
            return Promise.reject(
              error instanceof Error ? error : new Error(String(error)),
            );
          }
        },
      },
      streams: {
        'worker.agent.hostRequests': (params, _context, sink) => {
          if (this.selfCustody)
            return Promise.reject(agentHostSelfCustodyError());
          let stop: (() => void) | null = null;
          let stopped = false;
          const release = (): void => {
            stopped = true;
            stop?.();
          };
          const proxyFree = params.proxyFreeHelperRoutes === true;
          const approvals = params.claudeWorkerToolApprovals === true;
          const attestations = params.turnCredentialAttestations === true;
          const modelDefaults = params.modelDefaults === true;
          const anyProviderDefaults =
            modelDefaults && params.modelDefaultsAnyProvider === true;
          const terminals = params.claudeTerminalHooks === true;
          const voicePairing = params.voicePairing === true;
          const suggestions = params.promptSuggestions === true;
          const inputHistory = params.inputHistory === true;
          const commentNotices = params.commentNotices === true;
          const interfaces = params.interfaceRequests === true;
          const capabilities = params.turnCapabilities === true;
          const appTools = params.appTools === true;
          const voiceRoutes = params.voiceRoutes === true;
          const voiceCreditsUntilReset = params.voiceCreditsUntilReset === true;
          const botTools = params.botTools === true;
          const editorTools = params.editorTools === true;
          const mcpServers = params.turnMcpServers === true;
          const agentSecrets = params.agentSecrets === true;
          const codexSecrets =
            agentSecrets &&
            (params.codexSecretsRevision ?? 0) >=
              WORKER_AGENT_HOST_REQUEST_CODEX_SECRETS_REVISION;
          const codexAmbient =
            codexSecrets &&
            (params.codexSecretsRevision ?? 0) >=
              WORKER_AGENT_HOST_REQUEST_CODEX_AMBIENT_REVISION;
          const acpSecrets =
            agentSecrets &&
            (params.codexSecretsRevision ?? 0) >=
              WORKER_AGENT_HOST_REQUEST_ACP_SECRETS_REVISION;
          const secretsKnownFor = (provider: string): boolean => {
            if (provider === 'copilot')
              return acpSecrets && params.copilotTurns === true;
            return provider === 'cursor' || provider === 'opencode'
              ? acpSecrets
              : codexSecrets;
          };
          const modelGateways = params.turnModelGateways === true;
          const autoDeleteTool = params.autoDeleteTool === true;
          const visuals = params.visualRenders === true;
          const baseBranchTool = params.baseBranchTool === true;
          const delegatePayers = params.delegatePayers === true;
          const delegateItems = params.delegateItems === true;
          const botAgents = params.botAgents === true;
          const copilotTurns = params.copilotTurns === true;
          const coworkServers = mcpServers && params.coworkMcpServers === true;
          const coworkCopilot = coworkServers && params.coworkCopilot === true;
          const shellVariables = params.turnShellVariables === true;
          const openCodeSignIn = params.openCodeSignIn === true;
          const copilotSignIn = params.copilotSignIn === true;
          const unrecordedStarters = params.unrecordedStarters === true;
          const billedHelpers = params.billedHelperRoutes === true;
          const offerFlags = {
            persistent: params.persistentEffortOffers === true,
            agentSender: params.agentSenderOffers === true,
            botOrigins: params.botOriginOffers === true,
            schedule: params.scheduleOffers === true,
            billing: params.turnBilling === true,
          };
          stop = this.subscribe(
            (item) => {
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                offerNeedsFlags(item.request, offerFlags)
              ) {
                this.respond(
                  item.requestId,
                  legacyOwnerOfferAnswer(item.request, offerFlags),
                );
                return;
              }
              if (
                !proxyFree &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'helper.route.resolve'
              ) {
                this.respond(item.requestId, LEGACY_OWNER_ROUTE_REFUSAL);
                return;
              }
              if (
                !approvals &&
                !isWorkerAgentHostWithdrawal(item) &&
                CLAUDE_WORKER_APPROVAL_KINDS.has(item.request.kind)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_APPROVAL_REFUSAL);
                return;
              }
              if (
                !attestations &&
                !isWorkerAgentHostWithdrawal(item) &&
                TURN_CREDENTIAL_KINDS.has(item.request.kind)
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_TURN_CREDENTIAL_REFUSAL,
                );
                return;
              }
              if (
                !delegatePayers &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turnCredential.attest' &&
                isDelegateAttemptRef(item.request.binding.attemptRef)
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_DELEGATE_PAYER_REFUSAL,
                );
                return;
              }
              if (
                !offerFlags.billing &&
                !isWorkerAgentHostWithdrawal(item) &&
                attestNeedsTurnBilling(item.request)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_TURN_BILLING_REFUSAL);
                return;
              }
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.model.default' &&
                (!modelDefaults ||
                  (!anyProviderDefaults && item.request.anyProvider === true))
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_MODEL_DEFAULT_REFUSAL,
                );
                return;
              }
              if (
                !terminals &&
                !isWorkerAgentHostWithdrawal(item) &&
                CLAUDE_TERMINAL_KINDS.has(item.request.kind)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_TERMINAL_REFUSAL);
                return;
              }
              if (
                !voicePairing &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.voice.pairing'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_VOICE_PAIRING_REFUSAL,
                );
                return;
              }
              if (
                !suggestions &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.promptSuggestion.offer'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_PROMPT_SUGGESTION_REFUSAL,
                );
                return;
              }
              if (
                !inputHistory &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'chatTurn.mainHosted.history'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_INPUT_HISTORY_REFUSAL,
                );
                return;
              }
              if (
                !commentNotices &&
                !isWorkerAgentHostWithdrawal(item) &&
                (item.request.kind === 'owner.interface.fileCommentsChanged' ||
                  item.request.kind === 'owner.interface.planCommentsChanged')
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_COMMENT_NOTICE_REFUSAL,
                );
                return;
              }
              if (
                !interfaces &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.interface.showFiles'
              ) {
                this.respond(item.requestId, LEGACY_OWNER_INTERFACE_REFUSAL);
                return;
              }
              if (
                !capabilities &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turn.capabilities'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_TURN_CAPABILITIES_REFUSAL,
                );
                return;
              }
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.appTool.run' &&
                !(item.request.tool === 'set_base_branch'
                  ? baseBranchTool
                  : item.request.tool === 'set_work_entry_auto_delete'
                    ? appTools && autoDeleteTool
                    : isWorkerAgentEditorAppTool(item.request.tool)
                      ? editorTools
                      : appTools)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_APP_TOOLS_REFUSAL);
                return;
              }
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'helper.route.resolve' &&
                item.request.voice !== undefined &&
                (!voiceRoutes ||
                  (!voiceCreditsUntilReset &&
                    item.request.voice.chatCredits?.untilReset === true))
              ) {
                this.respond(item.requestId, LEGACY_OWNER_VOICE_ROUTE_REFUSAL);
                return;
              }
              if (
                !billedHelpers &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'helper.route.resolve' &&
                item.request.leaseBilledRoute
              ) {
                const { leaseBilledRoute: _lease, ...known } = item.request;
                void _lease;
                if (sink.emit({ ...item, request: known }) === null) release();
                return;
              }
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turn.capabilities' &&
                item.request.mcp?.cowork &&
                !(item.request.mcp.cowork.harness === 'copilot'
                  ? coworkCopilot
                  : coworkServers)
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_TURN_MCP_SERVERS_REFUSAL,
                );
                return;
              }
              if (!mcpServers && !isWorkerAgentHostWithdrawal(item)) {
                const { request } = item;
                if (request.kind === 'owner.turn.mcpServers.release') {
                  this.respond(
                    item.requestId,
                    LEGACY_OWNER_TURN_MCP_SERVERS_REFUSAL,
                  );
                  return;
                }
                if (request.kind === 'owner.turn.capabilities' && request.mcp) {
                  const { mcp: _mcp, ...known } = request;
                  void _mcp;
                  if (sink.emit({ ...item, request: known }) === null)
                    release();
                  return;
                }
              }
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.agentSecrets' &&
                (!agentSecrets ||
                  (item.request.call.op === 'ambient.codex' && !codexAmbient) ||
                  ('provider' in item.request.call &&
                    item.request.call.provider !== undefined &&
                    !secretsKnownFor(item.request.call.provider)))
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_AGENT_SECRETS_REFUSAL,
                );
                return;
              }
              if (
                !botTools &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.botTool.run'
              ) {
                this.respond(item.requestId, LEGACY_OWNER_BOT_TOOLS_REFUSAL);
                return;
              }
              if (
                !delegateItems &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.delegate.agentItems'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_DELEGATE_ITEMS_REFUSAL,
                );
                return;
              }
              if (
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.botTool.run' &&
                !namesFirstBotAgents(item.request.harness) &&
                !(item.request.harness === 'copilot' ? copilotTurns : botAgents)
              ) {
                this.respond(item.requestId, LEGACY_OWNER_BOT_AGENTS_REFUSAL);
                return;
              }
              if (
                !botAgents &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turnCredential.attest' &&
                item.request.binding.provider === 'opencode'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_OPENCODE_CREDENTIAL_REFUSAL,
                );
                return;
              }
              if (
                !modelGateways &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turn.modelGateway'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_TURN_MODEL_GATEWAY_REFUSAL,
                );
                return;
              }
              if (
                !visuals &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.visual.render'
              ) {
                this.respond(item.requestId, LEGACY_OWNER_VISUALS_REFUSAL);
                return;
              }
              if (
                !shellVariables &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.turn.shellVariables'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_SHELL_VARIABLES_REFUSAL,
                );
                return;
              }
              if (
                !openCodeSignIn &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.openCode.signIn'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_OPENCODE_SIGN_IN_REFUSAL,
                );
                return;
              }
              if (
                !copilotSignIn &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.copilot.signIn'
              ) {
                this.respond(
                  item.requestId,
                  LEGACY_OWNER_COPILOT_SIGN_IN_REFUSAL,
                );
                return;
              }
              if (
                !params.cursorFeedback &&
                !isWorkerAgentHostWithdrawal(item) &&
                item.request.kind === 'owner.cursor.feedback'
              ) {
                this.respond(item.requestId, {
                  status: 'failure',
                  message: 'Update the app to check Cursor sign-in.',
                });
                return;
              }
              const sent =
                inputHistory || isWorkerAgentHostWithdrawal(item)
                  ? item
                  : withoutSteeredInput(item);
              const known =
                unrecordedStarters || isWorkerAgentHostWithdrawal(sent)
                  ? sent
                  : withoutUnrecordedStarter(sent);
              if (sink.emit(known) === null) release();
            },
            () => {
              release();
              sink.end('completed');
            },
            {
              claudeTerminals: terminals,
              anyProviderDefaults,
              turnBilling: offerFlags.billing,
              codexSecrets,
              codexAmbient,
              acpSecrets,
              copilotTurns,
              coworkCopilot,
              copilotSignIn,
              delegateItems,
              baseBranchTool,
            },
          );
          if (stopped) stop();
          return Promise.resolve(release);
        },
      },
    };
  }

  private waitForOwner(signal: AbortSignal): Promise<void> {
    if (this.subscriber) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = (): void => {
        clearTimeout(timer);
        signal.removeEventListener('abort', aborted);
        this.ownerWaiters.delete(wake);
      };
      const wake = (): void => {
        done();
        resolve();
      };
      const aborted = (): void => {
        done();
        reject(
          signal.reason instanceof Error
            ? signal.reason
            : new Error('The agent host request was withdrawn.'),
        );
      };
      const timer = setTimeout(() => {
        done();
        reject(agentHostOwnerUnavailableError());
      }, this.ownerWaitMs);
      timer.unref?.();
      this.ownerWaiters.add(wake);
      signal.addEventListener('abort', aborted, { once: true });
    });
  }

  private remember(requestId: string): string {
    const settledAt = new Date().toISOString();
    this.settled.delete(requestId);
    this.settled.set(requestId, settledAt);
    for (const key of Array.from(this.settled.keys())) {
      if (this.settled.size <= SETTLED_MEMORY) break;
      this.settled.delete(key);
    }
    return settledAt;
  }
}
