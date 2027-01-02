import { randomUUID } from 'node:crypto';
import { CanopyOperationError } from '@canopy/core-runtime';
import type { CoreChatTurnRuns } from '@canopy/core-runtime/node/agent/turns';
import {
  assertChatPairingAuthorized,
  CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE,
  ChatSendAuthorizationRevokedError,
  confirmChatPairing,
  type ChatPairingCheck,
} from '@canopy/core-runtime/node/chat/queue/chat-dispatch-authorization';
import {
  returnedPlace,
  type ChatQueueServiceDependencies,
} from '@canopy/core-runtime/node/chat/queue/chat-queue-service';
import {
  classifyTurnSource,
  isInputLedger,
  observeInputDelivery,
  type InputLedger,
  type InputRow,
} from '@canopy/core-runtime/node/chat/state/services/chat-input-delivery-state';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import {
  CoreChatTurnLaunchIntentSchema,
  MainHostedSteeredInputSchema,
  type MainHostedSteeredInput,
  sameChatTurnBillingChoice,
  WORKER_AGENT_APPROVAL_MODES,
  WorkerAgentTurnSteerParamsSchema,
  WorkerAgentTurnSteerResultSchema,
  type WorkerAgentTurnSteerResult,
} from '@canopy/protocol/canopy-core';
import {
  CHAT_STEER_PAYER_MISMATCH,
  CHAT_STEER_SETTINGS_CHANGE,
  chatInputRefusal,
  type ChatSteeringCapabilities,
  type ChatSteerNotice,
} from '@canopy/protocol/remote-control/shell/input-delivery';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { stableStringify } from '@canopy/protocol/plans';
import { parseLiveShareQuoteMarker } from '@canopy/protocol/untrusted-quote';
import {
  hostAttachmentPrompt,
  hostAttachmentsOf,
} from './chat-host-attachments';
import type { DaemonChatFileRoots } from './chat-host-file-roots';
import {
  deliverableInstructions,
  instructedPrompt,
  readDeliverableInstructions,
  remainingInstructions,
} from './chat-host-pending-instructions';
import {
  ChatTurnLaunchAttemptsView,
  type ChatTurnLaunchAttemptRecord,
} from './chat-host-ports';
import {
  resolveLaunchPolicyOwners,
  type DaemonChatTurnAttemptKey,
  type DaemonChatTurnAttempts,
} from './chat-turn-launch';
import { isWorkflowAssistantProject } from './chat-host-workflow-scopes';
import { steerClaimStop } from './chat-turn-claim-state';
import {
  oldRowJoinsTurn,
  oldRowRefusal,
  savedByOldApp,
} from './chat-queued-row-intent';
import { queuedMainReason, queuedPlanMode } from './chat-turn-dispatch-match';
import type { DaemonBotRunningTurn } from './bots-admission';
import { requeueAtHead } from './chat-host-requeue';
import { spokenPrompt, turnLoadsMoreTools } from './chat-turn-launch-builder';
import { DAEMON_WORKER_STEER_PUBLISHED } from './chat-turn-frame-writer';
import {
  pairingAdmits,
  type RemotePairingStatus,
} from './chat-turn-remote-pairing';

type SteerQueued = NonNullable<ChatQueueServiceDependencies['steerQueued']>;
type SteerTurns = Pick<CoreChatTurnRuns, 'steer' | 'steeringOf'>;
type SteerAnswer =
  | WorkerAgentTurnSteerResult
  | 'gone'
  | { readonly kind: 'unknown'; readonly failure?: undefined };

interface ApprovalScope {
  readonly workspaceId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonChatSteerOptions {
  readonly getRepository: () => ChatStateV2Repository | undefined;
  readonly getTurns: () => SteerTurns | undefined;
  readonly attempts: Pick<
    DaemonChatTurnAttempts,
    'running' | 'mainHosted' | 'ownerAtSend' | 'steerOwnerRevision'
  > &
    Partial<
      Pick<
        DaemonChatTurnAttempts,
        'stopRevoked' | 'followUpModel' | 'runKeepsPayer' | 'runKeepsOwner'
      >
    >;
  readonly fileRoots?: DaemonChatFileRoots;
  readonly now?: () => number;
  readonly onError?: (error: unknown, context: string) => void;
  readonly workerSteering?: boolean;
  readonly noteLiveRemoteRow?: (queueId: string) => void;
  readonly wakeQueue?: (
    chat: {
      readonly scope: {
        readonly projectId: string;
        readonly worktreeId: string;
      };
      readonly chatId: string;
    },
    drain: boolean,
  ) => void | Promise<void>;
  readonly liveApprovalMode?: (turnRunId: string) => string | undefined;
  readonly billedRun?: (turnRunId: string) => boolean;
  readonly admitsBotSteer?: (
    request: Parameters<SteerQueued>[0],
    running: DaemonBotRunningTurn,
  ) => Promise<boolean>;
  readonly approvalRevision?: (scope: ApprovalScope) => number | null;
  readonly approvalDefault?: (
    scope: ApprovalScope,
  ) => Promise<string | undefined>;
}

const EMPTY_LEDGER: InputLedger = { version: 1, epoch: 0, rows: [] };
const PROMPT_FIELDS = (
  'activePlan hiddenContext agentSent agentSendSetup ' +
  'queuedPlanImplementation'
).split(' ');
const delegateSender = (request: Record<string, unknown>): boolean =>
  request.managedDelegationDeliveryId !== undefined &&
  request.managedDelegationDeliveryId === request.userMessageId &&
  Reflect.get(Object(request.agentSent), 'kind') === 'managed_delegate';
export const needsPreparedPrompt = (
  request: Record<string, unknown>,
): boolean =>
  PROMPT_FIELDS.some(
    (field) =>
      !(field === 'agentSent' && delegateSender(request)) &&
      [request[field]].flat().some((v) => v != null),
  ) || parseLiveShareQuoteMarker(String(request.text)) !== null;
interface ChatHarness {
  readonly providerType?: string;
  readonly executionHarness?: string;
}

function turnSettings(
  attempt: ChatTurnLaunchAttemptRecord | undefined,
  chat: ChatHarness,
  ownerModel?: string,
): string | undefined {
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(attempt?.intent);
  if (!intent.success) return undefined;
  const { cwdRootId, model, mode, capabilities, harness, claudeLogin } =
    intent.data;
  return JSON.stringify([
    cwdRootId,
    claudeLogin === 'shell',
    ownerModel ?? model.selectedModelId,
    model.thinkingLevel,
    model.speed,
    model.contextWindow,
    mode?.planMode ?? false,
    mode?.codexProposalMode ?? 'optional',
    capabilities?.deferredToolsAllowed ?? true,
    harness?.providerType ?? chat.providerType ?? null,
    harness?.executionHarness ??
      chat.executionHarness ??
      harness?.providerType ??
      chat.providerType ??
      null,
  ]);
}
function gainsMoreTools(
  projectId: string,
  chat: unknown,
  message: boolean | null | undefined,
  running: ChatTurnLaunchAttemptRecord | undefined,
  runsInApp: boolean,
): boolean {
  if (isBotProjectId(projectId)) return false;
  const intent = CoreChatTurnLaunchIntentSchema.safeParse(running?.intent).data;
  const loads = intent?.capabilities?.deferredToolsAllowed;
  if (intent && (runsInApp ? loads === false : loads !== true)) return false;
  return !turnLoadsMoreTools(
    { capabilities: { deferredToolsAllowed: message !== false } },
    chat,
  );
}

function sharesBilling(
  followUp: ChatTurnLaunchAttemptRecord | undefined,
  running: ChatTurnLaunchAttemptRecord | undefined,
  billed: boolean | undefined,
): boolean {
  const [wanted, runs] = [followUp, running].map((attempt) => {
    const billing = CoreChatTurnLaunchIntentSchema.safeParse(attempt?.intent)
      .data?.billing;
    return billing?.from === 'composer' ? billing : undefined;
  });
  if (!wanted || !runs) {
    if (billed === undefined) return wanted === runs;
    return (
      !billed &&
      (!wanted ||
        wanted.displayed === 'subscription' ||
        (wanted.displayed === 'pending' && wanted.choice.kind !== 'ai_credits'))
    );
  }
  return (
    wanted.displayed === runs.displayed &&
    sameChatTurnBillingChoice(wanted.choice, runs.choice)
  );
}
type FollowUpTab = { readonly executionContext?: string } | undefined;

async function followUpNamed(
  attempts: Pick<DaemonChatTurnAttempts, 'followUpModel'>,
  scope: DaemonChatTurnAttemptKey['scope'],
  attempt: ChatTurnLaunchAttemptRecord | undefined,
  tab: FollowUpTab,
): Promise<
  (
    now: ChatTurnLaunchAttemptRecord | undefined,
    chat: FollowUpTab,
  ) => string | undefined
> {
  const readFrom = (
    record: ChatTurnLaunchAttemptRecord | undefined,
    chat: FollowUpTab,
  ): Parameters<NonNullable<typeof attempts.followUpModel>>[0] | undefined => {
    const model = CoreChatTurnLaunchIntentSchema.safeParse(record?.intent).data
      ?.model.selectedModelId;
    return model
      ? {
          scope,
          executionContext: chat?.executionContext,
          sentOwner: record?.sentOwner,
          model,
        }
      : undefined;
  };
  const asked = readFrom(attempt, tab);
  const model =
    asked && (await attempts.followUpModel?.(asked).catch(() => undefined));
  return (now, chat) =>
    stableStringify(readFrom(now, chat) ?? null) ===
    stableStringify(asked ?? null)
      ? model
      : undefined;
}

function joinsTurn(
  followUp: ChatTurnLaunchAttemptRecord | undefined,
  running: ChatTurnLaunchAttemptRecord | undefined,
  chat: ChatHarness,
  ownerModel: string | undefined,
): boolean {
  const wanted = turnSettings(followUp, chat, ownerModel);
  return (
    wanted !== undefined &&
    running?.state === 'accepted' &&
    wanted === turnSettings(running, chat)
  );
}
function spokenAs(
  request: { readonly inputMode?: string },
  attempt: ChatTurnLaunchAttemptRecord | undefined,
  saved: { readonly inputMode?: string } | undefined,
): 'marked' | 'dictated' | undefined {
  const edited = request.inputMode ?? saved?.inputMode;
  if (edited !== undefined) return edited === 'voice' ? 'marked' : undefined;
  return attempt?.intent?.inputMode === 'voice' ? 'dictated' : undefined;
}
const savedMessage = (
  state: Pick<
    Awaited<ReturnType<ChatStateV2Repository['getState']>>,
    'tabsFile'
  >,
  chatId: string,
  messageId: string,
): SavedMessage | undefined =>
  state.tabsFile.tabs
    .find(({ id }) => id === chatId)
    ?.messages.find(({ id }) => id === messageId);
type SavedMessage = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['tabsFile']['tabs'][number]['messages'][number];
type WorkerAgentApprovalMode = (typeof WORKER_AGENT_APPROVAL_MODES)[number];
const approvalRank = (mode: string | undefined): number =>
  WORKER_AGENT_APPROVAL_MODES.findIndex((known) => known === mode);
const storedMode = (
  attempt: ChatTurnLaunchAttemptRecord | undefined,
): WorkerAgentApprovalMode | undefined =>
  CoreChatTurnLaunchIntentSchema.safeParse(attempt?.intent).data?.approval.mode;

const approvalLimit = (
  own: string | undefined,
  chatMode: string | undefined,
): WorkerAgentApprovalMode =>
  WORKER_AGENT_APPROVAL_MODES.find(
    (_mode, rank) =>
      rank === Math.min(approvalRank(own), approvalRank(chatMode)),
  ) ?? WORKER_AGENT_APPROVAL_MODES[0];

const looserMode = (
  launched: string | undefined,
  saved: string | undefined,
): string | undefined =>
  launched !== undefined && approvalRank(saved) > approvalRank(launched)
    ? saved
    : launched;

function approvalJoins(
  running: string | undefined,
  limit: WorkerAgentApprovalMode,
): boolean {
  const rank = approvalRank(running);
  return rank >= 0 && rank <= approvalRank(limit);
}

const LIVE_STATUSES: ReadonlySet<string> = new Set([
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

const PUT_BACK_RETRY_MS = 500;

const UNAVAILABLE = 'Steering is unavailable for the current session';
const NO_LONGER_AVAILABLE =
  'The queued input was no longer available to steer.';
export const STEER_REFUSED = chatInputRefusal('not-steerable').summary;

function steerNotice({
  message,
  reason,
}: ChatSteerNotice): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    details: { reason },
    retry: { kind: 'never' },
  });
}

const CHAT_SETTINGS_FIELDS = (
  'model providerType planMode thinkingLevel modelConfig pluginSelections ' +
  'deferredToolsAllowed interfaceMode subscriptionBillingOverride ' +
  'aiCreditsRouted aiCreditsRouting executionHarness selectedRepoId ' +
  'globalInstructionsSnapshot disabledGlobalPluginSelections ' +
  'codexFastModeEnabled proposalMode'
).split(' ');
const chatSettings = (tab: object): string =>
  JSON.stringify(
    CHAT_SETTINGS_FIELDS.map(
      (field): unknown => Reflect.get(tab, field) ?? null,
    ),
  );

type Pairing = 'stands' | 'ended' | 'unread';

function pairingNow(check: ChatPairingCheck | undefined): Pairing {
  try {
    return check?.() === false ? 'ended' : 'stands';
  } catch {
    return 'unread';
  }
}

async function confirmPairing(
  check: ChatPairingCheck | undefined,
): Promise<Pairing> {
  try {
    await check?.confirm?.();
  } catch {
    return 'unread';
  }
  return pairingNow(check);
}

const latestPairing = (
  confirmed: Pairing,
  check: ChatPairingCheck | undefined,
): Pairing => (confirmed === 'stands' ? pairingNow(check) : confirmed);

function steerRefused(message: string): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'failed_precondition',
    message,
    retry: { kind: 'never' },
  });
}

const steeringUnavailable = (): CanopyOperationError =>
  steerRefused(UNAVAILABLE);

function settled(
  ledger: InputLedger,
  rowId: string,
  attemptId: string,
  answer: SteerAnswer,
  caps: ChatSteeringCapabilities,
  now: number,
  revokedReason?: string,
): InputLedger {
  if (answer !== 'gone' && answer.kind !== 'rejected')
    return observeInputDelivery(
      ledger,
      {
        type: 'canopy_input_delivery',
        provider: caps.provider,
        generation: caps.generation,
        attemptId,
        phase: answer.kind === 'accepted' ? 'accepted' : 'unknown',
        ...(answer.kind === 'accepted' &&
          answer.providerTurnId && { providerTurnId: answer.providerTurnId }),
        ...(answer.kind === 'unknown' &&
          answer.failure && { failure: answer.failure }),
      },
      now,
      caps.generation,
    );
  return {
    ...ledger,
    rows: ledger.rows.map((row) =>
      row.id === rowId &&
      row.currentAttemptId === attemptId &&
      (row.state === 'sending' ||
        row.state === 'pending' ||
        (revokedReason !== undefined && row.state === 'uncertain'))
        ? {
            ...row,
            revision: row.revision + 1,
            state: 'cancelled',
            reason:
              answer === 'gone'
                ? (revokedReason ?? NO_LONGER_AVAILABLE)
                : answer.reason,
          }
        : row,
    ),
  };
}

function steeredInput(
  request: Parameters<SteerQueued>[0],
  submitted: string,
): MainHostedSteeredInput | undefined {
  const shown = {
    ...(request.text !== submitted && { text: request.text }),
    planMode: request.planMode ?? false,
    initiationSource: request.initiationSource ?? 'user',
    turnSource: classifyTurnSource(request),
    ...(request.managedDelegationDeliveryId !== undefined && {
      managedDelegationDeliveryId: request.managedDelegationDeliveryId,
    }),
  };
  const { fileReferences, internalRow } = request;
  return (
    MainHostedSteeredInputSchema.safeParse({
      ...shown,
      ...(fileReferences && { fileReferences }),
      ...(internalRow && { internalRow }),
    }).data ?? MainHostedSteeredInputSchema.safeParse(shown).data
  );
}

type ChatState = Awaited<ReturnType<ChatStateV2Repository['getState']>>;
type ChatMutation = Parameters<ChatStateV2Repository['transact']>[1][number];
const insertedAt = <T>(list: readonly T[], index: number, item: T): T[] => [
  ...list.slice(0, index),
  item,
  ...list.slice(index),
];
type UndoClaim = (
  current: ChatState,
  epoch: number,
  view: ChatTurnLaunchAttemptsView | undefined,
  queueId: string | undefined,
) => ChatMutation[] | undefined;

function claimUndo(claim: {
  readonly chatId: string;
  readonly rowId: string;
  readonly attemptId: string;
  readonly takenQueueId: string | undefined;
  readonly runtime: ChatState['runtimeByChatId'][string] | undefined;
  readonly previous: InputRow | undefined;
  readonly bound: ChatTurnLaunchAttemptRecord | undefined;
}): UndoClaim {
  const { chatId, rowId, attemptId, takenQueueId, previous, bound } = claim;
  const before = claim.runtime?.queuedMessageIds ?? [];
  const taken = claim.runtime?.queuedMessages?.find(
    ({ id }) => id === takenQueueId,
  );
  return (current, epoch, view, queueId) => {
    const ledger = current.tabsFile.tabs.find(
      ({ id }) => id === chatId,
    )?.inputDelivery;
    const runtime = current.runtimeByChatId[chatId];
    const row = isInputLedger(ledger)
      ? ledger.rows.find(({ id }) => id === rowId)
      : undefined;
    const attempt = bound && view?.find(bound.attemptRef);
    if (
      !isInputLedger(ledger) ||
      ledger.epoch !== epoch ||
      row?.currentAttemptId !== attemptId ||
      (row.state !== 'sending' &&
        (row.state !== 'uncertain' ||
          row.dismissedAt !== undefined ||
          row.ordinaryContinuation !== undefined)) ||
      !runtime ||
      !taken ||
      queueId === undefined ||
      !before.includes(taken.id) ||
      runtime.queuedMessageIds.includes(taken.id) ||
      (bound &&
        (attempt?.state !== 'stopped' ||
          attempt.stopRequestId !== steerClaimStop(attemptId) ||
          view?.forMessage(chatId, rowId) !== attempt))
    )
      return undefined;
    if (bound) view?.put({ ...bound, queueEntryId: queueId });
    const rows = runtime.queuedMessages ?? [];
    const placeIn = (ids: readonly string[]): number =>
      returnedPlace(before, taken.id, ids);
    return [
      {
        type: 'tab.metadata_patched',
        tabId: chatId,
        patch: {
          inputDelivery: {
            ...ledger,
            rows: ledger.rows.flatMap((candidate) =>
              candidate !== row
                ? [candidate]
                : previous
                  ? [{ ...previous, revision: row.revision + 1 }]
                  : [],
            ),
          },
        },
      },
      {
        type: 'runtime.patched',
        chatId,
        runtime: {
          ...runtime,
          ...(!LIVE_STATUSES.has(runtime.status) && {
            status: 'queued' as const,
          }),
          queuedMessageIds: insertedAt(
            runtime.queuedMessageIds,
            placeIn(runtime.queuedMessageIds),
            queueId,
          ),
          queuedMessages: insertedAt(rows, placeIn(rows.map(({ id }) => id)), {
            ...taken,
            id: queueId,
          }),
        },
      },
    ];
  };
}

export function steerRow(ledger: unknown, id: string): InputRow | undefined {
  return isInputLedger(ledger)
    ? ledger.rows.find(
        (row) =>
          row.id === id &&
          row.attempts.some(({ queueId }) => queueId !== undefined),
      )
    : undefined;
}

export function createDaemonChatSteer(
  options: DaemonChatSteerOptions,
): SteerQueued {
  const now = options.now ?? Date.now;
  return async (
    request,
    _queuedIds,
    receipt,
    claimed,
    origin,
    _fallback,
    pairing,
    takenQueueId,
    typed,
  ) => {
    const { actor, row: sender, held } = pairing;
    const canCommit =
      actor && sender ? (): boolean => actor() && sender() : (actor ?? sender);
    assertChatPairingAuthorized(canCommit);
    const repository = options.getRepository();
    const turns = options.getTurns();
    const chatId = request.chatId;
    const scope = {
      projectId: request.projectId,
      worktreeId: request.worktreeId,
    };
    const run =
      repository && turns
        ? (await options.attempts.running(scope))
            .filter(
              (candidate) =>
                candidate.chatId === chatId && !candidate.unconfirmed,
            )
            .pop()
        : undefined;
    const owner = run && options.attempts.mainHosted?.controls(run.turnRunId);
    if (run && !owner && options.attempts.mainHosted?.holdsRun(run.turnRunId))
      throw steeringUnavailable();
    let workflowPlugins: string | undefined;
    if (owner) {
      if (isWorkflowAssistantProject(scope.projectId)) {
        const state = await repository?.getState(scope, { chatIds: [chatId] });
        const tab = state?.tabsFile.tabs.find(({ id }) => id === chatId);
        if (!tab) throw steeringUnavailable();
        workflowPlugins = stableStringify(tab.pluginSelections ?? null);
      }
      const refreshed = await owner
        .refresh(workflowPlugins !== undefined)
        .catch(() => {
          throw steeringUnavailable();
        });
      if (
        workflowPlugins !== undefined &&
        refreshed.steerBlockedReason === 'settings_change'
      )
        throw steerNotice(CHAT_STEER_SETTINGS_CHANGE);
    }
    if (
      run &&
      !owner &&
      !(options.workerSteering ?? DAEMON_WORKER_STEER_PUBLISHED)
    )
      throw steeringUnavailable();
    if (typed && !typed.stillAdmitted()) throw steeringUnavailable();
    const caps = run && turns?.steeringOf(run.turnRunId);
    if (!repository || !turns || !run || !caps) throw steeringUnavailable();
    const delegated =
      typed === null &&
      request.managedDelegationDeliveryId === request.userMessageId;
    const policy = {
      workspaceId: request.projectId,
      worktreeId: request.worktreeId,
      chatId,
    };
    const policyRevision = options.approvalRevision?.(policy);
    const workspaceMode = delegated
      ? undefined
      : await options.approvalDefault?.(policy).catch(() => undefined);
    const files = hostAttachmentsOf(request);
    if (
      !caps.steer ||
      caps.steerBlockedReason !== undefined ||
      (files &&
        (!options.fileRoots || isWorkflowAssistantProject(scope.projectId))) ||
      needsPreparedPrompt({ ...request })
    )
      throw Object.assign(new Error(UNAVAILABLE), { fallback: 'ordinary' });
    const launches = new ChatTurnLaunchAttemptsView(
      await repository.getTurnLaunchAttempts(scope),
      0,
    );
    const botAdmits = async (): Promise<boolean> =>
      owner !== undefined ||
      !isBotProjectId(scope.projectId) ||
      (runningMessageId !== undefined &&
        (await options.admitsBotSteer?.(request, {
          messageId: runningMessageId,
          provider: caps.provider,
        })) === true);
    const stored = await repository.getState(scope, {
      chatIds: [chatId],
      messageAnchor: { messageId: request.userMessageId },
    });
    const running = launches.find(run.attemptRef);
    const runningMessageId =
      running?.messageId ??
      stored.runtimeByChatId[chatId]?.activeTurn?.userMessageId;
    const spoken = spokenAs(
      request,
      launches.forMessage(chatId, request.userMessageId),
      savedMessage(stored, chatId, request.userMessageId),
    );
    const written =
      files && options.fileRoots
        ? await hostAttachmentPrompt(
            options.fileRoots,
            scope,
            { ...files, text: request.text },
            {
              cwdRootId: CoreChatTurnLaunchIntentSchema.safeParse(
                running?.intent,
              ).data?.cwdRootId,
              requireFiles: true,
            },
          )
        : request.text;
    const prompt = spoken ? spokenPrompt(written) : written;
    const { pendingSystemInstructions: named, ...bare } = request;
    const instructionIds = named?.map(({ id }) => id);
    const instructions = await readDeliverableInstructions(
      repository,
      { scope, chatId, messageId: request.userMessageId },
      instructionIds,
    );
    const text = instructedPrompt(instructions, prompt);
    const payload = {
      ...bare,
      ...(spoken === 'marked' && { inputMode: 'voice' as const }),
      ...(instructions.length > 0 && {
        pendingSystemInstructions: instructions,
      }),
    };
    const attemptId = randomUUID();
    let target = owner?.target();
    if (!owner && running?.claim) {
      const session = running.providerSession;
      if (
        running.claim.turnRunId !== run.turnRunId ||
        session?.provider !== caps.provider
      )
        throw steeringUnavailable();
      target = { sessionId: session.id };
    }
    const steer = {
      attemptId,
      userMessageId: request.userMessageId,
      text,
      expected: { generation: caps.generation, ...(target && { target }) },
    };
    const checked = WorkerAgentTurnSteerParamsSchema.safeParse({
      ...steer,
      turnRunId: run.turnRunId,
    });
    if (!checked.success) throw steeringUnavailable();
    const keepsPayer = async (): Promise<boolean> =>
      owner !== undefined ||
      !options.attempts.runKeepsPayer ||
      options.attempts
        .runKeepsPayer({ scope, chatId, turnRunId: run.turnRunId })
        .catch(() => false);
    const keepsOwner = async (): Promise<boolean> =>
      owner !== undefined ||
      !options.attempts.runKeepsOwner ||
      options.attempts
        .runKeepsOwner({ scope, chatId, turnRunId: run.turnRunId })
        .catch(() => false);
    if (!(await keepsPayer()) || !(await keepsOwner()))
      throw steeringUnavailable();
    const createdAt = now();
    const rowId = request.userMessageId;
    let epoch = 0;
    let storedRunMode: string | undefined;
    let limit: WorkerAgentApprovalMode = WORKER_AGENT_APPROVAL_MODES[0];
    const approvalStands = (): boolean =>
      delegated ||
      (options.approvalRevision?.(policy) === policyRevision &&
        approvalJoins(
          owner || !options.liveApprovalMode
            ? storedRunMode
            : options.liveApprovalMode(run.turnRunId),
          limit,
        ));
    let undoClaim: UndoClaim | undefined;
    const followUpModel =
      typed && !owner
        ? await followUpNamed(
            options.attempts,
            scope,
            launches.forMessage(chatId, rowId),
            stored.tabsFile.tabs.find(({ id }) => id === chatId),
          )
        : undefined;
    const { ownerAtSend, steerOwnerRevision } = options.attempts;
    const revision = async (): Promise<string | undefined> => {
      try {
        return await steerOwnerRevision?.(scope.projectId);
      } catch (error) {
        options.onError?.(error, 'chat-host-steer:owner-revision');
        return undefined;
      }
    };
    const before = ownerAtSend && (await revision());
    if (
      ownerAtSend &&
      (
        await ownerAtSend(scope.projectId, { scope, chatId }).catch(
          () => undefined,
        )
      )?.kind !== 'personal'
    )
      throw Object.assign(new Error(UNAVAILABLE), { fallback: 'ordinary' });
    const requirePersonalWorkspace = async (): Promise<void> => {
      if (before === undefined || before !== (await revision()))
        throw Object.assign(new Error(UNAVAILABLE), { fallback: 'ordinary' });
    };
    let settingsAtClaim = '';
    let remote: ChatTurnLaunchAttemptRecord | undefined;
    if (!(await botAdmits())) throw steeringUnavailable();
    const claim = repository.transactWith(
      scope,
      async (current, _revision, transaction) => {
        const tab = current.tabsFile.tabs.find(
          (candidate) => candidate.id === chatId && candidate.kind !== 'file',
        );
        if (!tab || tab.kind === 'file') throw steeringUnavailable();
        if (
          workflowPlugins !== undefined &&
          workflowPlugins !== stableStringify(tab.pluginSelections ?? null)
        )
          throw steerNotice(CHAT_STEER_SETTINGS_CHANGE);
        const stored = tab.inputDelivery;
        if (stored !== undefined && !isInputLedger(stored))
          throw new Error('Unsupported message history version');
        const ledger = stored ?? EMPTY_LEDGER;
        const previous = ledger.rows.find(({ id }) => id === rowId);
        if (previous && previous.state !== 'queued')
          throw new Error('This message already has a delivery attempt');
        epoch = ledger.epoch;
        settingsAtClaim = chatSettings(tab);
        if (
          stableStringify(
            deliverableInstructions(tab, rowId, instructionIds),
          ) !== stableStringify(instructions)
        )
          throw steeringUnavailable();
        const record = transaction.turnLaunchAttempts?.forMessage(
          chatId,
          rowId,
        );
        const bound =
          record?.queueEntryId === takenQueueId ? record : undefined;
        if (ownerAtSend) {
          if (
            bound?.sentOwner?.kind !== 'personal' ||
            resolveLaunchPolicyOwners(
              scope.projectId,
              tab,
              true,
              true,
              bound.sentOwner,
            ).some((owner) => owner === null || owner?.kind === 'organization')
          )
            throw Object.assign(new Error(UNAVAILABLE), {
              fallback: 'ordinary',
            });
          await requirePersonalWorkspace();
        }
        if (bound && bound.state !== 'admitted' && bound.state !== 'parked')
          throw new Error('This message already has a delivery attempt');
        const savedPrompt = savedMessage(current, chatId, rowId);
        if (spokenAs(request, record, savedPrompt) !== spoken)
          throw steeringUnavailable();
        const savedRow = current.runtimeByChatId[chatId]?.queuedMessages?.find(
          ({ id, request: sent }) =>
            id === takenQueueId && sent.userMessageId === rowId,
        )?.request;
        const runningRecord = transaction.turnLaunchAttempts?.find(
          run.attemptRef,
        );
        const waited = savedRow ?? request;
        if (savedByOldApp(waited)) {
          if (!bound && !savedRow) throw steeringUnavailable();
          const refusal = oldRowRefusal(waited, tab, scope);
          if (refusal) throw steerRefused(refusal);
          if (
            !oldRowJoinsTurn(waited, tab, {
              intent: CoreChatTurnLaunchIntentSchema.safeParse(
                runningRecord?.intent,
              ).data,
              provider: caps.provider,
              runsInApp: owner !== undefined,
              billed: owner ? undefined : options.billedRun?.(run.turnRunId),
            })
          )
            throw steerNotice(CHAT_STEER_SETTINGS_CHANGE);
        }
        const fromRemote =
          request.remoteInput === true ||
          savedRow?.remoteInput === true ||
          savedPrompt?.remoteInput === true ||
          bound?.remoteBridge !== undefined;
        if (fromRemote && !bound?.remoteBridge && !sender)
          throw steeringUnavailable();
        remote = bound?.remoteBridge ? bound : undefined;
        if (!owner && bound && options.attempts.mainHosted?.offersServed) {
          const parsed = CoreChatTurnLaunchIntentSchema.safeParse(bound.intent);
          const reason = parsed.success
            ? queuedMainReason(
                scope,
                tab,
                parsed.data,
                transaction.turnLaunchAttempts,
                bound,
                savedRow?.asyncQuestionId !== undefined,
              )
            : undefined;
          if (
            bound.queuedBehindHost ||
            (parsed.success && queuedPlanMode(parsed.data, tab)) ||
            (reason !== undefined &&
              reason !== 'tools' &&
              reason !== 'environment')
          )
            throw steeringUnavailable();
        }
        if (
          !delegated &&
          gainsMoreTools(
            scope.projectId,
            tab,
            CoreChatTurnLaunchIntentSchema.safeParse(bound?.intent).data
              ?.capabilities?.deferredToolsAllowed ??
              request.deferredToolsAllowed,
            runningRecord,
            owner !== undefined,
          )
        )
          throw steerNotice(CHAT_STEER_SETTINGS_CHANGE);
        if (
          typed &&
          !joinsTurn(bound, runningRecord, tab, followUpModel?.(bound, tab))
        )
          throw steeringUnavailable();
        if (
          (typed || !owner) &&
          !sharesBilling(
            bound,
            runningRecord,
            owner ? undefined : options.billedRun?.(run.turnRunId),
          )
        )
          throw steeringUnavailable();
        storedRunMode = looserMode(storedMode(runningRecord), tab.approvalMode);
        limit = approvalLimit(
          spoken === 'marked' ||
            savedPrompt?.inputMode === 'voice' ||
            bound?.voiceHandoff === true
            ? WORKER_AGENT_APPROVAL_MODES[0]
            : (storedMode(bound) ?? request.approvalMode),
          tab.approvalMode ?? workspaceMode,
        );
        if (!approvalStands()) throw steeringUnavailable();
        if (bound) {
          const { claim: _unlaunched, ...unclaimed } = bound;
          void _unlaunched;
          transaction.turnLaunchAttempts?.put({
            ...unclaimed,
            state: 'stopped',
            reason: 'stopped_before_handoff',
            stopRequestId: steerClaimStop(attemptId),
          });
        }
        const runtime = current.runtimeByChatId[chatId];
        if (
          typed &&
          (runtime?.activeTurn?.userMessageId !== typed.steerTurnId ||
            runtime?.queuedMessageIds?.length !== 1 ||
            runtime.queuedMessageIds[0] !== takenQueueId)
        )
          throw steeringUnavailable();
        const sent = {
          ...payload,
          ...(fromRemote && { remoteInput: true as const }),
        };
        if (
          request.managedDelegationDeliveryId === rowId &&
          ((runtime?.queuedMessageIds ?? []).some(
            (id) => id !== takenQueueId,
          ) ||
            tab.unacceptedTurnEnds?.[rowId] !== undefined)
        )
          throw steeringUnavailable();
        undoClaim = claimUndo({
          chatId,
          rowId,
          attemptId,
          takenQueueId,
          runtime,
          previous,
          bound,
        });
        const row: InputRow = {
          id: rowId,
          revision: (previous?.revision ?? 0) + 1,
          createdAt: previous?.createdAt ?? createdAt,
          state: 'sending',
          text: request.text,
          payload: sent,
          settingsKey: '',
          origin,
          currentAttemptId: attemptId,
          attempts: [
            ...(previous?.attempts ?? []),
            {
              id: attemptId,
              generation: caps.generation,
              provider: caps.provider,
              createdAt,
              submittedText: steer.text,
              displayText: request.text,
              payloadSnapshot: structuredClone(sent),
              rootUserMessageId:
                runtime?.activeTurn?.userMessageId ?? runningRecord?.messageId,
              queueId: takenQueueId,
              ...(target && { target }),
            },
          ],
        };
        return [
          {
            type: 'tab.metadata_patched',
            tabId: chatId,
            patch: {
              ...(fromRemote && { remoteTurnLatch: rowId }),
              inputDelivery: {
                ...ledger,
                rows: [
                  ...ledger.rows.filter((candidate) => candidate.id !== rowId),
                  row,
                ],
              },
            },
          },
          {
            type: 'runtime.patched',
            chatId,
            runtime: {
              ...(runtime ?? { status: 'streaming' as const }),
              queuedMessageIds: (runtime?.queuedMessageIds ?? []).filter(
                (id) => id !== takenQueueId,
              ),
              ...(runtime?.queuedMessages && {
                queuedMessages: runtime.queuedMessages.filter(
                  (message) => message.id !== takenQueueId,
                ),
              }),
            },
          },
        ];
      },
      {
        source: 'renderer-command',
        mutationId: receipt.commandId,
        commandResult: receipt,
        chatIds: [chatId],
        messageAnchor: { messageId: rowId },
        queuedInputOriginsFor: chatId,
        preparePublish: async (): Promise<void> => {
          if (actor?.confirm) await confirmChatPairing(actor);
          if (remote?.remoteBridge) {
            const status = await options.attempts.mainHosted?.pairingStatus(
              remote.remoteBridge,
            );
            if (status === 'revoked')
              throw new ChatSendAuthorizationRevokedError();
            if (!pairingAdmits(status ?? 'unknown', remote.releasedHere))
              throw steeringUnavailable();
          }
          if (ownerAtSend) await requirePersonalWorkspace();
        },
        beforePublish: () => {
          assertChatPairingAuthorized(canCommit);
          if (!approvalStands()) throw steeringUnavailable();
          if (typed && !typed.stillAdmitted()) throw steeringUnavailable();
          const live = turns.steeringOf(run.turnRunId);
          if (
            (owner && !owner.canSteer()) ||
            !live?.steer ||
            live.generation !== caps.generation ||
            live.provider !== caps.provider
          )
            throw steeringUnavailable();
        },
      },
    );
    const commit = await claim.catch(async (error: unknown) => {
      if (
        remote &&
        error instanceof ChatSendAuthorizationRevokedError &&
        canCommit?.() !== false &&
        (await options.attempts.stopRevoked?.(scope, remote, takenQueueId))
      )
        claimed();
      throw error;
    });
    if (!commit.applied) throw steeringUnavailable();
    claimed();
    let answer: SteerAnswer = 'gone';
    const payerKept = await keepsPayer();
    const botAdmitted = await botAdmits();
    const ownerNow = await ownerAtSend?.(scope.projectId, {
      scope,
      chatId,
    }).catch(() => undefined);
    let revisionNow =
      ownerNow?.kind === 'personal' ? await revision() : undefined;
    const ownerKept = await keepsOwner();
    const bridge = remote?.remoteBridge;
    const readPhone = async (): Promise<RemotePairingStatus> => {
      if (!bridge) return 'paired';
      try {
        return (
          (await options.attempts.mainHosted?.pairingStatus(bridge)) ??
          'unknown'
        );
      } catch (error) {
        options.onError?.(error, 'chat-host-steer:pairing');
        return 'unknown';
      }
    };
    const [actorPairing, senderPairing, firstPhone] = await Promise.all([
      confirmPairing(actor),
      confirmPairing(sender),
      readPhone(),
    ]);
    let phone = firstPhone;
    if (
      revisionNow !== undefined &&
      revisionNow === before &&
      (actor || sender || bridge)
    ) {
      revisionNow = await revision();
      if (bridge && pairingAdmits(firstPhone, remote?.releasedHere))
        phone = await readPhone();
    }
    const actorNow = latestPairing(actorPairing, actor);
    const senderNow = latestPairing(senderPairing, sender);
    const actorGone = actorNow === 'ended';
    const senderGone = senderNow === 'ended';
    const phoneGone = phone === 'revoked';
    const pairingUnread =
      actorNow === 'unread' ||
      senderNow === 'unread' ||
      (!phoneGone && !pairingAdmits(phone, remote?.releasedHere));
    const revoked = actorGone || senderGone || phoneGone;
    const personal =
      !ownerAtSend || (revisionNow !== undefined && revisionNow === before);
    const ownerUnread =
      !!ownerAtSend &&
      !typed &&
      !revoked &&
      ownerNow?.kind !== 'organization' &&
      revisionNow === undefined;
    const presserGone = actorGone && !senderGone && !phoneGone && !typed;
    let putsBack = false;
    try {
      putsBack =
        !revoked &&
        personal &&
        (!botAdmitted ||
          !payerKept ||
          !ownerKept ||
          pairingUnread ||
          !approvalStands());
      const shown =
        owner && personal && !revoked && !putsBack
          ? steeredInput(payload, steer.text)
          : undefined;
      if (shown) owner?.describe(attemptId, shown);
      const dispatched =
        !personal || revoked || putsBack
          ? null
          : await turns.steer(run.turnRunId, steer, attemptId);
      const parsed =
        dispatched &&
        WorkerAgentTurnSteerResultSchema.safeParse(dispatched.result);
      if (parsed)
        answer =
          parsed.success && parsed.data.attemptId === attemptId
            ? parsed.data
            : { kind: 'unknown' };
    } catch (error) {
      answer =
        error instanceof CanopyOperationError &&
        error.payload.code === 'worker.agent.runNotFound'
          ? 'gone'
          : { kind: 'unknown' };
    }
    const givenBack =
      typed === undefined &&
      answer !== 'gone' &&
      answer.kind === 'rejected' &&
      answer.fallback === 'ordinary'
        ? answer.reason
        : undefined;
    if (givenBack !== undefined) putsBack = true;
    if (putsBack || ownerUnread) {
      let returned = false;
      let queueId = takenQueueId;
      const putBack = (): Promise<unknown> =>
        repository.transactWith(
          scope,
          (current, _revision, transaction) => {
            const undone = undoClaim?.(
              current,
              epoch,
              transaction.turnLaunchAttempts,
              queueId,
            );
            returned =
              undone !== undefined ||
              current.runtimeByChatId[chatId]?.queuedMessageIds.some(
                (id) => id === takenQueueId || id === queueId,
              ) === true;
            const ledger = current.tabsFile.tabs.find(
              ({ id }) => id === chatId,
            )?.inputDelivery;
            if (undone || !isInputLedger(ledger) || ledger.epoch !== epoch)
              return undone ?? [];
            const next = settled(
              ledger,
              rowId,
              attemptId,
              { kind: 'rejected', attemptId, reason: STEER_REFUSED },
              caps,
              now(),
            );
            return [
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: { inputDelivery: next },
              },
            ];
          },
          {
            source: 'automation',
            chatIds: [chatId],
            commandResult: {
              ...receipt,
              outcome: 'rejected',
              reason: STEER_REFUSED,
            },
          },
        );
      try {
        await putBack().catch((error: unknown) => {
          options.onError?.(error, 'chat-host-steer:put-back');
          return putBack();
        });
      } catch (error) {
        returned = false;
        options.onError?.(error, 'chat-host-steer:put-back');
        queueId = randomUUID();
        const again = (delay: number): void => {
          setTimeout(() => {
            if (options.getRepository() !== repository) return;
            putBack()
              .then(
                () =>
                  returned
                    ? options.wakeQueue?.({ scope, chatId }, true)
                    : undefined,
                (failure: unknown) => {
                  options.onError?.(failure, 'chat-host-steer:put-back');
                  again(Math.min(delay * 2, 60_000));
                },
              )
              .catch((failure: unknown) =>
                options.onError?.(failure, 'chat-host-steer:wake'),
              );
          }, delay).unref();
        };
        again(PUT_BACK_RETRY_MS);
      }
      throw Object.assign(
        givenBack === CHAT_STEER_PAYER_MISMATCH.summary
          ? steerNotice(CHAT_STEER_PAYER_MISMATCH)
          : steeringUnavailable(),
        returned && { returnedToQueue: true as const },
      );
    }
    const undelivered =
      presserGone ||
      (!!typed &&
        !revoked &&
        (answer === 'gone' ||
          (answer.kind === 'rejected' && answer.fallback === 'ordinary')));
    let requeued = false;
    let queueId = '';
    const settle = (): Promise<unknown> =>
      repository.transactWith(
        scope,
        (current, _revision, transaction) => {
          requeued = false;
          const tab = current.tabsFile.tabs.find(({ id }) => id === chatId);
          const ledger = tab?.inputDelivery;
          if (!isInputLedger(ledger) || ledger.epoch !== epoch) return [];
          if (owner && answer !== 'gone' && answer.kind === 'pending')
            return [];
          const row = ledger.rows.find(({ id }) => id === rowId);
          const view = transaction.turnLaunchAttempts;
          const back =
            undelivered &&
            view &&
            tab &&
            (!presserGone || chatSettings(tab) === settingsAtClaim) &&
            row?.currentAttemptId === attemptId &&
            (row.state === 'sending' ||
              row.state === 'pending' ||
              (revoked && row.state === 'uncertain'))
              ? requeueAtHead(
                  current,
                  chatId,
                  ledger,
                  new Set([rowId]),
                  view,
                  now(),
                  options.attempts.mainHosted?.offersServed !== false,
                  () => (queueId = randomUUID()),
                )
              : undefined;
          if (back) {
            requeued = true;
            if (row?.payload.remoteInput === true && !held)
              options.noteLiveRemoteRow?.(queueId);
            const live = current.runtimeByChatId[chatId];
            return [
              {
                type: 'tab.metadata_patched',
                tabId: chatId,
                patch: { inputDelivery: back.ledger },
              },
              {
                type: 'runtime.patched',
                chatId,
                runtime:
                  live && LIVE_STATUSES.has(live.status)
                    ? back.runtime
                    : { ...back.runtime, status: 'queued' },
              },
            ];
          }
          const next = settled(
            ledger,
            rowId,
            attemptId,
            answer,
            caps,
            now(),
            revoked ? CHAT_SEND_AUTHORIZATION_REVOKED_MESSAGE : undefined,
          );
          const remaining =
            answer !== 'gone' && answer.kind === 'accepted'
              ? remainingInstructions(tab, instructions)
              : undefined;
          return next === ledger
            ? []
            : [
                {
                  type: 'tab.metadata_patched',
                  tabId: chatId,
                  patch: {
                    inputDelivery: next,
                    ...(remaining && { pendingSystemInstructions: remaining }),
                  },
                },
              ];
        },
        { source: 'automation', chatIds: [chatId] },
      );
    try {
      await settle().catch((error: unknown) => {
        options.onError?.(error, 'chat-host-steer:settle');
        return settle();
      });
    } catch (error) {
      options.onError?.(error, 'chat-host-steer:settle');
    }
    if (requeued)
      setImmediate(() => {
        void Promise.resolve()
          .then(() => options.wakeQueue?.({ scope, chatId }, true))
          .catch((error: unknown) =>
            options.onError?.(error, 'chat-host-steer:wake'),
          );
      });
    return true;
  };
}
