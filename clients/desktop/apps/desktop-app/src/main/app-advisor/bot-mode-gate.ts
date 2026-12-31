/**
 * Bot modes (CAN-10154): the one gate between a Bot's Canopy tool call and
 * its handler. `runAppAdvisorTool` calls it once, right after the ambient
 * Slack gate, so every tool and every dispatched action of a Bot chat passes
 * here. The class comes from the closed table in `bot-mode-action-classes`;
 * the mode is read again for every call that is not a read.
 *
 * With the rollout switch off nothing is read and nothing changes. A refusal
 * runs nothing and never echoes the call's arguments.
 *
 * A call the mode holds for the person's answer becomes one approval row
 * (CAN-10157, `resolveHeldCall`); an Approve makes it a one-shot grant that
 * only RunApprovedAction spends (`run-approved-action.ts`). A held native
 * or MCP call's grant is spent instead by the gate admitting the identical
 * call once when the Bot makes it again (CAN-10415): only its harness can
 * run it.
 *
 * A `by-plan` tool (RunCheck, CAN-10170 R7) is classed from the plan its call
 * would run. The mode is read first; the plan is resolved only when some plan
 * class could pass at that mode, so Read-only and an unreadable mode read no
 * files and run no git.
 */
import { createHash } from 'node:crypto';
import { lstat, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { BRAND } from '@canopy/brand/current';
import { botApprovalClassPhrase } from '@canopy/protocol/bots/bot-approval-phrases';
import { buildInjectedToolNamesForBrand } from '@canopy/protocol/brand';
import {
  APP_ADVISOR_TOOL_ENTRIES,
  type AppAdvisorToolKey,
} from '@canopy/desktop-shared/lib/app-advisor-tools';
import { stableStringify } from '@canopy/desktop-shared/lib/stable-hash';
import { BOT_MODE_REQUEST_TOOL } from '@canopy/desktop-shared/node/approvals/bot-mode-call';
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
  type BotMode,
  type EffectiveBotMode,
} from '@canopy/protocol/bots/bot-mode';
import {
  BOT_NATIVE_ACTION_KEY_PREFIX,
  BotApprovalRequestSchema,
  isBotModeExceptable,
  type BotApprovalClaimParams,
  type BotApprovalClaimResult,
  type BotApprovalRequest,
  type BotApprovalResolveResult,
  type BotApprovalRow,
  type BotModeException,
  type WorkerPipelineBotModeStep,
} from '@canopy/protocol/canopy-core';
import { parseBotModeOrigins } from '@canopy/protocol/bots/bot-mode-origins';
import { projectIdForBotId, type BotId } from '@canopy/protocol/chat-targets';
import type { WorkspaceContext } from '@canopy/protocol/workspace-context';
import { BOT_MODE_LABELS } from '../bots/bot-mode-instructions';
import {
  requestHoldsEgress,
  requestTurnBotModeOrigins,
  stampedBotModeOrigins,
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
import { isMailTurnNativeRead, isMailTurnToolRead } from './bot-mode-mail-turn';

export type BotModeDecision = 'allowed' | 'needs_approval' | 'blocked';

const ALLOW = 'allowed';
const ASK = 'needs_approval';
const BLOCK = 'blocked';

function row(
  readOnly: BotModeDecision,
  asksFirst: BotModeDecision,
  decidesSmallThings: BotModeDecision,
): Readonly<Record<BotMode, BotModeDecision>> {
  return Object.freeze({
    'read-only': readOnly,
    'asks-first': asksFirst,
    'decides-small-things': decidesSmallThings,
    autopilot: ALLOW,
  });
}

/**
 * What each mode does with each class (CAN-10150). Autopilot allows every
 * class. `shell` is the one seam for S4 (CAN-10155): until it supplies its
 * decision by argument, arbitrary commands run only on Autopilot.
 */
export const BOT_MODE_MATRIX: Readonly<
  Record<BotActionClassification, Readonly<Record<BotMode, BotModeDecision>>>
> = Object.freeze({
  read: row(ALLOW, ALLOW, ALLOW),
  'local-change': row(BLOCK, ASK, ALLOW),
  external: row(BLOCK, ASK, ALLOW),
  merge: row(BLOCK, ASK, ASK),
  'send-message': row(BLOCK, ASK, ASK),
  'share-settings-delete': row(BLOCK, ASK, ASK),
  shell: row(BLOCK, BLOCK, BLOCK),
  unclassified: row(BLOCK, BLOCK, BLOCK),
});

/**
 * The `shell` row while shell enforcement is on (CAN-10155): every shell call
 * below Autopilot needs the person's approval, and Read-only blocks it.
 */
export const BOT_MODE_SHELL_ROW = row(BLOCK, ASK, ASK);

/**
 * "Always allow" for one Bot and one action in one workspace context
 * (CAN-10157 S6d). The gate asks only where R9 lets an exception lift
 * "needs approval" ({@link exceptionMayLift}).
 */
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

/**
 * The exceptions the store saved for Always allow answers. An exception
 * matches only its Bot, its action key, the class that key had when it was
 * granted (a later build that reclasses the key asks again) and the exact
 * workspace context it was granted in; a read that fails (`null` or a
 * throw) matches nothing.
 */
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

/** The approvals store's ops, as main reaches them (CAN-10157 S6b). */
export interface BotModeApprovals {
  resolve(
    request: BotApprovalRequest,
    toolUseId: string | null,
  ): Promise<BotApprovalResolveResult | BotApprovalRouteFailure>;
  /** The chat's rows, or null when approvals can't be read. */
  list(chat: BotChat): Promise<readonly BotApprovalRow[] | null>;
  claim(
    params: BotApprovalClaimParams,
  ): Promise<BotApprovalClaimResult | BotApprovalRouteFailure>;
}

/** The Bot chat a call comes from: the route's own destination. */
export interface BotChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface BotModeGateDeps {
  readonly isEnabled: () => boolean;
  /** Shell enforcement (CAN-10155): true only with `isEnabled` also on. */
  readonly isShellEnabled: () => boolean;
  /**
   * The Bot acting for a chat in `projectId`. Rejects for a project that is
   * not a Bot's, and for an unknown, deleted or archived Bot.
   */
  readonly resolveActingBot: (projectId: string) => Promise<BotId>;
  /**
   * The context `botId`'s own turn reads its mode, Always allow and approval
   * key in (CAN-10681 rule G): its decided scope, else, and with no acting
   * Bot, the workspace context selected now.
   */
  readonly readContext: (botId: BotId | null) => Promise<WorkspaceContext>;
  readonly readMode: (
    botId: BotId,
    context: WorkspaceContext,
  ) => Promise<EffectiveBotMode>;
  readonly exceptions: BotModeExceptions;
  /** The signed-in account's id, or null when signed out. */
  readonly readAccountId: () => Promise<string | null>;
  readonly approvals: BotModeApprovals;
  /**
   * The Bots that started the turn running in a chat (CAN-10162 R2), read
   * from its durable state at each call; resolves the floor when unreadable.
   */
  readonly readTurnOrigins: (
    chat: TurnOriginsChat,
  ) => Promise<TurnBotModeOrigins>;
  /**
   * Whether a chat's tab keeps an input that holds egress (CAN-10525), for
   * a send the turn reader can't see yet. Absent: it does.
   */
  readonly readTabHoldsEgress?: (chat: TurnOriginsChat) => Promise<boolean>;
  /**
   * The access mode a chat that is not a Bot's runs at now, as its
   * session applies it; null when unknown. Full access there lifts the
   * limit of the Bots that started its turn. Absent: unknown.
   */
  readonly readChatAccessMode?: (
    chat: TurnOriginsChat,
  ) => Promise<ApprovalMode | null>;
  /**
   * Whether a chat that is not a Bot's is saved at Full access while its
   * live entry says less and no switch is in flight, read only to word a
   * refusal there: the refusal then says the grant couldn't be confirmed
   * instead of asking for it. Never a grant. A narrower live mode a switch
   * or a session cap explains is not this. Absent: never.
   */
  readonly isFullAccessUnconfirmed?: (
    chat: TurnOriginsChat,
  ) => Promise<boolean>;
  /**
   * The access mode the turn a send starts will run at: the chat's saved
   * mode, bounded by its live and pending mode and narrowed by the send and
   * what it was admitted against. For checks made before the turn's
   * session exists. Absent: unknown.
   */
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
  readMode: async (botId, context) =>
    (await import('../bots/bot-owner-scope')).readBotModeNoLift(botId, context),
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
  readTabHoldsEgress: async (chat) =>
    (await import('../bots/bot-mode-origins')).readTabHoldsEgress(chat),
  readChatAccessMode: async (chat) => {
    const { projectId, worktreeId, chatId } = chat;
    const live = await import('../approvals/live-approval-modes');
    // Every send and every switch writes the live entry, so a chat has none
    // only while nothing in this run of the app has applied its mode: a
    // terminal restored with its saved mode, or a chat no turn has run in
    // since launch. Either runs at its saved mode. A switch writes its
    // pending mode before anything else, so while one is in flight the live
    // entry (or none) decides, and a widening never applies before it
    // lands; a narrowing also writes the live entry at once. The result is
    // still bounded by a pending narrowing and the session's applied mode.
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
    // Every live, pending and saved approval change advances this revision,
    // so a refused call an agent retries reads nothing again until one does.
    const revision = live.getApprovalAuthorityRevision();
    const key = `${projectId}:${worktreeId}:${chatId}`;
    const known = unconfirmedByChat.get(key);
    if (known?.revision === revision) return known.unconfirmed;
    const liveMode = live.getLiveApprovalMode(projectId, worktreeId, chatId);
    // A switch in flight, no entry (the saved mode was read already), or a
    // Full access entry the session's cap narrowed: none is unconfirmed.
    const unconfirmed =
      live.getPendingApprovalMode(projectId, worktreeId, chatId) ===
        undefined &&
      liveMode !== undefined &&
      liveMode !== 'full-access' &&
      (await readSavedChatApprovalMode(chat)) === 'full-access';
    // A change during the read leaves the result unremembered.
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
      ).resolveChatTurnApprovalAuthority(request, { checkAdmission: false })
    ).approvalMode,
};

/**
 * A chat's saved access mode, or its default when it has none; undefined
 * when its tab isn't found. A read that fails rejects.
 */
async function readSavedChatApprovalMode({
  projectId,
  worktreeId,
  chatId,
}: TurnOriginsChat): Promise<ApprovalMode | undefined> {
  const { readChatTabsFile } = await import('../lib/chat-tabs-reader');
  const tab = (
    await readChatTabsFile(projectId, worktreeId, { chatIds: [chatId] })
  ).tabs.find((candidate) => candidate.id === chatId);
  if (tab === undefined) return undefined;
  const { resolvePersistedApprovalMode } =
    await import('../lib/approval-mode-resolution');
  return resolvePersistedApprovalMode(projectId, worktreeId, tab.approvalMode);
}

/**
 * Each chat's last unconfirmed Full access answer, at the approval
 * authority revision it was read at; the oldest chat is dropped first.
 */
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

/**
 * Logs that a chat saved at Full access was limited because its live mode
 * said less. Called once per chat per approval authority revision, when
 * that answer is first read.
 */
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

/**
 * Whether the turn `request` starts will run at Full access (a harness
 * without a per-call check is decided once, before its session exists). A
 * mode that can't be read keeps the limit.
 */
async function isSendOnFullAccess(
  request: ChatSendMessageRequest,
  deps: BotModeGateDeps,
): Promise<boolean> {
  if (deps.readSendAccessMode === undefined) return false;
  try {
    return (await deps.readSendAccessMode(request)) === 'full-access';
  } catch {
    return false;
  }
}

/**
 * Whether a chat that the calling turn starts must begin no higher than
 * Accept edits (CAN-10431): a Bot below Autopilot acts in the calling chat
 * or started its turn, and a new chat on Full access would lift that Bot's
 * limit without the person choosing it. A mode that can't be read caps it.
 */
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
    const effective = await readCarriedBotMode(
      {
        projectId: caller.projectId,
        worktreeId: caller.worktreeId,
        chatId: caller.chatId,
      },
      botId,
      await deps.readContext(botId),
      deps,
    );
    return effective !== null && effective.mode !== 'autopilot';
  } catch {
    return true;
  }
}

/**
 * The mode a chat the calling turn starts begins in: `mode`, or Accept
 * edits in place of Full access when {@link botModeCapsStartedChat} caps
 * it. Any other mode is kept and nothing is read.
 */
export async function botModeStartedChatMode(
  mode: ApprovalMode,
  caller: (TurnOriginsChat & BotModeCaller) | null | undefined,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<ApprovalMode> {
  if (mode !== 'full-access') return mode;
  return (await botModeCapsStartedChat(caller, deps)) ? 'auto' : mode;
}

/**
 * Whether a chat that is not a Bot's runs at Full access now. Full access
 * is the person's own grant for that chat, so it replaces the limit of any
 * Bot that started its turn. A mode that can't be read keeps the limit.
 */
async function isChatOnFullAccess(
  chat: Partial<TurnOriginsChat>,
  deps: BotModeGateDeps,
): Promise<boolean> {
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
  } catch {
    return false;
  }
}

/**
 * Whether a chat that is not a Bot's has an unconfirmed Full access grant
 * ({@link BotModeGateDeps.isFullAccessUnconfirmed}), for wording its
 * refusal only. One that can't be read has none.
 */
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

/**
 * A `by-plan` call's plan, resolved at most once per call. A plan that does
 * not resolve (`ok: false`) runs nothing: its handler answers with the
 * plan's own fixed refusal.
 */
export type BotPlanSource = () => Promise<
  { readonly ok: true; readonly plan: BotActionPlan } | { readonly ok: false }
>;

export type BotModeRefusalReason =
  | 'blocked'
  /** No request can be made from here (CAN-10415 R7). */
  | 'needs_approval'
  | 'unclassified'
  | 'mode_unavailable'
  /** CAN-10157: the call waits for the person's answer. */
  | 'awaiting_approval'
  /** CAN-10157: approved; RunApprovedAction runs the stored call. */
  | 'approved_use_run'
  | 'declined'
  /** CAN-10157: the request couldn't be saved or read. */
  | 'approval_unavailable';

export interface BotModeRefusal {
  readonly ok: false;
  readonly error: {
    readonly code: 'bot_mode_refused';
    readonly reason: BotModeRefusalReason;
    readonly mode: BotMode | null;
    readonly actionClass: BotActionClassification;
    /** A table constant (type, git action or tool), never call input. */
    readonly actionKey: string | null;
    /** Store-generated (CAN-10157), never call input. */
    readonly approvalId?: string;
    /**
     * A workflow step's refusal (CAN-10162 R5): the Bot whose current mode
     * decided, the lowest of the run's set; null when none did alone.
     */
    readonly botId?: BotId | null;
    readonly retryable: false;
    readonly message: string;
  };
}

/**
 * One fixed sentence per reason, built only from the mode's label, the
 * closed class phrase table and a store-generated approval id. `carried`
 * (CAN-10162): the mode that decided is a Bot's that started this work.
 */
function refusalMessage(
  reason: BotModeRefusalReason,
  mode: BotMode | null,
  actionClass: BotActionClassification = 'unclassified',
  approvalId = '',
  carried = false,
): string {
  const text = ownRefusalMessage(reason, mode, actionClass, approvalId);
  return carried
    ? text
        .replace('This Bot is on', 'This work is limited to')
        .replace("This Bot's mode", 'The mode of a Bot that started this work')
    : text;
}

/**
 * What lifts a Bot's limit on a chat that is not a Bot's: a higher mode on
 * the Bot that started the work, or the chat's own Full access, which also
 * skips every approval and safety rule in the chat, so it comes second.
 */
const CHAT_LIFT =
  "To allow it, the person can raise that Bot's mode from the mode badge in its chat header, or switch this chat to Full access, which lifts every limit in this chat.";

/** What lifts the Read-only floor on such a chat: no Bot's mode does. */
const CHAT_FLOOR_LIFT =
  'To allow it, the person can switch this chat to Full access, which lifts every limit in this chat.';

/** The sentence for a turn whose starting Bots couldn't be read. */
const CHAT_FLOOR =
  "The Bots that started this work couldn't be read, so only reads are allowed now.";

/**
 * The refusal in a chat saved at Full access whose live mode says less for
 * no reason a switch or a session cap explains: asking for Full access
 * would send the person in circles, so it names the switch that applies the
 * saved grant again. Only for a limit, never for a mode that can't be read.
 */
const CHAT_UNCONFIRMED =
  "This chat is set to Full access, but that couldn't be confirmed for this call, so the Bots that started this work still limit it. The call didn't run. To apply Full access again, the person can switch this chat to another access mode and back to Full access.";

/**
 * How a refusal in a chat that is not a Bot's reads: `floor` when the Bots
 * that started its turn couldn't be read, so no Bot's mode is to blame, and
 * `unconfirmed` when the chat's Full access grant couldn't be confirmed
 * ({@link BotModeGateDeps.isFullAccessUnconfirmed}). Any other refusal in an
 * unconfirmed chat reads as its turn would have otherwise: floored or not.
 */
type ChatRefusalVoice = 'chat' | 'floor' | 'unconfirmed';

/**
 * The refusal in a chat that is not a Bot's, whose turn a Bot started
 * (CAN-10162 C4): no approval can be asked for there, so it names what
 * limits the work and the two settings that lift it.
 */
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
  if (voice === 'floor' && limits)
    return `${CHAT_FLOOR} The call didn't run. ${CHAT_FLOOR_LIFT}`;
  const limited =
    mode === null
      ? 'This work is limited by the Bot mode of a Bot that started it'
      : `This work is limited to ${BOT_MODE_LABELS[mode]}, the Bot mode of a Bot that started it`;
  switch (reason) {
    case 'blocked':
      return `${limited}, which doesn't allow this action. The call didn't run. ${CHAT_LIFT}`;
    case 'needs_approval':
      return `${limited}, so this action needs the person's approval, which this chat can't ask for. The call didn't run; continue without it. ${CHAT_LIFT}`;
    case 'unclassified':
      return `${limited}, and this action is allowed only on Autopilot. The call didn't run. ${CHAT_LIFT}`;
    case 'mode_unavailable':
      return `The mode of a Bot that started this work couldn't be read, so only reads are allowed now. The call didn't run. ${CHAT_LIFT}`;
    default:
      return refusalMessage(reason, mode, actionClass, approvalId, true);
  }
}

function ownRefusalMessage(
  reason: BotModeRefusalReason,
  mode: BotMode | null,
  actionClass: BotActionClassification,
  approvalId: string,
): string {
  const label = mode === null ? '' : BOT_MODE_LABELS[mode];
  const phrase = botApprovalClassPhrase(actionClass);
  switch (reason) {
    case 'awaiting_approval':
      return `This Bot is on ${label}, so ${phrase} waits for the person's approval. Don't retry it or work around it; continue with work that doesn't depend on it, or end your turn. You'll get a message when they answer.`;
    case 'approved_use_run':
      return `The person approved ${phrase}. Call RunApprovedAction with approvalId ${approvalId} to run it once; this call didn't run.`;
    case 'declined':
      return `The person declined ${phrase}. Don't retry it; continue without it.`;
    case 'approval_unavailable':
      return `This Bot is on ${label}, so ${phrase} needs the person's approval, and the request couldn't be saved. The call didn't run; check the current state before retrying.`;
    case 'blocked':
      return `This Bot is on ${label}, which doesn't allow this action. The call didn't run.`;
    case 'needs_approval':
      return `This Bot is on ${label}, so this action needs the person's approval, and it can't be requested from here. The call didn't run; continue without it, or ask the person to do it or to change the Bot's mode.`;
    case 'unclassified':
      return `This Bot is on ${label}, and this action is allowed only on Autopilot. The call didn't run.`;
    case 'mode_unavailable':
      return "This Bot's mode couldn't be read, so only reads are allowed now. The call didn't run.";
  }
}

function hasOwn(table: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(table, key);
}

/**
 * The call's key in the class tables, or null when the tables don't name it.
 * A `by-plan` tool's key says whether its plan was trusted, so an exception
 * for a trusted plan never covers an untrusted one.
 */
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

/**
 * R9, the one place it is decided (CAN-10157 S6d): whether an exception may
 * lift this "needs approval". Never for a class Always allow can't cover
 * (`shell`, `unclassified`, an untrusted plan's key), never while the
 * organization caps the mode, and in an organization only while its maximum
 * is unset or Autopilot. A maximum that could not be read is the unknown
 * policy's, so it never lifts.
 */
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

/**
 * R9's organization half: true while the organization caps the mode, or its
 * maximum is set below Autopilot or could not be read. An exception then
 * lifts nothing, and the "Waiting for you" row says so (CAN-10159 U7).
 */
export function botModeOrgLimitHoldsExceptions(
  effective: EffectiveBotMode,
): boolean {
  return (
    effective.cappedByOrg ||
    (effective.orgMaxMode !== null && effective.orgMaxMode !== 'autopilot')
  );
}

/**
 * CAN-10159 U6: whether the gate would let a call of `actionClass` and
 * `actionKey` run now without asking: the mode allows the class, or an
 * exception lifts its "needs approval". The same decision as the gate's,
 * from the same mode and exceptions.
 */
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

/** How this one call reaches the gate (CAN-10157). */
export interface BotModeCall {
  /** The provider's id for this call; without one nothing is claimed. */
  readonly toolUseId?: string;
  /** Pins a dispatched action's worktree names to ids, as its handler does. */
  readonly canonicalizeAction?: <A extends { readonly type: string }>(
    action: A,
  ) => Promise<A>;
  /**
   * Set only by RunApprovedAction, in main, for the stored call it claimed:
   * the gate lets exactly this key and args object past "needs approval".
   */
  readonly grant?: BotModeGrant;
  /** A `by-plan` tool's plan, resolved at most once (CAN-10170 R7). */
  readonly plan?: BotPlanSource;
}

export interface BotModeGrant {
  readonly key: AppAdvisorToolKey;
  readonly args: unknown;
}

/** What `mode` does with `actionClass`, with the shell row when it is on. */
function classDecision(
  actionClass: BotActionClassification,
  mode: BotMode,
  deps: Pick<BotModeGateDeps, 'isShellEnabled'>,
): BotModeDecision {
  return actionClass === 'shell' && deps.isShellEnabled()
    ? BOT_MODE_SHELL_ROW[mode]
    : BOT_MODE_MATRIX[actionClass][mode];
}

/** True when every class a plan can have is blocked at this mode. */
function everyPlanClassBlocked(mode: BotMode, deps: BotModeGateDeps): boolean {
  return Object.values(BOT_PLAN_CLASSES).every(
    (cls) => classDecision(cls, mode, deps) === BLOCK,
  );
}

/**
 * The refusal for a Bot call its mode doesn't allow, or null to proceed. With
 * the rollout switch off only a turn that holds egress is decided
 * ({@link heldTurnRefusal}, CAN-10525), and a read it allows, or RunCheck,
 * returns null at once. With the switch on: a DispatchAction call whose
 * arguments don't parse proceeds, since its handler answers with invalid
 * arguments and runs nothing; RunApprovedAction proceeds, since its handler
 * decides by the stored call's class; a `by-plan` call without
 * `call.plan`, or whose plan is not needed at this mode, is `shell`.
 */
export function botModeRefusal(
  destination: BotChat,
  key: AppAdvisorToolKey,
  rawArgs: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
  call: BotModeCall = {},
): Promise<BotModeRefusal | null> | null {
  if (switchOn(() => deps.isEnabled()))
    return enabledBotModeRefusal(destination, key, rawArgs, call, deps);
  // With the switch off RunCheck's route answers "unavailable" for this
  // null and runs nothing (CAN-10170 R7).
  if (key === 'run_check') return null;
  const action =
    key === 'dispatch_action'
      ? dispatchActionSchema.safeParse(rawArgs).data?.action
      : undefined;
  const actionClass = classifyBotAction(key, action);
  // An allowed read stays sync: it reads nothing, as with the switch on.
  if (actionClass === 'read' && isMailTurnToolRead(key)) return null;
  return heldTurnRefusal(
    destination,
    actionClass,
    botActionKey(key, action),
    false,
    deps,
  );
}

/**
 * A switch read for a gate entry: one that throws reads as off (CAN-10525),
 * which keeps a held turn's floor ({@link heldTurnRefusal}).
 */
function switchOn(read: () => boolean): boolean {
  try {
    return read();
  } catch {
    return false;
  }
}

/**
 * CAN-10525: a call in a Bot's chat while Bot modes enforcement for its
 * surface is off. A turn that holds egress (a Gmail event's tab, CAN-10502)
 * still runs only what its floor allows, a read the mail-turn allow-list
 * names; anything else is refused there. Every other turn proceeds, as with
 * the switch off. Read at each call, so turning a switch off mid-turn never
 * lifts the hold. No approval is asked for or claimed: that routing is off
 * with the switch. A reader that fails decides as with the switches on: a
 * read proceeds, anything else is refused.
 */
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
    return actionClass === 'read'
      ? null
      : refusal('mode_unavailable', null, actionClass, actionKey);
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
    // A `by-plan` call (RunCheck) is never held: RunApprovedAction would
    // class its stored call without a plan, as `shell`, which it can't run.
    isByPlanBotTool(key)
      ? undefined
      : { surface: 'app-action', destination, key, rawArgs, call },
    plan !== undefined && isByPlanBotTool(key)
      ? async (mode) => {
          if (everyPlanClassBlocked(mode, deps)) return null;
          // A source that throws leaves the call `shell`.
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

/** The origin Bot named a Bot that is deleted, archived or unknown. */
class BotModeOriginUnavailable extends Error {}

/**
 * The mode a call in `chat` runs under (CAN-10162 R1): the lowest of the
 * acting Bot's own mode and the current mode of every Bot that started the
 * chat's turn, each read now in `context`. `carried`: an origin's mode, or
 * the floor, decided; `startedByBot`: another Bot or the floor limits the
 * work, so no one Bot's exception lifts it. An origin Bot that no longer
 * exists rejects with {@link BotModeOriginUnavailable}. A decision for
 * work a turn armed earlier (a watcher's command) passes the set it stamped
 * instead of the chat's ids (CAN-10162 C3). With no acting Bot (a worktree
 * chat, C4) the origins alone decide, and an empty set is null: no cap.
 */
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
    const read = await readOriginMode(origin, context, deps);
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

/** The floor for work with no acting Bot whose set can't be read. */
const UNREAD_FLOOR_MODE: EffectiveBotMode = Object.freeze({
  mode: 'read-only',
  source: 'built-in',
  cappedByOrg: false,
  orgMaxMode: null,
});

/**
 * One origin Bot's current mode in `context` (R1). A Bot that is deleted,
 * archived or unknown rejects with {@link BotModeOriginUnavailable}: its
 * stored mode would read as the default.
 */
async function readOriginMode(
  origin: BotId,
  context: WorkspaceContext,
  deps: BotModeGateDeps,
): Promise<EffectiveBotMode> {
  let resolved: BotId;
  try {
    resolved = await deps.resolveActingBot(projectIdForBotId(origin));
  } catch {
    throw new BotModeOriginUnavailable();
  }
  if (resolved !== origin) throw new BotModeOriginUnavailable();
  return deps.readMode(origin, context);
}

/**
 * CAN-10162 R5: the refusal for one step of a workflow run Bots started, or
 * null to run it. The step's class comes from the closed step table; its
 * mode is the lowest current mode of every Bot in `origins`, read now in the
 * selected context and in the run's owner context, so switching the window
 * after the start never lifts an organization's cap. A garbled set, or an
 * owner context the run stored but that can't be read, is the Read-only
 * floor. Steps have no approval rows and no exception lifts a
 * carried limit, so "needs approval" refuses. With the switch off, or no
 * Bot in the set, it returns null at once.
 */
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
  // The Bot whose mode is the lowest; the first one read keeps a tie.
  let decidingBot: BotId | null = null;
  if (parsed.kind === 'garbled' || ownerContext === 'unreadable')
    mode = 'read-only';
  else {
    try {
      // No acting Bot: the selected context, with the run's owner context.
      const contexts = [await deps.readContext(null)];
      if (ownerContext !== null) contexts.push(ownerContext);
      for (const context of contexts)
        for (const origin of parsed.origins) {
          const read = await readOriginMode(origin, context, deps);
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

/**
 * CAN-10162 R5, the preflight's half: the lowest mode at which the gate
 * lets a step of `step`'s kind run with no one to ask, by the same class
 * table and rows {@link botModeStepRefusal} decides with. A kind the table
 * reads as `read` needs no Bot mode, so it returns `read-only`.
 */
export function botModeStepRequiredMode(
  step: WorkerPipelineBotModeStep,
  deps: Pick<BotModeGateDeps, 'isShellEnabled'> = DEFAULT_DEPS,
): { readonly actionClass: BotActionClassification; readonly mode: BotMode } {
  const actionClass = classifyBotPipelineStep(step);
  if (actionClass === 'read') return { actionClass, mode: 'read-only' };
  // The rows only ever allow more as the mode rises, so the first mode
  // from which every higher one allows is the lowest that runs it. The
  // bot-proposals golden ("classes every step kind…") checks this mode
  // against the gate at every mode, so a row that broke the order fails it.
  let required: BotMode = 'autopilot';
  for (const mode of [...BOT_MODES].reverse()) {
    if (classDecision(actionClass, mode, deps) !== ALLOW) break;
    required = mode;
  }
  return { actionClass, mode: required };
}

/**
 * CAN-10290 R7: whether a Bot's held first message must wait now. The
 * `projects.create_task` call that held it passed this gate when it was
 * made, allowed or approved, and the approval covered its first message. The
 * send reads again, in the selected context, the mode of the Bot and of every
 * Bot in `origins` (the creating turn's). It waits when the lowest of them
 * blocks that call's class (Read-only), when the set is garbled, or when a
 * mode can't be read or a Bot is gone. "Needs approval" does not hold it.
 */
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
      const read = await readOriginMode(bot, context, deps);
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
  /** The Bots that started the turn couldn't be read: the Read-only floor. */
  readonly floored?: true;
};

/**
 * A Bot chat a decision is for: its ids, so its turn's origins apply, or
 * the origins a carrier stamped when a turn armed it.
 */
export type BotModeChat = {
  readonly projectId: string;
  readonly origins?: TurnBotModeOrigins;
  /**
   * No Bot acts in this chat (a worktree chat, CAN-10162 C4): only the
   * Bots that started its turn cap it, and a turn with none is not decided.
   */
  readonly withoutActingBot?: true;
} & Partial<TurnOriginsChat>;

/** A chat's turn origins; a chat without ids has no turn to read: floor. */
function readChatOrigins(
  chat: BotModeChat,
  deps: BotModeGateDeps,
): Promise<TurnBotModeOrigins> {
  const { worktreeId, chatId } = chat;
  return worktreeId === undefined || chatId === undefined
    ? Promise.resolve(TURN_BOT_MODE_FLOOR)
    : deps.readTurnOrigins({ projectId: chat.projectId, worktreeId, chatId });
}

/**
 * A call the gate can hold for approval: a Canopy tool call (CAN-10157), with
 * the route's destination, the call itself and how it reached the gate; or
 * a native or MCP tool call (CAN-10415) with its harness's tool-use id.
 */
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

/**
 * A `by-plan` call's class and key from its plan, read once the mode is
 * known; null keeps the call's own class, and `proceed` lets a plan that
 * does not resolve reach its handler, which runs nothing.
 */
type BotPlanReclassify = (mode: BotMode) => Promise<
  | {
      readonly actionClass: BotActionClassification;
      readonly actionKey: string | null;
    }
  | 'proceed'
  | null
>;

/**
 * The one decision for every Bot mode seam: the refusal for a call of
 * `actionClass`, or null to proceed. Reads never read the mode. An
 * always-allow exception lifts only "needs approval", never for `shell` or
 * `unclassified`, never while the organization caps the mode, and never
 * while a Bot that started the work limits it.
 *
 * "Needs approval" becomes an approval row (CAN-10157) for a `holdable` call
 * of an acting Bot: a Canopy tool call of a class other than `shell`, since
 * RunApprovedAction runs a stored call only where {@link BOT_MODE_MATRIX}
 * doesn't block it and that table blocks `shell`; or a native or MCP call of
 * any class (CAN-10415), which nothing replays: its approved grant admits the
 * identical call once. A `by-plan` call is reclassified from its plan first,
 * and is never holdable: a replay would class its stored call without a
 * plan. Anything else keeps the plain `needs_approval` refusal.
 *
 * A read its seam doesn't name on the mail-turn allow-list (`mailTurnRead`
 * false, CAN-10502) reads the turn only, never a mode: where it holds egress
 * (a Gmail event's tab) the read is decided as `external`, which that turn's
 * Read-only floor blocks. Any other read runs without reading anything.
 */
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
    // Only the turn is read (CAN-10502); a mode only once it holds egress.
    let origins: TurnBotModeOrigins;
    try {
      origins = chat.origins ?? (await readChatOrigins(chat, deps));
    } catch {
      return null;
    }
    if (origins.kind !== 'floor' || origins.egress !== 'held') return null;
    chat = { ...chat, origins };
    actionClass = 'external';
  }
  // A chat that is not a Bot's on Full access: the person's grant for that
  // chat replaces the limit of every Bot that started its turn. A watch
  // command names no chat, so neither applies to it.
  const inChat =
    chat.withoutActingBot === true &&
    chat.worktreeId !== undefined &&
    chat.chatId !== undefined;
  if (inChat && (await isChatOnFullAccess(chat, deps))) return null;
  let carried = false;
  let floored = false;
  // The saved mode is read only once a refusal in such a chat is certain.
  const refuse = async (
    reason: BotModeRefusalReason,
    mode: BotMode | null,
    approvalId?: string,
  ): Promise<BotModeRefusal> =>
    refusal(
      reason,
      mode,
      actionClass,
      actionKey,
      approvalId,
      carried,
      !inChat
        ? undefined
        : (await hasUnconfirmedFullAccess(chat, deps))
          ? 'unconfirmed'
          : floored
            ? 'floor'
            : 'chat',
    );
  let botId: BotId | null = null;
  let context: WorkspaceContext;
  let effective: CarriedBotMode | null;
  try {
    let decided: BotModeChat = chat;
    if (chat.withoutActingBot === true) {
      // The turn is read before anything else: a person's own turn is
      // decided by nothing and reads no mode.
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
    // The stored call RunApprovedAction claimed: this exact object only.
    if (
      holdable?.surface === 'app-action' &&
      holdable.call.grant?.key === holdable.key &&
      holdable.call.grant.args === holdable.rawArgs
    )
      return null;
    // With no acting Bot every limit is another Bot's: nothing lifts it.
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
    // A native call whose grant this tool use claimed runs (CAN-10415 R3).
    if (held.reason === 'admitted') return null;
    return refuse(held.reason, effective.mode, held.approvalId);
  }
  return refuse(
    actionClass === 'unclassified' ? 'unclassified' : 'blocked',
    effective.mode,
  );
}

/**
 * Whether the mode lets a stored call of `actionClass` run with its grant
 * now (R7): every class the mode doesn't block. RunApprovedAction reads this
 * before it claims.
 */
export function botModeAllowsGrant(
  actionClass: BotActionClassification,
  mode: BotMode,
): boolean {
  return BOT_MODE_MATRIX[actionClass][mode] !== BLOCK;
}

function sha256(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex');
}

/**
 * R4: the chat and context a grant applies in. Computed only from main's
 * own sources (the route's destination, the selected workspace context and
 * the signed-in account), never from call input.
 */
export function botApprovalContextKey(
  botId: BotId,
  chat: BotChat,
  context: WorkspaceContext,
  accountId: string | null,
): string {
  return sha256({
    botId,
    projectId: chat.projectId,
    worktreeId: chat.worktreeId,
    chatId: chat.chatId,
    context:
      context.kind === 'organization'
        ? { kind: context.kind, organizationId: context.organizationId }
        : { kind: context.kind },
    accountId,
  });
}

/**
 * R3: the call a grant runs, as JSON. A dispatched action is its parsed
 * action with worktree names pinned to ids (no requestId or
 * expectedUiRevision); any other tool's call is its arguments.
 */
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

/** Through JSON once, as the store keeps it; the schema bounds its size. */
function asStoredCall(value: unknown): BotApprovalRequest['call'] {
  const json = JSON.stringify(value);
  if (json === undefined) throw new Error('call is not JSON');
  return BotApprovalRequestSchema.shape.call.parse(JSON.parse(json));
}

/**
 * Free-text fields a model writes anew on each try of the same native call
 * (CAN-10415 R2): left out of its stored call, so a retry matches its grant.
 * None of them changes what runs.
 */
const NATIVE_FREE_TEXT_FIELDS: Readonly<Record<string, readonly string[]>> =
  Object.freeze({ Bash: ['description'], PowerShell: ['description'] });

/** R2: a native or MCP call's stored call: its input, less free text. */
function storedNativeCall(
  toolName: string,
  toolInput: unknown,
): BotApprovalRequest['call'] {
  const dropped = hasOwn(NATIVE_FREE_TEXT_FIELDS, toolName)
    ? NATIVE_FREE_TEXT_FIELDS[toolName]
    : [];
  const value =
    typeof toolInput === 'object' &&
    toolInput !== null &&
    !Array.isArray(toolInput)
      ? Object.fromEntries(
          Object.entries(toolInput).filter(
            ([field]) => !dropped.includes(field),
          ),
        )
      : (toolInput ?? {});
  return asStoredCall(value);
}

/**
 * R3: the hash a request and its grant are matched by. `key` is a Canopy
 * tool key, or a native call's tool name (CAN-10415).
 */
export function botCallFingerprint(key: string, storedArgs: unknown): string {
  return sha256({ toolKey: key, args: storedArgs });
}

type HeldReason =
  | Extract<
      BotModeRefusalReason,
      | 'awaiting_approval'
      | 'approved_use_run'
      | 'declined'
      | 'approval_unavailable'
    >
  /** A native call's tool use claimed its grant: it runs (CAN-10415). */
  | 'admitted';

/**
 * R2: the one place a held call becomes an approval row (D0 §4), for both
 * surfaces. One store write per call; anything but a clear answer is
 * `approval_unavailable`, and nothing runs on any outcome but a native
 * call's own claim (`admitted`, CAN-10415).
 */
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
  // A native call's row key names its tool; the gate never looks it up as
  // an exception (R6), so `actionKey` stays null for it.
  const actionKey = native
    ? `${BOT_NATIVE_ACTION_KEY_PREFIX}${holdable.toolName}`
    : held.actionKey;
  if (actionKey === null) return unavailable;
  const toolKey = native ? holdable.toolName : holdable.key;
  const toolUseId = native
    ? holdable.toolUseId
    : (holdable.call.toolUseId ?? null);
  let request: BotApprovalRequest;
  try {
    const stored = native
      ? storedNativeCall(holdable.toolName, holdable.toolInput)
      : await storedCall(holdable.key, holdable.rawArgs, holdable.call);
    const chat = {
      projectId: holdable.destination.projectId,
      worktreeId: holdable.destination.worktreeId,
      chatId: holdable.destination.chatId,
    };
    request = BotApprovalRequestSchema.parse({
      botId: held.botId,
      chat,
      surface: holdable.surface,
      toolKey,
      actionKey,
      actionClass: held.actionClass,
      fingerprint: botCallFingerprint(toolKey, stored),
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
    // Includes a tool name too long for the row's bounds.
    return unavailable;
  }
  let result: BotApprovalResolveResult | BotApprovalRouteFailure;
  try {
    result = await deps.approvals.resolve(request, toolUseId);
  } catch {
    return unavailable;
  }
  switch (result.kind) {
    case 'awaiting':
      return { reason: 'awaiting_approval', approvalId: result.approvalId };
    // RunApprovedAction runs an app action's grant. The store claims a
    // native call's grant instead of answering `approved`, so this guard
    // only fails closed.
    case 'approved':
      return native
        ? unavailable
        : { reason: 'approved_use_run', approvalId: result.approvalId };
    case 'declined':
      return { reason: 'declined', approvalId: result.approvalId };
    // Only a native call proceeds on its claim; an app action never does.
    case 'claimed':
      return native ? { reason: 'admitted' } : unavailable;
    default:
      return unavailable;
  }
}

/** Whether both switches put shell enforcement on. */
function isShellEnforced(deps: BotModeGateDeps): boolean {
  return deps.isEnabled() && deps.isShellEnabled();
}

/**
 * How a caller {@link turnDecides} names `'bot'` or `'turn'` is decided: by
 * its Bot, or for a declared chat turn outside a Bot's project (CAN-10162
 * C4) by the Bots that started its turn only. A `'none'` caller never gets
 * here.
 */
function decidedFields(
  decider: 'bot' | 'turn',
): Pick<BotModeChat, 'withoutActingBot'> {
  return decider === 'turn' ? { withoutActingBot: true } : {};
}

/** A set with no Bot in it: the turn is a person's own, so nothing caps it. */
function isEmptyOrigins(origins: TurnBotModeOrigins): boolean {
  return origins.kind === 'set' && origins.origins.length === 0;
}

const NATIVE_TOOL_CLASSES: Readonly<Record<string, BotActionClassification>> =
  Object.freeze({
    Read: 'read',
    Grep: 'read',
    Glob: 'read',
    LS: 'read',
    NotebookRead: 'read',
    TodoWrite: 'read',
    TaskCreate: 'read',
    TaskList: 'read',
    TaskGet: 'read',
    TaskUpdate: 'read',
    ToolSearch: 'read',
    AskUserQuestion: 'read',
    BashOutput: 'read',
    TaskOutput: 'read',
    ExitPlanMode: 'read',
    EnterPlanMode: 'read',
    Agent: 'read',
    Task: 'read',
    WebSearch: 'read',
    CronList: 'read',
    ListMcpResourcesTool: 'read',
    ReadMcpResourceTool: 'read',
    KillShell: 'local-change',
    KillBash: 'local-change',
    TaskStop: 'local-change',
    Bash: 'shell',
    PowerShell: 'shell',
    Monitor: 'shell',
    // A skill may run shell lines as it loads, outside any tool hook.
    Skill: 'shell',
  });

/** The input field naming each file write's target. */
const FILE_WRITE_TOOLS: Readonly<Record<string, string>> = Object.freeze({
  Edit: 'file_path',
  Write: 'file_path',
  MultiEdit: 'file_path',
  NotebookEdit: 'notebook_path',
});

/** MCP tools by exact name, which wins over {@link MCP_TOOL_PREFIXES}. */
const MCP_TOOL_CLASSES: Readonly<Record<string, BotActionClassification>> =
  Object.freeze({
    slack_get_reactions: 'read',
    slack_send_message: 'send-message',
    slack_schedule_message: 'send-message',
    slack_send_message_draft: 'send-message',
    slack_add_reaction: 'send-message',
    slack_create_canvas: 'send-message',
    slack_update_canvas: 'send-message',
    slack_create_list: 'send-message',
    slack_create_conversation: 'send-message',
    create_pull_request: 'external',
    update_pull_request: 'external',
    merge_pull_request: 'merge',
    add_issue_comment: 'send-message',
    create_pull_request_review: 'send-message',
    add_comment_to_pending_review: 'send-message',
    mark_notification: 'send-message',
  });

const MCP_TOOL_PREFIXES: readonly (readonly [
  string,
  BotActionClassification,
])[] = [
  ['slack_read_', 'read'],
  ['slack_search_', 'read'],
  ['slack_list_', 'read'],
  ['slack_add_list_', 'send-message'],
  ['slack_update_list', 'send-message'],
  ['get_', 'read'],
  ['list_', 'read'],
  ['search_', 'read'],
  ['save_', 'send-message'],
  ['create_', 'send-message'],
  ['update_', 'send-message'],
  ['delete_', 'share-settings-delete'],
];

/** Directories and files a later command or hook would run from. */
const EXECUTION_CONFIG_DIRS: ReadonlySet<string> = new Set([
  '.git',
  '.claude',
  '.cursor',
  '.codex',
  '.husky',
  '.config',
  '.vscode',
  '.opencode',
  '.gemini',
]);
const EXECUTION_CONFIG_FILES: ReadonlySet<string> = new Set([
  '.gitconfig',
  '.gitattributes',
  '.gitmodules',
  '.envrc',
  '.npmrc',
  '.mcp.json',
  '.ripgreprc',
  '.bashrc',
  '.bash_profile',
  '.profile',
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  'opencode.json',
]);

/**
 * Canopy's own tools on Claude, decided by {@link botModeRefusal} in the
 * tool route instead: exact names only, so a lookalike from another server
 * is not skipped.
 */
const CANOPY_CLAUDE_TOOL_NAMES: ReadonlySet<string> = new Set([
  ...APP_ADVISOR_TOOL_ENTRIES.map((entry) => entry.claudeToolName),
  buildInjectedToolNamesForBrand(BRAND).claude.askUserQuestion,
]);
/** The Claude terminal names its Canopy server `canopy_app_advisor`. */
const CANOPY_TERMINAL_TOOL_NAMES: ReadonlySet<string> = new Set(
  APP_ADVISOR_TOOL_ENTRIES.map(
    (entry) => `mcp__canopy_app_advisor__${entry.displayName}`,
  ),
);

function mcpToolClass(tool: string): BotActionClassification {
  if (hasOwn(MCP_TOOL_CLASSES, tool)) return MCP_TOOL_CLASSES[tool];
  const match = MCP_TOOL_PREFIXES.find(([prefix]) => tool.startsWith(prefix));
  return match ? match[1] : 'unclassified';
}

function isMissing(error: unknown): boolean {
  const code: unknown =
    typeof error === 'object' && error !== null
      ? Reflect.get(error, 'code')
      : undefined;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * The real path a write to `path` lands on: the longest existing ancestor's
 * real path, plus the missing rest. A dangling symlink throws, since the
 * write would follow it.
 */
async function realWriteTarget(path: string): Promise<string> {
  const rest: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(await realpath(current), ...rest);
    } catch (error) {
      const parent = dirname(current);
      if (parent === current || !isMissing(error)) throw error;
      if ((await lstat(current).catch(() => null)) !== null) throw error;
      rest.unshift(basename(current));
      current = parent;
    }
  }
}

/**
 * A file write: `local-change` inside the session folder or a temp root,
 * else `shell`. Execution-config paths, and a target whose real path can't
 * be read, are `shell` everywhere.
 */
async function classifyBotFileWrite(
  target: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  // Claude expands `~` and resolves a relative path against its live shell
  // folder, so only an absolute path is known.
  if (
    typeof target !== 'string' ||
    !isAbsolute(target) ||
    !cwd ||
    !isAbsolute(cwd)
  )
    return 'shell';
  let real: string;
  try {
    real = await realWriteTarget(resolve(target));
  } catch {
    return 'shell';
  }
  const roots = await Promise.all(
    [cwd, tmpdir(), '/tmp', '/private/tmp', '/var/folders'].map((root) =>
      realpath(root).catch(() => null),
    ),
  );
  for (const root of roots) {
    if (root === null) continue;
    const inside = relative(root, real);
    if (inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside))
      continue;
    const segments = inside.toLowerCase().split(sep);
    const configPath =
      segments.some((segment) => EXECUTION_CONFIG_DIRS.has(segment)) ||
      EXECUTION_CONFIG_FILES.has(segments[segments.length - 1] ?? '');
    return configPath ? 'shell' : 'local-change';
  }
  return 'shell';
}

/**
 * A shell word a read-only command may carry: no quote, glob, expansion,
 * redirect, pipe, separator, comment or escape. Spaces split words; any
 * other whitespace, a newline included, fails it.
 */
const READ_ONLY_SHELL_WORD = /^[A-Za-z0-9._/@:=,+%^~-]+$/;
const READ_ONLY_GIT_COMMANDS: ReadonlySet<string> = new Set([
  'status',
  'log',
  'diff',
  'show',
  'rev-parse',
]);
/** The arguments with which `git branch` only lists. */
const READ_ONLY_GIT_BRANCH_ARGS: ReadonlySet<string> = new Set([
  '--show-current',
  '--list',
  '--all',
  '--remotes',
  '-a',
  '-r',
  '-v',
  '-vv',
]);

/**
 * Whether a Bash command is one read-only command from a closed list:
 * `pwd`, `ls`, or `git status|log|diff|show|rev-parse` and a listing `git
 * branch`, with no option before git's command and no option that writes
 * a file or runs an external diff. Anything else is `shell`. Like the Read
 * tool, these may read outside the session folder.
 *
 * What is guaranteed: no chaining, expansion, redirect or second command,
 * and a Bot below Autopilot can't change git's configuration (`.git`,
 * `.gitattributes` and the other execution config are `shell` to write).
 * Not guaranteed: a filter, textconv driver or hook the person already
 * configured runs as git normally runs it, so a script it names in the
 * folder, which a Bot may edit, can run; and `git status` may refresh the
 * index.
 */
function isReadOnlyShellCommand(command: unknown): boolean {
  if (typeof command !== 'string') return false;
  const words = command.trim().split(/ +/);
  if (!words.every((word) => READ_ONLY_SHELL_WORD.test(word))) return false;
  const [name, sub, ...rest] = words;
  if (name === 'pwd')
    return words.slice(1).every((arg) => arg === '-L' || arg === '-P');
  if (name === 'ls') return true;
  if (name !== 'git' || sub === undefined) return false;
  if (sub === 'branch')
    return rest.every((arg) => READ_ONLY_GIT_BRANCH_ARGS.has(arg));
  return (
    READ_ONLY_GIT_COMMANDS.has(sub) &&
    rest.every(
      (arg) => !arg.startsWith('--output') && !arg.startsWith('--ext-diff'),
    )
  );
}

/**
 * Classes from least to most held. The order is the same in every mode
 * below Autopilot while shell enforcement is on (the matrix with
 * {@link BOT_MODE_SHELL_ROW}), so a request's strictest op decides it.
 */
const BOT_CLASS_RANK: Readonly<Record<BotActionClassification, number>> =
  Object.freeze({
    read: 0,
    'local-change': 1,
    external: 1,
    merge: 2,
    'send-message': 2,
    'share-settings-delete': 2,
    shell: 2,
    unclassified: 3,
  });

/**
 * A provider request with several effects (CAN-10459): its strictest op's
 * class. No ops, or an op that is itself such a request, is unclassified.
 */
async function classifyBotRequestOps(
  ops: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  if (!Array.isArray(ops) || ops.length === 0) return 'unclassified';
  let strictest: BotActionClassification = 'read';
  for (const op of ops) {
    const tool: unknown =
      typeof op === 'object' && op !== null ? Reflect.get(op, 'tool') : null;
    if (typeof tool !== 'string' || tool === BOT_MODE_REQUEST_TOOL)
      return 'unclassified';
    const actionClass = await classifyBotNativeTool(
      tool,
      Reflect.get(op, 'input'),
      cwd,
    );
    // Nothing is stricter: a later op that throws can't soften it.
    if (actionClass === 'unclassified') return actionClass;
    if (BOT_CLASS_RANK[actionClass] > BOT_CLASS_RANK[strictest])
      strictest = actionClass;
  }
  return strictest;
}

/** A native or MCP tool call's class, by the closed tables above. */
export async function classifyBotNativeTool(
  toolName: string,
  toolInput: unknown,
  cwd: string | undefined,
): Promise<BotActionClassification> {
  const input =
    typeof toolInput === 'object' && toolInput !== null ? toolInput : {};
  if (toolName === BOT_MODE_REQUEST_TOOL)
    return classifyBotRequestOps(Reflect.get(input, 'ops'), cwd);
  if (
    toolName === 'Bash' &&
    isReadOnlyShellCommand(Reflect.get(input, 'command'))
  )
    return 'read';
  if (hasOwn(NATIVE_TOOL_CLASSES, toolName))
    return NATIVE_TOOL_CLASSES[toolName];
  if (hasOwn(FILE_WRITE_TOOLS, toolName))
    return classifyBotFileWrite(
      Reflect.get(input, FILE_WRITE_TOOLS[toolName]),
      cwd,
    );
  if (toolName === 'WebFetch') {
    const url: unknown = Reflect.get(input, 'url');
    if (typeof url !== 'string' || !URL.canParse(url)) return 'shell';
    const host = new URL(url).hostname.toLowerCase().replace(/\.+$/, '');
    return host === 'slack.com' || host.endsWith('.slack.com')
      ? 'send-message'
      : 'read';
  }
  const mcp = /^mcp__.+?__(.+)$/.exec(toolName);
  return mcp ? mcpToolClass(mcp[1]) : 'unclassified';
}

/**
 * The per-call gate on a Bot chat's native and MCP tool calls (CAN-10155):
 * the refusal text, or null to proceed. Claude's SDK hook, `canUseTool` and
 * terminal hook call it before any approval mode, and again after an
 * approval card allows. For Canopy's own tools, and with either switch off
 * for a chat that is not a Bot's, it returns null at once and reads nothing;
 * with a switch off a Bot's chat keeps a held turn's floor
 * ({@link heldTurnRefusal}, CAN-10525). A classifier failure is `shell`.
 * The text never echoes input.
 *
 * A call the mode holds, with the harness's `toolUseId`, becomes an approval
 * request; once approved, the identical call is admitted for one tool use,
 * every check of that tool use agreeing (CAN-10415).
 */
export function botModeToolRefusal(
  chat: TurnOriginsChat &
    BotModeCaller & {
      readonly cwd?: string;
      readonly terminal?: boolean;
      /**
       * The harness's id for this tool use (CAN-10415): with one, a call
       * the mode holds becomes an approval request; without, it is refused.
       */
      readonly toolUseId?: string;
    },
  toolName: string,
  toolInput: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> | null {
  if (CANOPY_CLAUDE_TOOL_NAMES.has(toolName)) return null;
  if (chat.terminal === true && CANOPY_TERMINAL_TOOL_NAMES.has(toolName))
    return null;
  // A caller its creator didn't declare a chat turn keeps its pre-C4
  // result outside a Bot's project: nothing decides it (CAN-10162 C4).
  const decider = turnDecides(chat);
  if (decider === 'none') return null;
  if (decider === 'turn' && WORKTREE_CANOPY_CLAUDE_TOOL_NAMES.has(toolName))
    return null;
  const enforced = switchOn(() => isShellEnforced(deps));
  // With a switch off only a Bot's chat is read: a held turn keeps its floor.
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
    // This chat's turn's origins apply (CAN-10162); outside a Bot's
    // project they alone do (C4). No exception key: Always allow never
    // lifts a native call (CAN-10415 R6).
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

/**
 * A scheduled command attempt for a Bot's watch row (CAN-10155): the
 * refusal text that ends the row, or null to run. It is `shell`, decided
 * with the mode read right before the command starts, capped by the Bots
 * that started the turn that armed the row (its stamp, CAN-10162 C3).
 *
 * Outside a Bot's project a row takes its arming caller's declaration
 * through its stamp (CAN-10162 C4): only a declared chat turn stamps
 * ({@link readBotModeOriginsStamp}), so a row without one was armed by a
 * person or by a caller not declared a chat turn, and nothing decides it.
 */
export function botModeWatchRefusal(
  watcher: { readonly projectId: string; readonly botModeOrigins: unknown },
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> | null {
  if (!isShellEnforced(deps)) return null;
  const decider = turnDecides({
    projectId: watcher.projectId,
    chatTurn: watcher.botModeOrigins !== undefined,
  });
  if (decider === 'none') return null;
  const origins = stampedBotModeOrigins(watcher.botModeOrigins);
  // A worktree chat's row is capped only by the Bots its stamp names (C4).
  if (decider === 'turn' && isEmptyOrigins(origins)) return null;
  return decideBotClass(
    { projectId: watcher.projectId, origins, ...decidedFields(decider) },
    'shell',
    'tool:watch_command',
    deps,
  ).then((refusal) => refusal?.error.message ?? null);
}

/** Harnesses whose every tool call passes {@link botModeToolRefusal}. */
const PER_CALL_GATED_HARNESSES: ReadonlySet<string> = new Set([
  'claude',
  // CAN-10173: their native and MCP authorizers pass `withBotModeCheck`.
  'cursor',
  'copilot',
  'opencode',
]);

/**
 * A Bot turn on a harness without a per-call check (CAN-10155): refused at
 * dispatch below Autopilot while shell enforcement is on, by the lowest mode
 * of the Bot and every Bot that started the turn: the request's own, or for
 * a resume the interrupted turn's (CAN-10162 C3). Null to proceed.
 *
 * `harness` may be a lookup (CAN-10162 C4): it runs only after the switches,
 * the caller and the turn's Bots say the turn is decided, so a send no Bot
 * started reads nothing. A lookup that fails, sync or async, leaves the
 * harness unknown, which the mode decides like one with no per-call check.
 * With shell enforcement off a Bot's send or resume that would run a held
 * turn is still refused ({@link heldSendRefusal}, CAN-10525).
 */
export function botModeHarnessRefusal(
  request: ChatSendMessageRequest,
  harness: string | (() => Promise<string>),
  caller: Pick<BotModeCaller, 'chatTurn'>,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<string | null> | null {
  if (typeof harness === 'string' && PER_CALL_GATED_HARNESSES.has(harness))
    return null;
  const { projectId } = request;
  const decider = turnDecides({ projectId, chatTurn: caller.chatTurn });
  if (decider === 'none') return null;
  // A resume continues the interrupted turn, whose Bots the chat's turn
  // reader follows; any other turn starts from this request alone.
  const resumes =
    request.resumesInterruptedTurn === true || request.autoResume !== undefined;
  if (!switchOn(() => isShellEnforced(deps)))
    return decider === 'bot' &&
      (resumes || requestTurnBotModeOrigins(request).kind === 'floor')
      ? heldSendRefusal(request, harness, resumes, deps)
      : null;
  const origins = resumes ? undefined : requestTurnBotModeOrigins(request);
  const bot = decider === 'bot';
  // Outside a Bot's project only the Bots that started the turn cap it (C4).
  if (!bot && origins !== undefined && isEmptyOrigins(origins)) return null;
  return (async () => {
    if (typeof harness !== 'string' && (await looksUpPerCallGated(harness)))
      return null;
    // Outside a Bot's project the chat's own Full access lifts the limit.
    if (!bot && (await isSendOnFullAccess(request, deps))) return null;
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
          : { projectId, origins },
        botId,
        await deps.readContext(botId),
        deps,
      );
    } catch (error) {
      return bot
        ? refusalMessage(
            'mode_unavailable',
            null,
            undefined,
            undefined,
            error instanceof BotModeOriginUnavailable,
          )
        : `The mode of a Bot that started this work couldn't be read, so this model can't run it. Nothing ran. ${CHAT_LIFT}`;
    }
    if (effective === null) return null;
    const { mode, carried } = effective;
    if (mode === 'autopilot') return null;
    if (bot)
      return `${carried ? 'This work is limited to' : 'This Bot is on'} ${BOT_MODE_LABELS[mode]}. With this model a Bot runs only on Autopilot, so choose a Claude model or Autopilot. Nothing ran.`;
    return effective.floored === true
      ? `The Bots that started this work couldn't be read, so this model can't run it. Nothing ran. ${CHAT_FLOOR_LIFT}`
      : `This work is limited to ${BOT_MODE_LABELS[mode]}, the Bot mode of a Bot that started it. With this model that limit allows nothing, so choose a Claude model. Nothing ran. ${CHAT_LIFT}`;
  })();
}

/**
 * Whether a harness lookup names one with a per-call check; a lookup that
 * fails names none.
 */
async function looksUpPerCallGated(
  harness: () => Promise<string>,
): Promise<boolean> {
  try {
    return PER_CALL_GATED_HARNESSES.has(await harness());
  } catch {
    return false;
  }
}

/** A Gmail turn on a harness that can't hold it at Read-only (CAN-10525). */
const MAIL_HARNESS_REFUSAL =
  "This work started from an email, so it runs at Read-only, and this model can't keep to that. Choose a Claude model. Nothing ran.";

/**
 * CAN-10525: a Bot's resume, or send that reads as the floor, to a harness
 * without a per-call check while shell enforcement is off. A Gmail event's
 * send, a resume of a turn that holds egress, and a floor send into a tab
 * that keeps a Gmail event (its turn would read the mail) are refused:
 * nothing else would keep their floor. A read that fails refuses, as with
 * the switches on.
 */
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

/** A managed delegation tool: it runs in the parent's own binding. */
const DELEGATION = 'delegation';

/**
 * Every worktree Canopy tool App Advisor doesn't have, by class (CAN-10162
 * C4); the shared ones use `BOT_TOOL_CLASSES`. A call that only reads or
 * shows is `read`; one that writes stored state or starts an agent is at
 * least `local-change`; one that runs or feeds a command is `shell`.
 */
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
  get_code_graph_context: 'read',
  build_or_update_code_graph: 'local-change',
  query_code_graph: 'read',
  search_code_graph: 'read',
  explain_code_symbol: 'read',
  get_impact_radius: 'read',
  detect_changed_symbols: 'read',
  compare_change_impact: 'read',
  get_review_context: 'read',
  delegate_task: DELEGATION,
  get_delegate_output: DELEGATION,
  inspect_delegate: DELEGATION,
  list_delegates: DELEGATION,
  stop_delegate: DELEGATION,
  manage_delegate_worktree: DELEGATION,
  message_delegate: DELEGATION,
  request_steering: DELEGATION,
  // Stores what the person enters.
  request_secrets: 'local-change',
  run_with_secrets: 'shell',
  // A file a later command may load.
  write_secrets_file: 'shell',
});
const WORKTREE_TOOL_CLASSES_VIEW: Readonly<
  Record<string, BotActionClassification | typeof DELEGATION | undefined>
> = WORKTREE_TOOL_CLASSES;

/**
 * A worktree chat's Canopy tools on Claude, decided by
 * {@link worktreeToolBotModeRefusal} in their route (CAN-10162 C4). Exact
 * names; the managed delegation tools run in another binding, so they stay
 * here (`unclassified`).
 */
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

/** A worktree `DispatchAction` call's action, read without its schema. */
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

/**
 * The per-call gate on a worktree chat's Canopy tools (CAN-10162 C4): a
 * non-Bot chat whose turn a Bot started runs a call only where the lowest
 * current mode of every Bot that started it allows. The refusal, or null to
 * proceed. With the switch off, for a Bot's chat (its route has its own
 * gate) and for a call with no chat it returns null at once. A person's own
 * turn reads no mode. A `DispatchAction` call is classed by its action type;
 * one with no type, or a type the tables don't name (a legacy desktop
 * action), is `unclassified`.
 */
export function worktreeToolBotModeRefusal(
  chat: (TurnOriginsChat & BotModeCaller) | null,
  key: CanopyInjectedToolKey,
  rawArgs: unknown,
  deps: BotModeGateDeps = DEFAULT_DEPS,
): Promise<BotModeRefusal | null> | null {
  // Only a declared chat turn outside a Bot's project: a Bot's chat has its
  // own route gate, and any other caller nothing decides (C4).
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
    },
    actionClass,
    actionKey,
    deps,
  );
}
