import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import {
  asStoredCall,
  botApprovalContextKey,
  botCallFingerprint,
  BOT_MODE_MATRIX,
  BOT_MODE_SHELL_ROW,
  classifyBotNativeTool,
  heldCallFingerprint,
  refusalMessage,
  storedNativeCall,
  type BotModeRefusalReason,
} from '@canopy/core-runtime/node/bots/tool-mode';
export {
  botApprovalContextKey,
  botCallFingerprint,
  BOT_MODE_MATRIX,
  BOT_MODE_SHELL_ROW,
  classifyBotNativeTool,
};
import { BRAND } from '@canopy/brand/current';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import {
  APP_ADVISOR_TOOL_ENTRIES,
  type AppAdvisorToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import { appAdvisorActionDisposition } from '@canopy/desktop-shared/lib/app-advisor-action-dispositions';
import {
  BOT_GIT_ACTION_CLASSES,
  BOT_PIPELINE_HOST_STEP_CLASSES,
  BOT_PLAN_CLASSES,
  classifyBotAction,
  classifyBotPipelineStep,
  isByPlanBotTool,
  type BotActionClassInput,
  type BotActionClassification,
  type BotActionPlan,
} from '@canopy/desktop-shared/lib/bot-mode-action-classes';
import {
  BOT_MODES,
  isBotModeAbove,
  lowerEffectiveBotMode,
  type BotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import {
  BOT_NATIVE_ACTION_KEY_PREFIX,
  BotApprovalRequestSchema,
  isBotModeExceptable,
  isBotUploadActionKey,
  type BotApprovalClaimParams,
  type BotApprovalClaimResult,
  type BotApprovalRequest,
  type BotApprovalResolveResult,
  type BotApprovalRow,
  type BotModeException,
  type BotUploadActionKey,
  type WorkerPipelineBotModeStep,
} from '@canopy/protocol/canopy-core';
import {
  parseBotModeOrigins,
  type StoredBotModeOrigins,
} from '@canopy/protocol/bots/bot-mode-origins';
import {
  isBotProjectId,
  projectIdForBotId,
  type BotId,
} from '@canopy/protocol/chat-targets';
import {
  isSameWorkspaceContext,
  type WorkspaceContext,
} from '@canopy/protocol/workspace-context';
import { hideForDaemonTurn } from '../approvals/daemon-turn-requests';
import { BOT_MODE_LABELS } from '../bots/bot-mode-instructions';
import {
  requestHoldsEgress,
  requestTurnBotModeOrigins,
  stampedBotModeOrigins,
  TURN_BOT_MODE_EGRESS_HELD,
  TURN_BOT_MODE_FLOOR,
  turnDecides,
  type BotModeCaller,
  type TurnBotModeOrigins,
  type TurnOriginsChat,
} from '../bots/bot-mode-origins';
import type { ChatSendMessageRequest } from '@canopy/agent-transcript/chat-state/types';
import type { ApprovalMode } from '@canopy/desktop-shared/types';
import {
  isBotModesEnabled,
  isBotModesShellEnabled,
} from '../bots/bot-modes-rollout';
import type { BotApprovalRouteFailure } from '../lib/daemon-bots-route';
import { dispatchActionSchema } from './definitions';
import { logMainProcessWarn } from '../lib/main-process-logging';
import { keepRealCall } from './held-real-calls';
import { isMailTurnNativeRead, isMailTurnToolRead } from './bot-mode-mail-turn';

export type BotModeDecision = 'allowed' | 'needs_approval' | 'blocked';

const ALLOW = 'allowed';
const ASK = 'needs_approval';
const BLOCK = 'blocked';

export interface BotModeExceptions {
  isAlwaysAllowed(
    botId: BotId,
    actionKey: string,
    context: WorkspaceContext,
    actionClass: BotActionClassification,
  ): Promise<boolean>;
}

export const NO_BOT_MODE_EXCEPTIONS: BotModeExceptions = Object.freeze({
  isAlwaysAllowed: () => Promise.resolve(false),
});

export function botModeExceptionsFrom(
  read: () => Promise<readonly BotModeException[] | null>,
): BotModeExceptions {
  return {
    isAlwaysAllowed: async (botId, actionKey, context, actionClass) => {
      const exceptions = await read();
      return (
        exceptions?.some(
          (exception) =>
            exception.botId === botId &&
            exception.actionKey === actionKey &&
            exception.actionClass === actionClass &&
            isBotModeExceptable(exception.actionClass, exception.actionKey) &&
            (exception.scope.kind === 'organization'
              ? context.kind === 'organization' &&
                context.organizationId === exception.scope.organizationId
              : context.kind === 'personal'),
        ) ?? false
      );
    },
  };
}

export interface BotModeApprovals {
  resolve(
    request: BotApprovalRequest,
    toolUseId: string | null,
  ): Promise<BotApprovalResolveResult | BotApprovalRouteFailure>;
  list(chat: BotChat): Promise<readonly BotApprovalRow[] | null>;
  claim(
    params: BotApprovalClaimParams,
  ): Promise<BotApprovalClaimResult | BotApprovalRouteFailure>;
}

export interface BotChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface BotModeGateDeps {
  readonly isEnabled: () => boolean;
  readonly isShellEnabled: () => boolean;
  readonly resolveActingBot: (projectId: string) => Promise<BotId>;
  readonly readContext: (botId: BotId | null) => Promise<WorkspaceContext>;
  readonly readMode: (
    botId: BotId,
    context: WorkspaceContext,
    options?: { readonly strictPolicy?: boolean },
  ) => Promise<EffectiveBotMode>;
  readonly exceptions: BotModeExceptions;
  readonly readAccountId: () => Promise<string | null>;
  readonly approvals: BotModeApprovals;
  readonly readTurnOrigins: (
    chat: TurnOriginsChat,
  ) => Promise<TurnBotModeOrigins>;
  readonly readTabHoldsEgress?: (chat: TurnOriginsChat) => Promise<boolean>;
  readonly readChatAccessMode?: (
    chat: TurnOriginsChat,
  ) => Promise<ApprovalMode | null>;
  readonly isFullAccessUnconfirmed?: (
    chat: TurnOriginsChat,
  ) => Promise<boolean>;
  readonly readSendAccessMode?: (
    request: ChatSendMessageRequest,
  ) => Promise<ApprovalMode | null>;
}

const DEFAULT_DEPS: BotModeGateDeps = {
  isEnabled: () => isBotModesEnabled(),
  isShellEnabled: () => isBotModesShellEnabled(),
  resolveActingBot: async (projectId) =>
    (await import('../bots/bot-services-runtime')).assertBotTurnHomeAvailable(
      projectId,
    ),
  readContext: async (botId) =>
    (await import('../bots/bot-owner-scope')).readBotModeContext(botId),
  readMode: async (botId, context, options) =>
    (await import('../bots/bot-owner-scope')).readBotModeNoLift(
      botId,
      context,
      options,
    ),
  exceptions: botModeExceptionsFrom(async () =>
    (await import('../lib/daemon-bots-route')).listBotModeExceptionsInDaemon(),
  ),
  readAccountId: async () => {
    const accounts = await import('../lib/canopy-cloud-account-store');
    const held = accounts.peekCanopyCloudAccountId();
    if (held !== undefined) return held;
    return (await accounts.loadCanopyCloudAccount())?.account?.id ?? null;
  },
  approvals: {
    resolve: async (request, toolUseId) =>
      (await import('../lib/daemon-bots-route')).resolveBotApprovalInDaemon(
        request,
        toolUseId,
      ),
    list: async (chat) =>
      (await import('../lib/daemon-bots-route')).listBotApprovalsInDaemon({
        chat,
      }),
    claim: async (params) =>
      (await import('../lib/daemon-bots-route')).claimBotApprovalInDaemon(
        params,
      ),
  },
  readTurnOrigins: async (chat) =>
    (await import('../bots/bot-mode-origins')).readTurnBotModeOrigins(chat),
  readTabHoldsEgress: async (chat) => {
    const { readTabEgress } = await import('../bots/bot-mode-origins');
    const egress = await readTabEgress(chat);
    if (egress === 'unreadable') throw new Error('The chat was not read.');
    return egress === 'held';
  },
  readChatAccessMode: async (chat) => {
    const { projectId, worktreeId, chatId } = chat;
    const live = await import('../approvals/live-approval-modes');
    const mode =
      live.getLiveApprovalMode(projectId, worktreeId, chatId) ??
      (live.getPendingApprovalMode(projectId, worktreeId, chatId) === undefined
        ? await readSavedChatApprovalMode(chat)
        : undefined);
    return mode === undefined
      ? null
      : live.callerBoundingApprovalMode(projectId, worktreeId, chatId, mode);
  },
  isFullAccessUnconfirmed: async (chat) => {
    const { projectId, worktreeId, chatId } = chat;
    const live = await import('../approvals/live-approval-modes');
    const revision = live.getApprovalAuthorityRevision();
    const terminalMode = live.getTerminalApprovalMode(
      projectId,
      worktreeId,
      chatId,
    );
    const key = `${projectId}:${worktreeId}:${chatId}:${terminalMode ?? ''}`;
    const known = unconfirmedByChat.get(key);
    if (known?.revision === revision) return known.unconfirmed;
    const liveMode =
      terminalMode ?? live.getLiveApprovalMode(projectId, worktreeId, chatId);
    const unconfirmed =
      live.getPendingApprovalMode(projectId, worktreeId, chatId) ===
        undefined &&
      liveMode !== undefined &&
      liveMode !== 'full-access' &&
      (await readSavedChatApprovalMode(chat)) === 'full-access';
    if (live.getApprovalAuthorityRevision() === revision) {
      rememberUnconfirmed(key, revision, unconfirmed);
      if (unconfirmed && liveMode !== undefined)
        reportUnconfirmedFullAccess(chat, liveMode);
    }
    return unconfirmed;
  },
  readSendAccessMode: async (request) =>
    (
      await (
        await import('../lib/chat-turn-approval-authority')
      ).resolveChatTurnApprovalAuthority(request, {
        checkAdmission: false,
        throwUnread: true,
      })
    ).approvalMode,
};

async function readStoredApprovalMode(
  chat: TurnOriginsChat,
): Promise<{ readonly saved: ApprovalMode | undefined } | undefined> {
  const { projectId, worktreeId, chatId } = chat;
  const { isChatStateConstructionAdmitted } =
    await import('../services/chat-state-construction-gate');
  if (!isChatStateConstructionAdmitted())
    return (
      await import('../lib/chat-turn-approval-authority')
    ).readCommittedApprovalMode(chat);
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const tab = (
    await readChatTabsFile(projectId, worktreeId, { chatIds: [chatId] })
  ).tabs.find((candidate) => candidate.id === chatId);
  return tab && { saved: tab.approvalMode };
}

async function readSavedChatApprovalMode(
  chat: TurnOriginsChat,
): Promise<ApprovalMode | undefined> {
  const stored = await readStoredApprovalMode(chat);
  if (stored === undefined) return undefined;
  const { resolvePersistedApprovalMode } =
    await import('../lib/approval-mode-resolution');
  return resolvePersistedApprovalMode(
    chat.projectId,
    chat.worktreeId,
    stored.saved,
  );
}

const unconfirmedByChat = new Map<
  string,
  { readonly revision: number; readonly unconfirmed: boolean }
>();
const MAX_UNCONFIRMED_CHATS = 256;

function rememberUnconfirmed(
  key: string,
  revision: number,
  unconfirmed: boolean,
): void {
  unconfirmedByChat.delete(key);
  unconfirmedByChat.set(key, { revision, unconfirmed });
  if (unconfirmedByChat.size > MAX_UNCONFIRMED_CHATS) {
    const oldest = unconfirmedByChat.keys().next().value;
    if (oldest !== undefined) unconfirmedByChat.delete(oldest);
  }
}

function reportUnconfirmedFullAccess(
  { projectId, worktreeId, chatId }: TurnOriginsChat,
  liveMode: ApprovalMode,
): void {
  void import('../lib/main-process-logging')
    .then(({ logMainProcessWarn }) =>
      logMainProcessWarn(
        '[bot-mode] A chat saved at Full access was limited by the Bots that started its turn',
        { projectId, worktreeId, chatId, liveMode },
      ),
    )
    .catch(() => undefined);
}

function reportAccessModeUnread(
  { projectId, worktreeId, chatId }: Partial<TurnOriginsChat>,
  error: unknown,
): void {
  void import('../lib/main-process-logging')
    .then(({ logMainProcessWarn }) =>
      logMainProcessWarn(
        `[bot-mode] Could not read the access mode of ${projectId}/${worktreeId}/${chatId}; the Bots that started its turn still limit it`,
        error,
      ),
    )
    .catch(() => undefined);
}

type FullAccess = boolean | { readonly unread: unknown };

async function isSendOnFullAccess(
  request: ChatSendMessageRequest,
  deps: BotModeGateDeps,
): Promise<FullAccess> {
  if (deps.readSendAccessMode === undefined) return false;
  try {
    return (await deps.readSendAccessMode(request)) === 'full-access';
  } catch (unread) {
    return { unread };
  }
}

export async function botModeCapsStartedChat(
  caller: (TurnOriginsChat & BotModeCaller) | null | undefined,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<boolean> {
  if (!caller || !deps.isEnabled()) return false;
  const decider = turnDecides(caller);
  if (decider === 'none') return false;
  try {
    const botId =
      decider === 'bot' ? await deps.resolveActingBot(caller.projectId) : null;
    const { projectId, worktreeId, chatId } = caller;
    const origins = await deps.readTurnOrigins({
      projectId,
      worktreeId,
      chatId,
    });
    if (
      decider === 'turn' &&
      origins.kind === 'floor' &&
      origins.egress !== 'held' &&
      (await isChatOnFullAccess(caller, deps)) === true
    )
      return false;
    const effective = await readCarriedBotMode(
      { projectId, origins },
      botId,
      await deps.readContext(botId),
      deps,
    );
    return effective !== null && effective.mode !== 'autopilot';
  } catch {
    return true;
  }
}

export async function isAnyBotBelowAutopilot(
  bots: StoredBotModeOrigins,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<boolean> {
  try {
    if (!deps.isEnabled()) return false;
    const effective = await readCarriedBotMode(
      { projectId: '', origins: stampedBotModeOrigins(bots) },
      null,
      await deps.readContext(null),
      deps,
    );
    return effective !== null && effective.mode !== 'autopilot';
  } catch (error) {
    logMainProcessWarn(
      "[bot-mode] Couldn't read the mode of a Bot that made a schedule, so its run asks for approvals",
      error,
    );
    return true;
  }
}

export async function botModeStartedChatMode(
  mode: ApprovalMode,
  caller: (TurnOriginsChat & BotModeCaller) | null | undefined,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<ApprovalMode> {
  if (mode !== 'full-access') return mode;
  return (await botModeCapsStartedChat(caller, deps)) ? 'auto' : mode;
}

async function isChatOnFullAccess(
  chat: Partial<TurnOriginsChat>,
  deps: BotModeGateDeps,
): Promise<FullAccess> {
  const { projectId, worktreeId, chatId } = chat;
  if (
    deps.readChatAccessMode === undefined ||
    projectId === undefined ||
    worktreeId === undefined ||
    chatId === undefined
  )
    return false;
  try {
    return (
      (await deps.readChatAccessMode({ projectId, worktreeId, chatId })) ===
      'full-access'
    );
  } catch (unread) {
    return { unread };
  }
}

async function hasUnconfirmedFullAccess(
  chat: Partial<TurnOriginsChat>,
  deps: BotModeGateDeps,
): Promise<boolean> {
  const { projectId, worktreeId, chatId } = chat;
  if (
    deps.isFullAccessUnconfirmed === undefined ||
    projectId === undefined ||
    worktreeId === undefined ||
    chatId === undefined
  )
    return false;
  try {
    return (
      (await deps.isFullAccessUnconfirmed({
        projectId,
        worktreeId,
        chatId,
      })) === true
    );
  } catch {
    return false;
  }
}

export const DEFAULT_BOT_MODE_GATE_DEPS: BotModeGateDeps = DEFAULT_DEPS;

export type BotPlanSource = () => Promise<
  { readonly ok: true; readonly plan: BotActionPlan } | { readonly ok: false }
>;

export interface BotModeRefusal {
  readonly ok: false;
  readonly error: {
    readonly code: 'bot_mode_refused';
    readonly reason: BotModeRefusalReason;
    readonly mode: BotMode | null;
    readonly actionClass: BotActionClassification;
    readonly actionKey: string | null;
    readonly approvalId?: string;
    readonly botId?: BotId | null;
    readonly retryable: false;
    readonly message: string;
  };
}

const CHAT_LIFT =
  "To allow it, the person can raise that Bot's mode in its settings, or switch this chat to Full access, which lifts every limit in this chat.";

const CHAT_FLOOR_LIFT =
  'To allow it, the person can switch this chat to Full access, which lifts every limit in this chat.';

const SCHEDULE_LIFT =
  "To allow it, the person can raise that Bot's mode in its settings, or make this change to the schedule themselves.";

const SCHEDULE_FLOOR_LIFT =
  'The person can make this change to the schedule themselves.';

const CHAT_FLOOR =
  "The Bots that started this work couldn't be read, so only reads are allowed now.";

const CHAT_UNCONFIRMED =
  "This chat is set to Full access, but that couldn't be confirmed for this call, so the Bots that started this work still limit it. The call didn't run. To apply Full access again, the person can switch this chat to another access mode and back to Full access.";

const CHAT_UNREAD =
  "This chat's access mode couldn't be confirmed, so the Bots that started this work still limit it.";

const CHAT_UNREAD_LIFT =
  "To allow it, try again. If that doesn't help, the person can switch this chat to another access mode and then to Full access, which lifts every limit in this chat.";

type ChatRefusalVoice =
  | 'chat'
  | 'floor'
  | 'unconfirmed'
  | 'unread'
  | 'schedule'
  | 'schedule_floor';

function chatRefusalMessage(
  reason: BotModeRefusalReason,
  mode: BotMode | null,
  actionClass: BotActionClassification,
  approvalId = '',
  voice: ChatRefusalVoice = 'chat',
): string {
  const limits =
    reason === 'blocked' ||
    reason === 'needs_approval' ||
    reason === 'unclassified';
  if (voice === 'unconfirmed' && limits) return CHAT_UNCONFIRMED;
  if (voice === 'unread' && limits)
    return `${CHAT_UNREAD} The call didn't run. ${CHAT_UNREAD_LIFT}`;
  if (voice === 'floor' && limits)
    return `${CHAT_FLOOR} The call didn't run. ${CHAT_FLOOR_LIFT}`;
  if (voice === 'schedule_floor' && limits)
    return `${CHAT_FLOOR} The call didn't run. ${SCHEDULE_FLOOR_LIFT}`;
  const forSchedule = voice === 'schedule' || voice === 'schedule_floor';
  const lift = forSchedule ? SCHEDULE_LIFT : CHAT_LIFT;
  const limited =
    mode === null
      ? 'This work is limited by the Bot mode of a Bot that started it'
      : `This work is limited to ${BOT_MODE_LABELS[mode]}, the Bot mode of a Bot that started it`;
  switch (reason) {
    case 'blocked':
      return `${limited}, which doesn't allow this action. The call didn't run. ${lift}`;
    case 'needs_approval':
      return `${limited}, so this action needs the person's approval, which this chat can't ask for. The call didn't run; continue without it. ${lift}`;
    case 'unclassified':
      return `${limited}, and this action is allowed only on Autopilot. The call didn't run. ${lift}`;
    case 'mode_unavailable':
      if (voice === 'unread')
        return `The mode of a Bot that started this work couldn't be read, and this chat's access mode couldn't be confirmed, so only reads are allowed now. The call didn't run. ${CHAT_UNREAD_LIFT}`;
      return `The mode of a Bot that started this work couldn't be read, so only reads are allowed now. The call didn't run. ${forSchedule ? SCHEDULE_FLOOR_LIFT : CHAT_LIFT}`;
    default:
      return refusalMessage(reason, mode, actionClass, approvalId, true);
  }
}

function hasOwn(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

function botActionKey(
  key: AppAdvisorToolKey,
  action: BotActionClassInput | undefined,
  plan?: BotActionPlan,
): string | null {
  if (isByPlanBotTool(key))
    return plan?.trusted === true ? `tool:${key}` : `tool:${key}.untrusted`;
  if (key !== 'dispatch_action') return `tool:${key}`;
  if (!action || !appAdvisorActionDisposition(action.type)) return null;
  if (action.type !== 'worktree.run_git_action') return action.type;
  return typeof action.action === 'string' &&
    hasOwn(BOT_GIT_ACTION_CLASSES, action.action)
    ? `${action.type}:${action.action}`
    : null;
}

async function isAlwaysAllowed(
  exceptions: BotModeExceptions,
  botId: BotId,
  actionKey: string,
  context: WorkspaceContext,
  actionClass: BotActionClassification,
): Promise<boolean> {
  try {
    return (
      (await exceptions.isAlwaysAllowed(
        botId,
        actionKey,
        context,
        actionClass,
      )) === true
    );
  } catch {
    return false;
  }
}

function exceptionMayLift(
  actionClass: BotActionClassification,
  actionKey: string | null,
  effective: EffectiveBotMode,
): actionKey is string {
  return (
    actionKey !== null &&
    isBotModeExceptable(actionClass, actionKey) &&
    !botModeOrgLimitHoldsExceptions(effective)
  );
}

export function botModeOrgLimitHoldsExceptions(
  effective: EffectiveBotMode,
): boolean {
  return (
    effective.cappedByOrg ||
    (effective.orgMaxMode !== null && effective.orgMaxMode !== 'autopilot')
  );
}

export async function botModeLetsCallRun(
  actionClass: BotActionClassification,
  actionKey: string,
  botId: BotId,
  context: WorkspaceContext,
  effective: EffectiveBotMode,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<boolean> {
  const decision = classDecision(actionClass, effective.mode, deps);
  if (decision === ALLOW) return true;
  return (
    decision === ASK &&
    exceptionMayLift(actionClass, actionKey, effective) &&
    (await isAlwaysAllowed(
      deps.exceptions,
      botId,
      actionKey,
      context,
      actionClass,
    ))
  );
}

export interface BotModeCall {
  readonly toolUseId?: string;
  readonly canonicalizeAction?: <A extends { readonly type: string }>(
    action: A,
  ) => Promise<A>;
  readonly grant?: BotModeGrant;
  readonly plan?: BotPlanSource;
}

export interface BotModeGrant {
  readonly key: AppAdvisorToolKey;
  readonly args: unknown;
}

function classDecision(
  actionClass: BotActionClassification,
  mode: BotMode,
  deps: Pick<BotModeGateDeps, 'isShellEnabled'>,
): BotModeDecision {
  return actionClass === 'shell' && deps.isShellEnabled()
    ? BOT_MODE_SHELL_ROW[mode]
    : BOT_MODE_MATRIX[actionClass][mode];
}

function everyPlanClassBlocked(mode: BotMode, deps: BotModeGateDeps): boolean {
  return Object.values(BOT_PLAN_CLASSES).every(
    (cls) => classDecision(cls, mode, deps) === BLOCK,
  );
}

export function botModeRefusal(
  destination: BotChat,
  key: AppAdvisorToolKey,
  rawArgs: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
  call: BotModeCall = {},
): Promise<BotModeRefusal | null> | null {
  if (switchOn(() => deps.isEnabled()))
    return enabledBotModeRefusal(destination, key, rawArgs, call, deps);
  if (key === 'run_check') return null;
  const action =
    key === 'dispatch_action'
      ? dispatchActionSchema.safeParse(rawArgs).data?.action
      : undefined;
  const actionClass = classifyBotAction(key, action);
  if (actionClass === 'read' && isMailTurnToolRead(key)) return null;
  return heldTurnRefusal(
    destination,
    actionClass,
    botActionKey(key, action),
    false,
    deps,
  );
}

function switchOn(read: () => boolean): boolean {
  try {
    return read();
  } catch {
    return false;
  }
}

async function heldTurnRefusal(
  chat: BotChat,
  actionClass: BotActionClassification,
  actionKey: string | null,
  mailTurnRead: boolean,
  deps: BotModeGateDeps,
): Promise<BotModeRefusal | null> {
  if (actionClass === 'read' && mailTurnRead) return null;
  let origins: TurnBotModeOrigins;
  try {
    origins = await deps.readTurnOrigins(chat);
  } catch {
    if (actionClass !== 'read')
      return refusal('mode_unavailable', null, actionClass, actionKey);
    origins = TURN_BOT_MODE_EGRESS_HELD;
  }
  return origins.kind === 'floor' && origins.egress === 'held'
    ? refusal('blocked', 'read-only', actionClass, actionKey, undefined, true)
    : null;
}

function refusal(
  reason: BotModeRefusalReason,
  mode: BotMode | null,
  actionClass: BotActionClassification,
  actionKey: string | null,
  approvalId?: string,
  carried = false,
  chatVoice?: ChatRefusalVoice,
): BotModeRefusal {
  return {
    ok: false,
    error: {
      code: 'bot_mode_refused',
      reason,
      mode,
      actionClass,
      actionKey,
      ...(approvalId === undefined ? {} : { approvalId }),
      retryable: false,
      message:
        chatVoice === undefined
          ? refusalMessage(reason, mode, actionClass, approvalId, carried)
          : chatRefusalMessage(
              reason,
              mode,
              actionClass,
              approvalId,
              chatVoice,
            ),
    },
  };
}

async function enabledBotModeRefusal(
  destination: BotChat,
  key: AppAdvisorToolKey,
  rawArgs: unknown,
  call: BotModeCall,
  deps: BotModeGateDeps,
): Promise<BotModeRefusal | null> {
  const plan = call.plan;
  if (key === 'run_approved_action') return null;
  let action: BotActionClassInput | undefined;
  if (key === 'dispatch_action') {
    const parsed = dispatchActionSchema.safeParse(rawArgs);
    if (!parsed.success) return null;
    action = parsed.data.action;
  }
  return decideBotClass(
    destination,
    classifyBotAction(key, action),
    botActionKey(key, action),
    deps,
    isByPlanBotTool(key)
      ? undefined
      : { surface: 'app-action', destination, key, rawArgs, call },
    plan !== undefined && isByPlanBotTool(key)
      ? async (mode) => {
          if (everyPlanClassBlocked(mode, deps)) return null;
          const resolved = await plan().catch(() => null);
          if (resolved === null) return null;
          if (!resolved.ok) return 'proceed';
          return {
            actionClass: classifyBotAction(key, action, resolved.plan),
            actionKey: botActionKey(key, action, resolved.plan),
          };
        }
      : undefined,
    isMailTurnToolRead(key),
  );
}

class BotModeOriginUnavailable extends Error {}

export async function readCarriedBotMode(
  chat: BotModeChat,
  botId: BotId,
  context: WorkspaceContext,
  deps: BotModeGateDeps,
): Promise<CarriedBotMode>;
export async function readCarriedBotMode(
  chat: BotModeChat,
  botId: BotId | null,
  context: WorkspaceContext,
  deps: BotModeGateDeps,
): Promise<CarriedBotMode | null>;
export async function readCarriedBotMode(
  chat: BotModeChat,
  botId: BotId | null,
  context: WorkspaceContext,
  deps: BotModeGateDeps,
): Promise<CarriedBotMode | null> {
  let lowest: CarriedBotMode | null = null;
  if (botId !== null) {
    const own = await deps.readMode(botId, context);
    lowest = { ...own, carried: false, startedByBot: false };
  }
  let origins = chat.origins;
  if (origins === undefined) {
    if (chat.worktreeId === undefined || chat.chatId === undefined)
      return lowest;
    origins = await deps.readTurnOrigins({
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    });
  }
  if (origins.kind === 'floor')
    return lowest === null
      ? {
          ...UNREAD_FLOOR_MODE,
          carried: true,
          startedByBot: true,
          floored: true,
        }
      : {
          ...lowest,
          mode: 'read-only',
          carried: lowest.mode !== 'read-only',
          startedByBot: true,
          floored: true,
        };
  for (const origin of origins.origins) {
    if (origin === botId) continue;
    const read = await readOriginMode(
      origin,
      [context],
      deps,
      chat.strictPolicy,
    );
    if (lowest === null) {
      lowest = { ...read, carried: true, startedByBot: true };
      continue;
    }
    const cappedByOrg = lowest.cappedByOrg || read.cappedByOrg;
    lowest = isBotModeAbove(lowest.mode, read.mode)
      ? { ...read, cappedByOrg, carried: true, startedByBot: true }
      : { ...lowest, cappedByOrg, startedByBot: true };
  }
  return lowest;
}

const UNREAD_FLOOR_MODE: EffectiveBotMode = Object.freeze({
  mode: 'read-only',
  source: 'built-in',
  cappedByOrg: false,
  orgMaxMode: null,
});

export async function readOriginMode(
  origin: BotId,
  contexts: readonly [WorkspaceContext, ...WorkspaceContext[]],
  deps: BotModeGateDeps,
  strictPolicy?: true,
): Promise<EffectiveBotMode> {
  let resolved: BotId;
  try {
    resolved = await deps.resolveActingBot(projectIdForBotId(origin));
  } catch {
    throw new BotModeOriginUnavailable();
  }
  if (resolved !== origin) throw new BotModeOriginUnavailable();
  const [first, ...rest] = contexts;
  const seen = [first];
  let lowest = await (strictPolicy
    ? deps.readMode(origin, first, { strictPolicy })
    : deps.readMode(origin, first));
  for (const context of [...rest, await deps.readContext(origin)]) {
    if (seen.some((other) => isSameWorkspaceContext(other, context))) continue;
    seen.push(context);
    lowest = lowerEffectiveBotMode(
      await (strictPolicy
        ? deps.readMode(origin, context, { strictPolicy })
        : deps.readMode(origin, context)),
      lowest,
    );
  }
  return lowest;
}

export async function botModeStepRefusal(
  step: WorkerPipelineBotModeStep,
  origins: unknown,
  ownerContext: WorkspaceContext | 'unreadable' | null,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<BotModeRefusal | null> {
  if (!deps.isEnabled()) return null;
  const parsed = parseBotModeOrigins(origins);
  if (parsed.kind === 'none') return null;
  if (parsed.kind === 'set' && parsed.origins.length === 0) return null;
  const actionClass = classifyBotPipelineStep(step);
  if (actionClass === 'read') return null;
  const actionKey =
    step.kind !== 'host'
      ? `pipeline-step:${step.kind}`
      : Object.prototype.hasOwnProperty.call(
            BOT_PIPELINE_HOST_STEP_CLASSES,
            step.action,
          )
        ? `pipeline-step:host:${step.action}`
        : null;
  let mode: BotMode = 'autopilot';
  let decidingBot: BotId | null = null;
  if (parsed.kind === 'garbled' || ownerContext === 'unreadable')
    mode = 'read-only';
  else {
    try {
      const selected = await deps.readContext(null);
      for (const origin of parsed.origins) {
        const read = await readOriginMode(
          origin,
          ownerContext === null ? [selected] : [selected, ownerContext],
          deps,
        );
        if (decidingBot === null || isBotModeAbove(mode, read.mode)) {
          mode = read.mode;
          decidingBot = origin;
        }
      }
    } catch {
      return withDecidingBot(
        refusal(
          'mode_unavailable',
          null,
          actionClass,
          actionKey,
          undefined,
          true,
        ),
        null,
      );
    }
  }
  const decision = classDecision(actionClass, mode, deps);
  if (decision === ALLOW) return null;
  return withDecidingBot(
    refusal(
      decision === ASK
        ? 'needs_approval'
        : actionClass === 'unclassified'
          ? 'unclassified'
          : 'blocked',
      mode,
      actionClass,
      actionKey,
      undefined,
      true,
    ),
    decidingBot,
  );
}

function withDecidingBot(
  refused: BotModeRefusal,
  botId: BotId | null,
): BotModeRefusal {
  return { ok: false, error: { ...refused.error, botId } };
}

export function botModeStepRequiredMode(
  step: WorkerPipelineBotModeStep,
  deps: Pick<BotModeGateDeps, 'isShellEnabled'> = DEFAULT_DEPS,
): { readonly actionClass: BotActionClassification; readonly mode: BotMode } {
  const actionClass = classifyBotPipelineStep(step);
  if (actionClass === 'read') return { actionClass, mode: 'read-only' };
  let required: BotMode = 'autopilot';
  for (const mode of [...BOT_MODES].reverse()) {
    if (classDecision(actionClass, mode, deps) !== ALLOW) break;
    required = mode;
  }
  return { actionClass, mode: required };
}

export async function botModeBlocksHeldSend(
  botId: BotId,
  origins: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<boolean> {
  if (!deps.isEnabled()) return false;
  const parsed = parseBotModeOrigins(origins);
  if (parsed.kind === 'garbled') return true;
  const bots = new Set<BotId>([botId]);
  if (parsed.kind === 'set')
    for (const origin of parsed.origins) bots.add(origin);
  try {
    const context = await deps.readContext(botId);
    let mode: BotMode = 'autopilot';
    for (const bot of bots) {
      const read = await readOriginMode(bot, [context], deps);
      if (isBotModeAbove(mode, read.mode)) mode = read.mode;
    }
    return (
      classDecision(
        classifyBotAction('dispatch_action', { type: 'projects.create_task' }),
        mode,
        deps,
      ) === BLOCK
    );
  } catch {
    return true;
  }
}

type CarriedBotMode = EffectiveBotMode & {
  readonly carried: boolean;
  readonly startedByBot: boolean;
  readonly floored?: true;
};

export type BotModeChat = {
  readonly projectId: string;
  readonly origins?: TurnBotModeOrigins;
  readonly withoutActingBot?: true;
  readonly strictPolicy?: true;
  readonly changesWhenScheduleRuns?: true;
} & Partial<TurnOriginsChat>;

function readChatOrigins(
  chat: BotModeChat,
  deps: BotModeGateDeps,
): Promise<TurnBotModeOrigins> {
  const { worktreeId, chatId } = chat;
  return worktreeId === undefined || chatId === undefined
    ? Promise.resolve(TURN_BOT_MODE_FLOOR)
    : deps.readTurnOrigins({ projectId: chat.projectId, worktreeId, chatId });
}

type BotHoldableCall =
  | {
      readonly surface: 'app-action';
      readonly destination: BotChat;
      readonly key: AppAdvisorToolKey;
      readonly rawArgs: unknown;
      readonly call: BotModeCall;
    }
  | {
      readonly surface: 'native';
      readonly destination: BotChat;
      readonly toolName: string;
      readonly toolInput: unknown;
      readonly toolUseId: string;
    };

type BotPlanReclassify = (mode: BotMode) => Promise<
  | {
      readonly actionClass: BotActionClassification;
      readonly actionKey: string | null;
    }
  | 'proceed'
  | null
>;

async function decideBotClass(
  requestedChat: BotModeChat,
  callClass: BotActionClassification,
  callKey: string | null,
  deps: BotModeGateDeps,
  holdable?: BotHoldableCall,
  reclassify?: BotPlanReclassify,
  mailTurnRead = true,
): Promise<BotModeRefusal | null> {
  let chat = requestedChat;
  let actionClass = callClass;
  let actionKey = callKey;
  if (actionClass === 'read') {
    if (mailTurnRead) return null;
    let origins: TurnBotModeOrigins;
    try {
      origins = chat.origins ?? (await readChatOrigins(chat, deps));
    } catch {
      origins = TURN_BOT_MODE_EGRESS_HELD;
    }
    if (origins.kind !== 'floor' || origins.egress !== 'held') return null;
    chat = { ...chat, origins };
    actionClass = 'external';
  }
  const inChat =
    chat.withoutActingBot === true &&
    chat.worktreeId !== undefined &&
    chat.chatId !== undefined;
  const onFullAccess =
    inChat &&
    chat.changesWhenScheduleRuns !== true &&
    (await isChatOnFullAccess(chat, deps));
  if (onFullAccess === true) return null;
  let carried = false;
  let floored = false;
  const refuse = async (
    reason: BotModeRefusalReason,
    mode: BotMode | null,
    approvalId?: string,
  ): Promise<BotModeRefusal> => {
    if (typeof onFullAccess === 'object')
      reportAccessModeUnread(chat, onFullAccess.unread);
    return refusal(
      reason,
      mode,
      actionClass,
      actionKey,
      approvalId,
      carried,
      !inChat
        ? undefined
        : chat.changesWhenScheduleRuns === true
          ? floored
            ? 'schedule_floor'
            : 'schedule'
          : typeof onFullAccess === 'object'
            ? 'unread'
            : (await hasUnconfirmedFullAccess(chat, deps))
              ? 'unconfirmed'
              : floored
                ? 'floor'
                : 'chat',
    );
  };
  let botId: BotId | null = null;
  let context: WorkspaceContext;
  let effective: CarriedBotMode | null;
  try {
    let decided: BotModeChat = chat;
    if (chat.withoutActingBot === true) {
      const origins = chat.origins ?? (await readChatOrigins(chat, deps));
      if (origins.kind === 'set' && origins.origins.length === 0) return null;
      decided = { projectId: chat.projectId, origins };
    } else botId = await deps.resolveActingBot(chat.projectId);
    context = await deps.readContext(botId);
    effective = await readCarriedBotMode(decided, botId, context, deps);
  } catch (error) {
    carried = error instanceof BotModeOriginUnavailable;
    return refuse('mode_unavailable', null);
  }
  if (effective === null) return null;
  carried = effective.carried;
  floored = effective.floored === true;
  if (reclassify !== undefined) {
    const planned = await reclassify(effective.mode);
    if (planned === 'proceed') return null;
    if (planned !== null) {
      actionClass = planned.actionClass;
      actionKey = planned.actionKey;
    }
  }
  const decision = classDecision(actionClass, effective.mode, deps);
  if (decision === ALLOW) return null;
  if (decision === ASK) {
    if (
      holdable?.surface === 'app-action' &&
      holdable.call.grant?.key === holdable.key &&
      holdable.call.grant.args === holdable.rawArgs
    )
      return null;
    if (
      holdable?.surface === 'app-action' &&
      botId !== null &&
      isBotUploadActionKey(actionKey)
    )
      return null;
    const excepted =
      botId !== null &&
      exceptionMayLift(actionClass, actionKey, effective) &&
      !effective.startedByBot &&
      (await isAlwaysAllowed(
        deps.exceptions,
        botId,
        actionKey,
        context,
        actionClass,
      ));
    if (excepted) return null;
    if (
      holdable === undefined ||
      botId === null ||
      (holdable.surface === 'app-action' && actionClass === 'shell')
    )
      return refuse('needs_approval', effective.mode);
    const held = await resolveHeldCall(
      { holdable, actionClass, actionKey, botId, context },
      effective.mode,
      deps,
    );
    if (held.reason === 'admitted') return null;
    return refuse(held.reason, effective.mode, held.approvalId);
  }
  return refuse(
    actionClass === 'unclassified' ? 'unclassified' : 'blocked',
    effective.mode,
  );
}

export interface BotUploadRoute {
  readonly botId: BotId;
  readonly context: WorkspaceContext;
  readonly contextKey: string;
  readonly mode: BotMode;
  readonly actionClass: Exclude<BotActionClassification, 'unclassified'>;
  readonly modeAllows: boolean;
  readonly rulesMayLift: boolean;
}

export async function botUploadRoute(
  chat: BotChat & { readonly origins?: TurnBotModeOrigins },
  actionKey: BotUploadActionKey,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<BotUploadRoute | 'blocked' | 'unavailable' | null> {
  if (!switchOn(() => deps.isEnabled()) || !isBotProjectId(chat.projectId))
    return null;
  const actionClass = classifyBotAction('dispatch_action', { type: actionKey });
  if (actionClass === 'unclassified') return 'unavailable';
  try {
    const botId = await deps.resolveActingBot(chat.projectId);
    const context = await deps.readContext(botId);
    const effective = await readCarriedBotMode(chat, botId, context, deps);
    const decision = classDecision(actionClass, effective.mode, deps);
    if (decision === BLOCK) return 'blocked';
    const excepted =
      decision === ASK &&
      exceptionMayLift(actionClass, actionKey, effective) &&
      !effective.startedByBot &&
      (await isAlwaysAllowed(
        deps.exceptions,
        botId,
        actionKey,
        context,
        actionClass,
      ));
    return {
      botId,
      context,
      contextKey: botApprovalContextKey(
        botId,
        chat,
        context,
        await deps.readAccountId(),
      ),
      mode: effective.mode,
      actionClass,
      modeAllows: decision === ALLOW || excepted,
      rulesMayLift:
        !effective.startedByBot &&
        (decision === ALLOW ||
          (decision === ASK && !botModeOrgLimitHoldsExceptions(effective))),
    };
  } catch {
    return 'unavailable';
  }
}

export function botModeAllowsGrant(
  actionClass: BotActionClassification,
  mode: BotMode,
): boolean {
  return BOT_MODE_MATRIX[actionClass][mode] !== BLOCK;
}

async function storedCall(
  key: AppAdvisorToolKey,
  rawArgs: unknown,
  call: BotModeCall,
): Promise<BotApprovalRequest['call']> {
  let value: unknown = rawArgs ?? {};
  if (key === 'dispatch_action') {
    const parsed = dispatchActionSchema.parse(rawArgs);
    const action = call.canonicalizeAction
      ? await call.canonicalizeAction(parsed.action)
      : parsed.action;
    value = { action };
  }
  return asStoredCall(value);
}

type HeldReason =
  | Extract<
      BotModeRefusalReason,
      | 'awaiting_approval'
      | 'approved_use_run'
      | 'declined'
      | 'approval_unavailable'
    >
  | 'admitted';

async function resolveHeldCall(
  held: {
    readonly holdable: BotHoldableCall;
    readonly actionClass: BotActionClassification;
    readonly actionKey: string | null;
    readonly botId: BotId;
    readonly context: WorkspaceContext;
  },
  mode: BotMode,
  deps: BotModeGateDeps,
): Promise<{ reason: HeldReason; approvalId?: string }> {
  const unavailable = { reason: 'approval_unavailable' } as const;
  const { holdable } = held;
  const native = holdable.surface === 'native';
  const actionKey = native
    ? `${BOT_NATIVE_ACTION_KEY_PREFIX}${holdable.toolName}`
    : held.actionKey;
  if (actionKey === null) return unavailable;
  const toolKey = native ? holdable.toolName : holdable.key;
  const toolUseId = native
    ? holdable.toolUseId
    : (holdable.call.toolUseId ?? null);
  let request: BotApprovalRequest;
  let real: BotApprovalRequest['call'];
  try {
    real = native
      ? storedNativeCall(holdable.toolName, holdable.toolInput)
      : await storedCall(holdable.key, holdable.rawArgs, holdable.call);
    const chat = {
      projectId: holdable.destination.projectId,
      worktreeId: holdable.destination.worktreeId,
      chatId: holdable.destination.chatId,
    };
    const stored = await hideForDaemonTurn(chat, real);
    request = BotApprovalRequestSchema.parse({
      botId: held.botId,
      chat,
      surface: holdable.surface,
      toolKey,
      actionKey,
      actionClass: held.actionClass,
      fingerprint: native
        ? heldCallFingerprint(toolKey, real, stored)
        : botCallFingerprint(toolKey, stored),
      contextKey: botApprovalContextKey(
        held.botId,
        chat,
        held.context,
        await deps.readAccountId(),
      ),
      context:
        held.context.kind === 'organization'
          ? {
              kind: 'organization',
              organizationId: held.context.organizationId,
            }
          : { kind: 'personal' },
      requestedMode: mode,
      call: stored,
    });
  } catch {
    return unavailable;
  }
  let result: BotApprovalResolveResult | BotApprovalRouteFailure;
  try {
    result = await deps.approvals.resolve(request, toolUseId);
  } catch {
    return unavailable;
  }
  if (!native && (result.kind === 'awaiting' || result.kind === 'approved'))
    keepRealCall(result.approvalId, real, request.call);
  switch (result.kind) {
    case 'awaiting':
      return { reason: 'awaiting_approval', approvalId: result.approvalId };
    case 'approved':
      return native
        ? unavailable
        : { reason: 'approved_use_run', approvalId: result.approvalId };
    case 'declined':
      return { reason: 'declined', approvalId: result.approvalId };
    case 'claimed':
      return native ? { reason: 'admitted' } : unavailable;
    default:
      return unavailable;
  }
}

function isShellEnforced(deps: BotModeGateDeps): boolean {
  return deps.isEnabled() && deps.isShellEnabled();
}

export function botModeGovernsTerminalTurns(): boolean {
  return switchOn(() => isShellEnforced(DEFAULT_DEPS));
}

function decidedFields(
  decider: 'bot' | 'turn',
): Pick<BotModeChat, 'withoutActingBot'> {
  return decider === 'turn' ? { withoutActingBot: true } : {};
}

function isEmptyOrigins(origins: TurnBotModeOrigins): boolean {
  return origins.kind === 'set' && origins.origins.length === 0;
}

export const CANOPY_CLAUDE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...APP_ADVISOR_TOOL_ENTRIES.map((entry) => entry.claudeToolName),
  buildInjectedToolNamesForBrand(BRAND).claude.askUserQuestion,
]);
const CANOPY_TERMINAL_TOOL_NAMES: ReadonlySet<string> = new Set(
  APP_ADVISOR_TOOL_ENTRIES.map(
    (entry) => `mcp__canopy_app_advisor__${entry.displayName}`,
  ),
);

export function botModeToolRefusal(
  chat: TurnOriginsChat &
    BotModeCaller & {
      readonly cwd?: string;
      readonly terminal?: boolean;
      readonly toolUseId?: string;
    },
  toolName: string,
  toolInput: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> | null {
  if (CANOPY_CLAUDE_TOOL_NAMES.has(toolName)) return null;
  if (chat.terminal === true && CANOPY_TERMINAL_TOOL_NAMES.has(toolName))
    return null;
  const decider = turnDecides(chat);
  if (decider === 'none') return null;
  if (decider === 'turn' && WORKTREE_CANOPY_CLAUDE_TOOL_NAMES.has(toolName))
    return null;
  const enforced = switchOn(() => isShellEnforced(deps));
  if (!enforced && decider !== 'bot') return null;
  return (async () => {
    let actionClass: BotActionClassification;
    try {
      actionClass = await classifyBotNativeTool(toolName, toolInput, chat.cwd);
    } catch {
      actionClass = 'shell';
    }
    const destination = {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
    };
    if (!enforced)
      return (
        (
          await heldTurnRefusal(
            destination,
            actionClass,
            null,
            isMailTurnNativeRead(toolName, toolInput),
            deps,
          )
        )?.error.message ?? null
      );
    const { toolUseId } = chat;
    const refusal = await decideBotClass(
      { ...destination, ...decidedFields(decider) },
      actionClass,
      null,
      deps,
      toolUseId === undefined || toolUseId === ''
        ? undefined
        : { surface: 'native', destination, toolName, toolInput, toolUseId },
      undefined,
      isMailTurnNativeRead(toolName, toolInput),
    );
    return refusal?.error.message ?? null;
  })();
}

export function botModeWatchRefusal(
  watcher: Partial<TurnOriginsChat> & {
    readonly projectId: string;
    readonly botModeOrigins: unknown;
  },
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> | null {
  if (!isShellEnforced(deps)) return null;
  const decider = turnDecides({
    projectId: watcher.projectId,
    chatTurn: watcher.botModeOrigins !== undefined,
  });
  if (decider === 'none') return null;
  const origins = stampedBotModeOrigins(watcher.botModeOrigins);
  if (decider === 'turn' && isEmptyOrigins(origins)) return null;
  const { projectId, worktreeId, chatId } = watcher;
  return decideBotClass(
    { projectId, worktreeId, chatId, origins, ...decidedFields(decider) },
    'shell',
    'tool:watch_command',
    deps,
  ).then((refusal) => refusal?.error.message ?? null);
}

const PER_CALL_GATED_HARNESSES: ReadonlySet<string> = new Set([
  'claude',
  'cursor',
  'copilot',
  'opencode',
]);

const HOOK_ORIGIN_UNVERIFIED =
  "This hook couldn't verify who started it, so this model can't run it. Run the hook manually from the Hooks panel.";

function unverifiedHookOrigin(): CanopyOperationError {
  return new CanopyOperationError({
    kind: 'permission_denied',
    message: HOOK_ORIGIN_UNVERIFIED,
    details: { reason: 'hook_origin_unverified' },
    retry: { kind: 'never' },
  });
}

export function botModeHarnessRefusal(
  request: ChatSendMessageRequest,
  harness: string | (() => Promise<string>),
  caller: Pick<BotModeCaller, 'chatTurn'> & { configuredHook?: boolean },
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> | null {
  if (typeof harness === 'string' && PER_CALL_GATED_HARNESSES.has(harness))
    return null;
  const { projectId } = request;
  const decider = turnDecides({ projectId, chatTurn: caller.chatTurn });
  if (decider === 'none') return null;
  const resumes =
    request.resumesInterruptedTurn === true || request.autoResume !== undefined;
  if (!switchOn(() => isShellEnforced(deps)))
    return decider === 'bot' &&
      (resumes || requestTurnBotModeOrigins(request).kind === 'floor')
      ? heldSendRefusal(request, harness, resumes, deps)
      : null;
  const origins = resumes ? undefined : requestTurnBotModeOrigins(request);
  const bot = decider === 'bot';
  const hook = caller.configuredHook === true && !resumes;
  const startedByNobody =
    hook &&
    request.botModeOrigins === undefined &&
    request.agentSenderProvenance === undefined &&
    !requestHoldsEgress(request);
  if (
    !bot &&
    (startedByNobody || (origins !== undefined && isEmptyOrigins(origins)))
  )
    return null;
  return (async () => {
    if (typeof harness !== 'string' && (await looksUpPerCallGated(harness)))
      return null;
    const onFullAccess =
      !bot && !hook && (await isSendOnFullAccess(request, deps));
    if (onFullAccess === true) return null;
    const unread = typeof onFullAccess === 'object' ? onFullAccess : undefined;
    let effective: CarriedBotMode | null;
    try {
      const botId = bot ? await deps.resolveActingBot(projectId) : null;
      effective = await readCarriedBotMode(
        origins === undefined
          ? {
              projectId,
              worktreeId: request.worktreeId,
              chatId: request.chatId,
            }
          : { projectId, origins, ...(hook && { strictPolicy: true }) },
        botId,
        await deps.readContext(botId),
        deps,
      );
    } catch (error) {
      if (unread) {
        reportAccessModeUnread(request, unread.unread);
        return `The mode of a Bot that started this work couldn't be read, and this chat's access mode couldn't be confirmed, so this model can't run it. Nothing ran. ${CHAT_UNREAD_LIFT}`;
      }
      return bot
        ? refusalMessage(
            'mode_unavailable',
            null,
            undefined,
            undefined,
            error instanceof BotModeOriginUnavailable,
          )
        : hook
          ? "This hook couldn't verify the Bot's access settings. Check the Bot's settings and try again."
          : `The mode of a Bot that started this work couldn't be read, so this model can't run it. Nothing ran. ${CHAT_LIFT}`;
    }
    if (effective === null) return null;
    const { mode } = effective;
    if (mode === 'autopilot') return null;
    if (bot) return belowAutopilotRefusal(effective);
    if (hook && effective.floored) throw unverifiedHookOrigin();
    if (hook)
      return `This hook is limited to ${BOT_MODE_LABELS[mode]} by a Bot that started it. Choose a Claude model in the hook settings.`;
    if (unread) {
      reportAccessModeUnread(request, unread.unread);
      return `${CHAT_UNREAD} With this model that limit allows nothing. Nothing ran. ${CHAT_UNREAD_LIFT}`;
    }
    return effective.floored === true
      ? `The Bots that started this work couldn't be read, so this model can't run it. Nothing ran. ${CHAT_FLOOR_LIFT}`
      : `This work is limited to ${BOT_MODE_LABELS[mode]}, the Bot mode of a Bot that started it. With this model that limit allows nothing, so choose a Claude model. Nothing ran. ${CHAT_LIFT}`;
  })();
}

function belowAutopilotRefusal({
  mode,
  carried,
  floored,
  orgMaxMode,
}: Pick<
  CarriedBotMode,
  'mode' | 'carried' | 'floored' | 'orgMaxMode'
>): string {
  const label = BOT_MODE_LABELS[mode];
  const rule =
    'With this model a Bot runs only on Autopilot, so nothing ran. To continue, choose a Claude model';
  if (floored === true) return `This work is limited to ${label}. ${rule}.`;
  const limited = carried
    ? `This work is limited to ${label}, the Bot mode of a Bot that started it.`
    : `This Bot's mode is ${label}.`;
  if (orgMaxMode !== null && isBotModeAbove('autopilot', orgMaxMode))
    return `${limited} ${rule}. Autopilot isn't available here: an organization limit doesn't allow it, or that limit couldn't be checked.`;
  return `${limited} ${rule}, or open ${carried ? "that Bot's" : "this Bot's"} settings and set Bot mode to Autopilot.`;
}

export async function botModeDaemonHarnessRefusal(
  projectId: string,
  harness: string,
  origins: TurnBotModeOrigins,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> {
  if (PER_CALL_GATED_HARNESSES.has(harness)) return null;
  if (turnDecides({ projectId, chatTurn: true }) !== 'bot') return null;
  if (!switchOn(() => isShellEnforced(deps)))
    return origins.kind === 'floor' && origins.egress === 'held'
      ? MAIL_HARNESS_REFUSAL
      : null;
  try {
    const botId = await deps.resolveActingBot(projectId);
    const effective = await readCarriedBotMode(
      { projectId, origins },
      botId,
      await deps.readContext(botId),
      deps,
    );
    return effective.mode === 'autopilot'
      ? null
      : belowAutopilotRefusal(effective);
  } catch (error) {
    return refusalMessage(
      'mode_unavailable',
      null,
      undefined,
      undefined,
      error instanceof BotModeOriginUnavailable,
    );
  }
}

async function looksUpPerCallGated(
  harness: () => Promise<string>,
): Promise<boolean> {
  try {
    return PER_CALL_GATED_HARNESSES.has(await harness());
  } catch {
    return false;
  }
}

const MAIL_HARNESS_REFUSAL =
  "This work started from an email, so it runs at Read-only, and this model can't keep to that. Choose a Claude model. Nothing ran.";

async function heldSendRefusal(
  request: ChatSendMessageRequest,
  harness: string | (() => Promise<string>),
  resumes: boolean,
  deps: BotModeGateDeps,
): Promise<string | null> {
  if (typeof harness !== 'string' && (await looksUpPerCallGated(harness)))
    return null;
  if (requestHoldsEgress(request)) return MAIL_HARNESS_REFUSAL;
  const chat = {
    projectId: request.projectId,
    worktreeId: request.worktreeId,
    chatId: request.chatId,
  };
  let held: boolean;
  try {
    if (resumes) {
      const origins = await deps.readTurnOrigins(chat);
      held = origins.kind === 'floor' && origins.egress === 'held';
    } else
      held =
        deps.readTabHoldsEgress === undefined ||
        (await deps.readTabHoldsEgress(chat));
  } catch {
    return refusalMessage('mode_unavailable', null);
  }
  return held ? MAIL_HARNESS_REFUSAL : null;
}

const DELEGATION = 'delegation';

const WORKTREE_TOOL_CLASSES: {
  readonly [K in Exclude<CanopyInjectedToolKey, AppAdvisorToolKey>]:
    | BotActionClassification
    | typeof DELEGATION;
} = Object.freeze({
  get_git_preferences: 'read',
  search_chats: 'read',
  read_chat_excerpt: 'read',
  show_visual: 'read',
  preview_visual: 'read',
  delete_watchers: 'local-change',
  set_base_branch: 'local-change',
  start_branched_agent: 'local-change',
  delegate_task: DELEGATION,
  get_delegate_output: DELEGATION,
  inspect_delegate: DELEGATION,
  list_delegates: DELEGATION,
  stop_delegate: DELEGATION,
  manage_delegate_worktree: DELEGATION,
  message_delegate: DELEGATION,
  request_steering: DELEGATION,
  request_secrets: 'local-change',
  run_with_secrets: 'shell',
  write_secrets_file: 'shell',
});
const WORKTREE_TOOL_CLASSES_VIEW: Readonly<
  Record<string, BotActionClassification | typeof DELEGATION | undefined>
> = WORKTREE_TOOL_CLASSES;

const WORKTREE_CANOPY_CLAUDE_TOOL_NAMES: ReadonlySet<string> = new Set(
  Object.values(CANOPY_INJECTED_TOOL_REGISTRY)
    .filter(
      (entry) => WORKTREE_TOOL_CLASSES_VIEW[entry.canonicalKey] !== DELEGATION,
    )
    .map((entry) => entry.claudeToolName),
);

function ownField(value: unknown, key: string): unknown {
  return typeof value === 'object' && value !== null && hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

function worktreeDispatchedAction(
  rawArgs: unknown,
): BotActionClassInput | undefined {
  const action = ownField(rawArgs, 'action');
  const type = ownField(action, 'type');
  return typeof type === 'string'
    ? {
        type,
        action: ownField(action, 'action'),
        chatId: ownField(action, 'chatId'),
      }
    : undefined;
}

function changesWhenScheduleRuns(rawArgs: unknown): boolean {
  const action = ownField(rawArgs, 'action');
  if (ownField(action, 'type') !== 'automation.update') return false;
  const patch = ownField(action, 'patch');
  return (
    ownField(patch, 'enabled') === true ||
    ownField(patch, 'schedule') !== undefined ||
    ownField(patch, 'ifCommand') !== undefined
  );
}

export function worktreeToolBotModeRefusal(
  chat: (TurnOriginsChat & BotModeCaller) | null,
  key: CanopyInjectedToolKey,
  rawArgs: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<BotModeRefusal | null> | null {
  if (chat === null || turnDecides(chat) !== 'turn' || !deps.isEnabled())
    return null;
  const own = WORKTREE_TOOL_CLASSES_VIEW[key];
  let actionClass: BotActionClassification;
  let actionKey: string | null = `tool:${key}`;
  if (own === DELEGATION) actionClass = 'unclassified';
  else if (own !== undefined) actionClass = own;
  else if (key === 'dispatch_action') {
    const action = worktreeDispatchedAction(rawArgs);
    actionClass = classifyBotAction(key, action);
    actionKey = botActionKey(key, action);
  } else actionClass = classifyBotAction(key);
  return decideBotClass(
    {
      projectId: chat.projectId,
      worktreeId: chat.worktreeId,
      chatId: chat.chatId,
      withoutActingBot: true,
      ...(key === 'dispatch_action' &&
        changesWhenScheduleRuns(rawArgs) && {
          changesWhenScheduleRuns: true as const,
        }),
    },
    actionClass,
    actionKey,
    deps,
  );
}
