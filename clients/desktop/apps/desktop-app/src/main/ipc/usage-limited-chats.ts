import type { UsageResumeRefusal } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { setTimeout as delay } from 'node:timers/promises';
import { createHash, randomUUID } from 'node:crypto';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import {
  configureResumeQueue,
  enqueueResumeQueueItems,
  getResumeQueue,
  getResumeQueueSnapshot,
} from '../services/resume-queue-host';
import {
  ResumeQueueEntryHeldError,
  resumeTargetKey,
} from '../services/resume-queue-service';
import { resolveChatMessagingRoute } from '../canopy-runtime/daemon-chat-messaging-route';
import {
  daemonHostSendUnwired,
  isDaemonHostSendRefusal,
} from '../canopy-runtime/daemon-host-chat-send';
import { getAccountProxyStatus } from '../account-proxy/service';
import {
  readAccountProxyPipelineInterruptions,
  canResumeAccountProxyPipelineEntry,
} from '../account-proxy/pipeline-recovery';
import { previewAccountProxySessionRoute } from '../account-proxy/routing';
import { resolveAiCreditsScopeOwner } from '../agents/work-owner';
import {
  AccountProxyQuotaRecovery,
  type AccountProxyPipelineInterruption,
  canResumeAccountProxyChat,
  proxyQueueInterruption,
} from '../account-proxy/quota-recovery';
import { codexLoginManager } from '../auth/codex-login';
import {
  ChatTurnBusyError,
  getChatQueueService,
} from '../services/chat-queue-service';
import { claudeTerminalTurnStates } from '../lib/terminal-driven-chat';
import { isInputLedger } from '@canopy/desktop-shared/chat-input-delivery';
import {
  matchesUsageResumeBinding,
  restartRegistryCurrent,
  restartResumeCurrent,
  type RestartResumeInterruption,
  USAGE_RESUME_INELIGIBLE,
  usageResumeBinding,
  findUsageResumeEntry,
  usageStillClear,
} from '../automations/usage-limit-resume-gate';
import type { BrowserWindow } from 'electron';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  COWORK_HOME_WORKTREE_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type WorkspaceIndexEntry,
  IPC_CHANNELS,
  isTerminalBackedInterfaceMode,
  type ChatActiveSessions,
  type ChatTabsFile,
  type PersistedChatMessage,
  type PersistedChatTab,
  type ResumeQueueEntry,
  type ResumeQueueItem,
  type ResumeQueueControl,
  type ResumeQueueSnapshot,
  type UsageLimitedSessionTarget,
  type ListUsageLimitedIdleChatsRequest,
  type ListUsageLimitedIdleChatsResponse,
  type ListUsageLimitedIdleSessionsRequest,
  type ListUsageLimitedIdleSessionsResponse,
  type ResumeUsageLimitedChatsRequest,
  type ChatSendMessageRequest,
  type ResumeUsageLimitedChatsResponse,
  type ResumeUsageLimitedSessionsRequest,
  type ResumeUsageLimitedSessionsResponse,
  type UsageLimitedChatGroup,
  type UsageLimitedChatEntry,
  type UsageLimitedChatTarget,
  type UsageLimitResumeInterruption,
  type UsageLimitedSessionGroup,
  type UsageLimitedPipelineSessionItem,
} from '@canopy/desktop-shared/types';
import {
  buildTrustedAutoResume,
  claimTrustedChatResume,
} from '../lib/trusted-auto-resume';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import {
  describeUsageLimitResumePromptKind,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
} from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import { describeLastAgentStep } from '@canopy/desktop-shared/lib/interrupted-chat-step';
import {
  buildUsageLimitedChatGroups,
  claimCodexAuthenticationResume,
  clearAuthenticationInterruptedChat,
  clearCodexAuthenticationResumeClaim,
  clearUsageLimitedChat,
  readUsageLimitedChats,
  suppressDismissedAccountProxyRecovery,
} from '../lib/usage-limited-chats-registry';
import { readChatTabsFile } from '../lib/chat-tabs-reader';
import {
  capturePersistedUsageLimitBannerSnapshot,
  clearPersistedUsageLimitBanner,
  type PersistedUsageLimitBannerSnapshot,
} from '../lib/chat-usage-limit-cleanup';
import { getAllActiveSessionInfos } from '@canopy/core-runtime/node/agent/session';
import { isRecord } from '../lib/type-guards';
import { readWorkspaceIndexEntry } from '../lib/sidebar-items';
import { readWorkspaceWorktrees } from '../lib/workspace-persistence';
import { getWorkspaceWorktreeDir } from '../lib/paths';
import { readWorkEntriesFile } from '../lib/cowork-work-entries-file';
import { resolveCoworkWorkspaceId } from '../lib/cowork-migration-map';
import {
  buildExistingTabDispatchOptions,
  dispatchLocalWorktreeChatMessage,
  sendHostChatThroughDaemon,
  sendWorktreeChatMessage,
} from '../services/chat-service';
import {
  remoteBridgeCommitGuard,
  resolveRemoteBridgeSender,
} from '../remote-control/host/bridge-window';
import { noteChatDriver } from '../remote-control/host/chat-drivers';
import { validateId } from '../lib/validation';
import { registerIpcHandler } from './register';
import {
  listExecutionSummaries,
  loadExecutionState,
} from '@canopy/execution-engine/node/pipelines/executor';
import { createElectronExecutionRuntime } from '../pipelines/execution-runtime';
import { resumePipelineExecutionFromMain } from '../pipelines/pipeline-resume-service';
import { isRealWorkspaceTarget } from '@canopy/desktop-shared/node/lib/chat-targets';
import { getCodeReviewTarget } from '../lib/code-review-registry';
import type { ChatReadSelection } from '../services/chat-state-v2-backend';
import {
  worktreeIdForSavedReference,
  worktreeSavedReferences,
} from '@canopy/core-runtime/node/w5/worktree-storage-keys';

export { isRealWorkspaceTarget } from '@canopy/desktop-shared/node/lib/chat-targets';

const NON_WORKTREE_CHAT_PROJECT_IDS = new Set<string>([
  APP_ADVISOR_PROJECT_ID,
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
]);

function hasWorktreeChatIdentity(target: UsageLimitedChatTarget): boolean {
  return (
    !NON_WORKTREE_CHAT_PROJECT_IDS.has(target.projectId) &&
    target.worktreeId !== COWORK_HOME_WORKTREE_ID
  );
}

function validateUsageLimitedChatTarget(target: UsageLimitedChatTarget): void {
  validateId(target.projectId, 'projectId');
  validateId(target.worktreeId, 'worktreeId');
  validateId(target.chatId, 'chatId');
}

function currentUsageLimitedChatTarget(
  target: UsageLimitedChatTarget,
): UsageLimitedChatTarget {
  if (!hasWorktreeChatIdentity(target)) return target;
  return {
    ...target,
    worktreeId: worktreeIdForSavedReference(
      target.projectId,
      target.worktreeId,
    ),
  };
}

function currentUsageLimitedSessionTarget(
  target: UsageLimitedSessionTarget,
): UsageLimitedSessionTarget {
  // Keep the request's key order: claim keys hash the serialized target.
  return target.kind === 'chat'
    ? {
        ...target,
        worktreeId: currentUsageLimitedChatTarget(target).worktreeId,
      }
    : target;
}

function usageLimitedChatTargetReferences(
  target: UsageLimitedChatTarget,
): UsageLimitedChatTarget[] {
  const current = currentUsageLimitedChatTarget(target);
  if (!hasWorktreeChatIdentity(current)) return [current];
  return worktreeSavedReferences(current.projectId, current.worktreeId).map(
    (worktreeId) => ({ ...current, worktreeId }),
  );
}

function sameUsageLimitedChatTarget(
  left: UsageLimitedChatTarget,
  right: UsageLimitedChatTarget,
): boolean {
  const currentLeft = currentUsageLimitedChatTarget(left);
  const currentRight = currentUsageLimitedChatTarget(right);
  return (
    currentLeft.projectId === currentRight.projectId &&
    currentLeft.worktreeId === currentRight.worktreeId &&
    currentLeft.chatId === currentRight.chatId
  );
}

interface ResumeWorkspace {
  entry: WorkspaceIndexEntry;
  worktreeNames: Map<string, string>;
  worktreePaths: Map<string, string>;
}

/** Keep the registry/queue identity while locating the chat's current storage. */
async function resolveResumeChatTarget(
  target: UsageLimitedChatTarget,
): Promise<UsageLimitedChatTarget | null> {
  if (target.projectId !== STANDALONE_CHAT_PROJECT_ID) return target;
  const projectId = resolveCoworkWorkspaceId(target.worktreeId);
  const { resolveWorkEntryForChat } =
    await import('../lib/cowork-work-entries');
  const owner = await resolveWorkEntryForChat(projectId, target.chatId);
  if (owner.archivedInEntryId && !owner.entryId) return null;
  return {
    projectId,
    worktreeId: owner.entryId ?? COWORK_HOME_WORKTREE_ID,
    chatId: target.chatId,
  };
}

async function requireResumeChatTarget(
  target: UsageLimitedChatTarget,
): Promise<UsageLimitedChatTarget> {
  const resolved = await resolveResumeChatTarget(
    currentUsageLimitedChatTarget(target),
  );
  if (!resolved)
    throw new Error('Restore this archived chat before resuming it.');
  return resolved;
}

async function readResumeChatTabsFile(
  target: UsageLimitedChatTarget,
  selection: ChatReadSelection,
): Promise<ChatTabsFile> {
  const resolved = await requireResumeChatTarget(target);
  return readChatTabsFile(resolved.projectId, resolved.worktreeId, selection);
}

type ResumeWorkspaceLookup = (
  projectId: string,
  worktreeId?: string,
  chatId?: string,
) => Promise<{
  entry: WorkspaceIndexEntry;
  worktreeName?: string;
  worktreePath?: string;
  chatTarget?: UsageLimitedChatTarget;
} | null>;

/** Metadata is shared within one listing, then reread on the next refresh. */
function createResumeWorkspaceLookup(): ResumeWorkspaceLookup {
  const workspaces = new Map<string, Promise<ResumeWorkspace | null>>();
  async function readWorkspace(
    workspaceId: string,
  ): Promise<ResumeWorkspace | null> {
    const entry = await readWorkspaceIndexEntry(workspaceId);
    if (!entry) return null;
    const worktreeNames = new Map<string, string>();
    const worktreePaths = new Map<string, string>();
    if (entry.type === 'cowork') {
      // The legacy home slot remains a readable chat scope after Work Entries
      // replace it; it is never listed in the Work Entry registry.
      worktreeNames.set(COWORK_HOME_WORKTREE_ID, '');
      const file = await readWorkEntriesFile(workspaceId);
      for (const workEntry of file.entries) worktreeNames.set(workEntry.id, '');
    } else {
      for (const worktree of await readWorkspaceWorktrees(workspaceId)) {
        worktreePaths.set(
          worktree.uuid,
          getWorkspaceWorktreeDir(workspaceId, worktree.uuid),
        );
        worktreeNames.set(
          worktree.uuid,
          worktree.label ?? worktree.branchName ?? worktreeNameOf(worktree),
        );
      }
    }
    return { entry, worktreeNames, worktreePaths };
  }
  return async (projectId, worktreeId, chatId) => {
    const standaloneTarget =
      projectId === STANDALONE_CHAT_PROJECT_ID && worktreeId && chatId
        ? { projectId, worktreeId, chatId }
        : undefined;
    if (projectId === CODE_REVIEW_CHAT_PROJECT_ID) {
      const target = worktreeId ? await getCodeReviewTarget(worktreeId) : null;
      if (!target) return null;
      projectId = target.projectId;
      worktreeId = target.worktreeId;
    } else if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      if (!worktreeId) return null;
      projectId = resolveCoworkWorkspaceId(worktreeId);
      // Legacy directory pipelines belong to the workspace, not a Work Entry.
      worktreeId = undefined;
    }
    let pending = workspaces.get(projectId);
    if (!pending) {
      pending = readWorkspace(projectId);
      workspaces.set(projectId, pending);
    }
    const workspace = await pending;
    if (!workspace) return null;
    const chatTarget = standaloneTarget
      ? await resolveResumeChatTarget(standaloneTarget)
      : undefined;
    if (standaloneTarget && !chatTarget) return null;
    if (chatTarget) worktreeId = chatTarget.worktreeId;
    if (worktreeId && !workspace.worktreeNames.has(worktreeId)) return null;
    return {
      entry: workspace.entry,
      ...(chatTarget ? { chatTarget } : {}),
      worktreeName: worktreeId
        ? workspace.worktreeNames.get(worktreeId)
        : undefined,
      worktreePath: worktreeId
        ? workspace.worktreePaths.get(worktreeId)
        : undefined,
    };
  };
}

/**
 * Lists idle (no in-flight turn), real-workspace chats recorded for
 * account-change recovery (usage limits or authentication failures), grouped
 * by workspace.
 * Backs the account-change resume modal: display names/types and chat titles
 * are refreshed at read time rather than trusting the snapshot values
 * captured when the usage-limit was first detected. Only current workspaces
 * and work containers are eligible; retained records for archived work stay
 * intact for restoration. Chats whose tab no longer exists are pruned.
 */
export async function handleListUsageLimitedIdleChats(
  req: ListUsageLimitedIdleChatsRequest,
): Promise<ListUsageLimitedIdleChatsResponse> {
  validateIncludeResumePreview(req.includeResumePreview);
  if (
    req.includeUsageResumeInterruption !== undefined &&
    typeof req.includeUsageResumeInterruption !== 'boolean'
  ) {
    throw classifyError(
      new Error('includeUsageResumeInterruption must be a boolean'),
      'input.not_accepted',
    );
  }
  // The targeted read fills no transcript preview, so it refuses the flag
  // rather than answer without one.
  if (req.target !== undefined && req.includeResumePreview !== undefined)
    throw classifyError(
      new Error('includeResumePreview is not accepted with target'),
      'input.not_accepted',
    );
  const groups =
    req.target !== undefined
      ? await listUsageLimitedChatForTarget(req, req.target)
      : await listUsageLimitedIdleChats(
          req,
          createResumeWorkspaceLookup(),
          createUsageLimitedListingReads(),
        );
  // The provider-account-change modal is exclusively native recovery.
  return groups
    .map((group) => ({
      ...group,
      chats: group.chats.filter((chat) => !chat.accountProxyConnectionId),
    }))
    .filter((group) => group.chats.length > 0);
}

/**
 * The Bot admission a send from the chat runs (CAN-7400 F1/F2): the Bots
 * experiment on, the Bot active, and a scope of its own. Non-Bot targets pass.
 */
async function assertResumeBotScope(
  target: UsageLimitedChatTarget,
): Promise<void> {
  if (!isBotProjectId(target.projectId)) return;
  const { assertBotChatScope } = await import('../bots/bot-chat-scope');
  await assertBotChatScope(target, 'send');
}

/** Who clicked a notice Resume (CAN-8555): a paired Remote Control device or not. */
export interface UsageResumeSender {
  readonly remote: boolean;
}

/** The sender of a Resume IPC call: a bridge's call is another computer's. */
export function usageResumeSenderOf(event: {
  readonly sender: Parameters<typeof remoteBridgeCommitGuard>[0] &
    Parameters<typeof resolveRemoteBridgeSender>[0];
}): UsageResumeSender {
  return {
    remote:
      remoteBridgeCommitGuard(event.sender) !== undefined ||
      resolveRemoteBridgeSender(event.sender) !== null,
  };
}

/**
 * The tab this interruption's first Resume built its prompt from (rule B). A
 * send can fail after the chat saved its prompt, before accepting it. The
 * retry leaves out that saved prompt (the last turn boundary, under this
 * interruption's Resume id) and its turn's output, so it resends the same
 * prompt under the same id, which the chat's same-id send matches. Saving
 * the prompt also linked a restart-interrupted turn to it (`resumedBy`); a
 * link to the turn's own Resume id is not yet resumed for that retry.
 */
function withoutSavedOwnResume(
  tab: PersistedChatTab,
  ownResumeId: (resumesUserMessageId: string) => string | undefined,
): PersistedChatTab {
  const unlinked: PersistedChatTab = tab.interruptedTurns
    ? {
        ...tab,
        interruptedTurns: Object.fromEntries(
          Object.entries(tab.interruptedTurns).map(([id, turn]) => [
            id,
            turn.resumedBy !== undefined && turn.resumedBy === ownResumeId(id)
              ? {}
              : turn,
          ]),
        ),
      }
    : tab;
  let index = tab.messages.length - 1;
  for (; index >= 0; index -= 1) {
    const message = tab.messages[index];
    if (message && isRootUserTurnBoundary(message)) break;
  }
  const saved = tab.messages[index];
  const resumes = saved?.autoResume?.resumesUserMessageId;
  if (
    saved?.userMessageSource !== 'auto_resume' ||
    resumes === undefined ||
    saved.id !== ownResumeId(resumes)
  )
    return unlinked;
  return { ...unlinked, messages: tab.messages.slice(0, index) };
}

/** A Bot Resume's send that the chat did not admit (CAN-9878 R5 maps it). */
const BOT_RESUME_NOT_ACCEPTED =
  'The resume was stopped before the chat accepted it.';
const BOT_RESUME_TURNED_OFF = 'Resume after usage limits is off.';

/**
 * CAN-8555: an Orchestrator or Bot notice Resume clicked on this computer is
 * the message a person would send. It takes the composer's send for these
 * chats, so the Bot admission runs when the queue row is written and again
 * when it dispatches; it starts now in an idle chat and otherwise runs after
 * the running turn. A Remote Control device's Resume never gets here.
 *
 * A Resume is never the person's message (Sergii's option (a)): it is sent
 * as automation input and marks nothing, as a worktree chat's Resume is, so
 * a resumed Bot turn runs without Bot memory. The person's next typed
 * message has it as usual.
 *
 * Its driver effect is the composer's (rule A, `ipc/chat.ts`): this computer
 * becomes the chat's driver before the send, because the queue reads it
 * while it prepares the turn, and it is never undone, as for a typed message
 * Stop cancels.
 *
 * The send is done only once the chat admitted it (rule B,
 * `botResumeAdmitted`). A send that throws propagates unchanged and keeps the
 * record; its retry finds the Resume admitted or sends it again under the
 * same id.
 */
async function dispatchBotUsageResume(
  request: ChatSendMessageRequest,
  sender: UsageResumeSender | undefined,
  /** A scheduled resume starts now or reports busy (CAN-8505). */
  startNowOnly?: true,
): Promise<void> {
  if (sender) noteChatDriver(request.chatId, null);
  await dispatchLocalWorktreeChatMessage(
    { ...request, initiationSource: 'automation' },
    undefined,
    false,
    startNowOnly,
    'usage-resume',
  );
  // Stop during its preparation, or a send the queue let go, keeps the record
  // and notice.
  if (!(await botResumeAdmitted(request, request.userMessageId)))
    throw new Error(BOT_RESUME_NOT_ACCEPTED);
}

/** What the chat held when its Resume was clicked (CAN-8555 rule B). */
interface BotResumeClickSnapshot {
  readonly lastAcceptedUserMessageId: string | undefined;
  readonly admittedUserMessageIds: ReadonlySet<string>;
  readonly interfaceMode: Awaited<
    ReturnType<typeof buildExistingTabDispatchOptions>
  >['interfaceMode'];
}

/**
 * Whether the chat admitted this send (CAN-8555 rule B, the one definition):
 * the chat queue holds it as a queued or held row or as the running turn it
 * dispatched, never as a Stop reservation, or its transcript has the send's
 * `:accepted` receipt. One interruption's fixed message id gives one prompt.
 */
function botResumeAdmitted(
  target: UsageLimitedChatTarget,
  userMessageId: string,
): Promise<boolean> {
  return getChatQueueService().hasAdmittedUserMessage(target, userMessageId);
}

/**
 * Whether a Bot or Orchestrator Resume sends, checked right before its send:
 * - `admitted`: the chat already has it (`botResumeAdmitted`), or a restart
 *   interrupted it, so nothing is sent again and only the record's clear is
 *   left;
 * - `fresh`: it still acts on the chat's current interruption (I3): the saved
 *   binding is the one it was built from, the chat's effective interface
 *   mode is the one it was clicked in (never the terminal), and no user input
 *   was admitted since the click, neither accepted into the transcript nor
 *   admitted by the chat queue.
 * Anything else refuses the click and keeps the record. The tab page, saved
 * binding and effective mode are read together, then the binding and mode are
 * read again once all of them settled, and both readings must match; the
 * queue read, the comparison and the send handoff follow with no await. A
 * send written while the Resume's prepares is ordered with it as any two
 * sends are.
 *
 * A scheduled resume (CAN-8505) is busy instead, so it tries again later,
 * where a click is refused for input admitted or accepted since it started,
 * and also where the chat's managed terminal runs a turn now.
 */
async function botResumeAdmission(
  target: UsageLimitedChatTarget,
  dispatchTarget: UsageLimitedChatTarget,
  /** The usage or restart binding still names this interruption (CAN-10059). */
  current: (
    registry: UsageLimitedChatEntry[],
    tab: PersistedChatTab | undefined,
  ) => boolean,
  userMessageId: string,
  atClick: BotResumeClickSnapshot,
  scheduled: boolean,
): Promise<'admitted' | 'fresh'> {
  if (await botResumeAdmitted(dispatchTarget, userMessageId)) return 'admitted';
  const terminalTurnState = await claudeTerminalTurnStates();
  const readBindingAndMode = (): Promise<
    [
      UsageLimitedChatEntry[],
      Awaited<ReturnType<typeof buildExistingTabDispatchOptions>>,
    ]
  > =>
    Promise.all([
      readUsageLimitedChats(true),
      buildExistingTabDispatchOptions(
        dispatchTarget.projectId,
        dispatchTarget.worktreeId,
        target.chatId,
      ),
    ]);
  const [tabsFile, [registry, { interfaceMode }]] = await Promise.all([
    readChatTabsFile(dispatchTarget.projectId, dispatchTarget.worktreeId, {
      chatIds: [target.chatId],
      pageOnly: true,
    }),
    readBindingAndMode(),
  ]);
  // The reads above settle at different times, so a binding or mode read
  // that resolved first may be stale by the time the tab page read does.
  // Read both again once every read has settled and refuse if either
  // changed. The last await: insert none between it and the decision or the
  // send handoff.
  const [registryAgain, { interfaceMode: interfaceModeAgain }] =
    await readBindingAndMode();
  const tab = tabsFile.tabs.find((candidate) => candidate.id === target.chatId);
  // A restart interrupted this same send, with no receipt: the provider may
  // have had it, so it is never sent again (CAN-9964). A send the chat knows
  // failed before its hand-off is.
  if (
    tab?.interruptedTurns?.[userMessageId] !== undefined &&
    tab.unacceptedTurnEnds?.[userMessageId] === undefined
  )
    return 'admitted';
  const admittedSinceClick = [
    ...getChatQueueService().admittedUserMessageIds(dispatchTarget),
  ].some((id) => !atClick.admittedUserMessageIds.has(id));
  const terminalTurn = terminalTurnState(dispatchTarget);
  if (
    scheduled &&
    (admittedSinceClick ||
      tab?.lastAcceptedUserMessageId !== atClick.lastAcceptedUserMessageId ||
      terminalTurn === 'starting' ||
      terminalTurn === 'running' ||
      terminalTurn === 'cleaning_up')
  )
    throw new ChatTurnBusyError();
  if (
    admittedSinceClick ||
    !current(registry, tab) ||
    !current(registryAgain, tab) ||
    tab?.lastAcceptedUserMessageId !== atClick.lastAcceptedUserMessageId ||
    interfaceMode !== atClick.interfaceMode ||
    interfaceModeAgain !== atClick.interfaceMode ||
    isTerminalBackedInterfaceMode(interfaceModeAgain)
  )
    throw new Error(USAGE_RESUME_INELIGIBLE);
  return 'fresh';
}

/**
 * One chat's own record, for the usage-limit notice shown in that chat
 * (CAN-8413). Unlike the account-change listing it keeps Orchestrator and Bot
 * chats, which the listing leaves out, so their notice finds them. The
 * chat is open, so no workspace or tab lookup applies; a worktree chat with a
 * running turn is still left out.
 */
async function listUsageLimitedChatForTarget(
  req: ListUsageLimitedIdleChatsRequest,
  target: unknown,
): Promise<ListUsageLimitedIdleChatsResponse> {
  if (!isRecord(target))
    throw classifyError(
      new Error('target must be a chat target'),
      'input.not_accepted',
    );
  const { projectId, worktreeId, chatId } = target;
  if (
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string'
  )
    throw classifyError(
      new Error('target must be a chat target'),
      'input.not_accepted',
    );
  const chatTarget = { projectId, worktreeId, chatId };
  validateUsageLimitedChatTarget(chatTarget);
  // The legacy Orchestrator slot is read-only, so it has nothing to resume.
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    worktreeId === APP_ADVISOR_WORKTREE_ID
  )
    return [];
  // A Bot's record is offered only under the Bot admission a send runs:
  // the Bots experiment on, the Bot active and a scope of its own. A Bot
  // turned off in Labs or deleted has nothing to resume, so its provider
  // account and turn are not read back.
  try {
    await assertResumeBotScope(chatTarget);
  } catch {
    return [];
  }
  const entries = await readUsageLimitedChats();
  const entry = findUsageResumeEntry(entries, chatTarget);
  if (!entry) return [];
  // An Orchestrator or Bot Resume is an ordinary send (CAN-8555): clicked
  // while the interrupted turn is still finishing, it queues behind it, so
  // its record is read while the chat runs. A worktree chat's stays idle-only.
  const sessions = isBotProjectId(projectId) ? [] : getAllActiveSessionInfos();
  const groups = buildUsageLimitedChatGroups(
    [entry],
    req.provider,
    { activeChatIds: sessions.map((session) => session.chatId), sessions },
    () => true,
  );
  const usageResumeInterruption = req.includeUsageResumeInterruption
    ? usageResumeBinding(entry)
    : undefined;
  return groups.map((group) => ({
    ...group,
    chats: group.chats.map((chat) => ({
      ...chat,
      // The caller matches on the target it asked for; a legacy entry may
      // hold an older worktree reference.
      ...chatTarget,
      ...(usageResumeInterruption ? { usageResumeInterruption } : {}),
    })),
  }));
}

function validateIncludeResumePreview(value: unknown): void {
  if (value !== undefined && typeof value !== 'boolean')
    throw classifyError(
      new Error('includeResumePreview must be a boolean'),
      'input.not_accepted',
    );
}

/**
 * Registry and chat-scope reads shared by every provider pass of one listing,
 * so an all-provider request reads each once. Like the workspace lookup, they
 * are discarded with the request.
 */
interface UsageLimitedListingReads {
  entries: () => ReturnType<typeof readUsageLimitedChats>;
  tabs: (projectId: string, worktreeId: string) => Promise<ChatTabsFile>;
  transcript: (
    target: UsageLimitedChatTarget,
  ) => Promise<PersistedChatMessage[] | undefined>;
}

function createUsageLimitedListingReads(): UsageLimitedListingReads {
  let entries: ReturnType<typeof readUsageLimitedChats> | undefined;
  const tabs = new Map<string, Promise<ChatTabsFile>>();
  const transcripts = new Map<
    string,
    Promise<PersistedChatMessage[] | undefined>
  >();
  return {
    entries: () => (entries ??= readUsageLimitedChats()),
    tabs: (projectId, worktreeId): Promise<ChatTabsFile> => {
      const key = `${projectId}\0${worktreeId}`;
      const pending = tabs.get(key) ?? readChatTabsFile(projectId, worktreeId);
      tabs.set(key, pending);
      return pending;
    },
    transcript: (target): Promise<PersistedChatMessage[] | undefined> => {
      const key = `${target.projectId}\0${target.worktreeId}\0${target.chatId}`;
      let pending = transcripts.get(key);
      if (!pending) {
        // The ordinary tabs projection is metadata-only. A latest page may
        // omit the current turn's earlier activity, so read the selected chat
        // in full through the same canonical reader used at dispatch.
        pending = readChatTabsFile(target.projectId, target.worktreeId, {
          chatIds: [target.chatId],
          fullTranscript: true,
        })
          .then(
            (file) =>
              file.tabs.find((tab) => tab.id === target.chatId)?.messages,
          )
          .catch(() => undefined);
        transcripts.set(key, pending);
      }
      return pending;
    },
  };
}

async function listUsageLimitedIdleChats(
  req: ListUsageLimitedIdleChatsRequest,
  lookupWorkspace: ResumeWorkspaceLookup,
  reads: UsageLimitedListingReads,
): Promise<ListUsageLimitedIdleChatsResponse> {
  const entries = await reads.entries();

  // Aggregate live sessions across every workspace so the group builder can
  // exclude chats with an active in-flight turn anywhere in the app, not just
  // within a single project/worktree.
  const sessions = getAllActiveSessionInfos();
  const activeSessions: ChatActiveSessions = {
    activeChatIds: sessions.map((session) => session.chatId),
    sessions,
  };

  const groups = buildUsageLimitedChatGroups(
    entries,
    req.provider,
    activeSessions,
    isRealWorkspaceTarget,
  );

  const refreshedGroups = new Map<string, UsageLimitedChatGroup>();
  for (const group of groups) {
    for (const chat of group.chats) {
      const context = await lookupWorkspace(
        chat.projectId,
        chat.worktreeId,
        chat.chatId,
      );
      if (!context) continue;
      const readTarget = context.chatTarget ?? chat;
      if (
        context.chatTarget &&
        sessions.some(
          (session) =>
            session.projectId === readTarget.projectId &&
            session.worktreeId === readTarget.worktreeId &&
            session.chatId === readTarget.chatId &&
            session.turnActive,
        )
      )
        continue;
      const tabsFile = await reads.tabs(
        readTarget.projectId,
        readTarget.worktreeId,
      );
      const tab = tabsFile.tabs.find(
        (candidate) => candidate.id === chat.chatId,
      );
      if (!tab) {
        // The container is current, but its chat tab was archived/deleted.
        void clearUsageLimitedChat(chat);
        continue;
      }
      // Home polls this listing for counts and dispatch re-reads it to
      // resolve targets; only the open resume dialog pays for full histories.
      const messages = req.includeResumePreview
        ? await reads.transcript(readTarget)
        : undefined;
      const resumePromptKind = messages
        ? describeUsageLimitResumePromptKind(messages)
        : undefined;
      const lastStep = messages
        ? describeLastAgentStep(messages, context.worktreePath)
        : undefined;
      const usageResumeInterruption = req.includeUsageResumeInterruption
        ? usageResumeBinding(findUsageResumeEntry(entries, chat))
        : undefined;
      const { entry, worktreeName } = context;
      let refreshed = refreshedGroups.get(entry.id);
      if (!refreshed) {
        refreshed = {
          workspaceId: entry.id,
          workspaceName: entry.name,
          workspaceType: entry.type,
          ...(entry.color ? { workspaceColor: entry.color } : {}),
          chats: [],
        };
        refreshedGroups.set(entry.id, refreshed);
      }
      refreshed.chats.push({
        ...chat,
        // An entry saved before UUID worktree IDs holds the old id; callers
        // match it against the worktree's current ID.
        worktreeId: currentUsageLimitedChatTarget(chat).worktreeId,
        chatTitle: tab.title,
        worktreeName: worktreeName ?? chat.worktreeId,
        ...(resumePromptKind ? { resumePromptKind } : {}),
        ...(lastStep ? { lastStep } : {}),
        ...(usageResumeInterruption ? { usageResumeInterruption } : {}),
      });
    }
  }
  return Array.from(refreshedGroups.values()).sort((a, b) =>
    a.workspaceName.localeCompare(b.workspaceName),
  );
}

export async function handleListUsageLimitedIdleSessions(
  req: ListUsageLimitedIdleSessionsRequest,
): Promise<ListUsageLimitedIdleSessionsResponse> {
  if (!req || typeof req !== 'object')
    throw classifyError(
      new Error('Expected a usage-limited sessions request.'),
      'input.not_accepted',
    );
  return (await listUsageLimitedIdleSessionsWithProviders(req)).groups;
}

type QueueProvider = NonNullable<ResumeQueueItem['providers']>[number];

async function listUsageLimitedIdleSessionsWithProviders(
  req: ListUsageLimitedIdleSessionsRequest,
): Promise<{
  groups: ListUsageLimitedIdleSessionsResponse;
  providersByExecution: Map<string, Map<string, QueueProvider>>;
}> {
  if (req.authenticationAttemptId)
    validateId(req.authenticationAttemptId, 'authenticationAttemptId');
  if (
    req.provider !== undefined &&
    req.provider !== 'claude' &&
    req.provider !== 'codex' &&
    req.provider !== 'ollama' &&
    req.provider !== 'cursor'
  ) {
    throw classifyError(
      new Error('Provider must be claude, codex, ollama, or cursor'),
      'input.not_accepted',
    );
  }
  validateIncludeResumePreview(req.includeResumePreview);
  const lookupWorkspace = createResumeWorkspaceLookup();
  const reads = createUsageLimitedListingReads();
  const chatGroups = (
    await Promise.all(
      (req.provider
        ? [req.provider]
        : (['claude', 'codex', 'ollama', 'cursor'] as const)
      ).map((provider) =>
        listUsageLimitedIdleChats(
          {
            provider,
            ...(req.includeResumePreview ? { includeResumePreview: true } : {}),
          },
          lookupWorkspace,
          reads,
        ),
      ),
    )
  ).flat();
  const groups = new Map<string, UsageLimitedSessionGroup>();
  for (const group of chatGroups) {
    const chats = group.chats.filter(
      (chat) =>
        (!req.provider || !chat.accountProxyConnectionId) &&
        (!req.resumeReason || chat.resumeReason === req.resumeReason) &&
        (!req.authenticationAttemptId ||
          chat.authenticationAttemptId === req.authenticationAttemptId),
    );
    const existingGroup = groups.get(group.workspaceId);
    groups.set(group.workspaceId, {
      groupId: group.workspaceId,
      groupKind: 'workspace',
      workspaceId: group.workspaceId,
      workspaceName: group.workspaceName,
      workspaceType: group.workspaceType,
      workspaceColor: group.workspaceColor,
      sessions: [
        ...(existingGroup?.sessions ?? []),
        ...chats.map((chat) => ({ ...chat, kind: 'chat' as const })),
      ],
    });
  }

  const runtime = createElectronExecutionRuntime();
  const summaries = await listExecutionSummaries(runtime.executionsDir);
  const providersByExecution = new Map<string, Map<string, QueueProvider>>();
  for (const summary of summaries) {
    if (
      (summary.status !== 'paused' && summary.status !== 'running') ||
      summary.hidden ||
      summary.parent_execution_id
    ) {
      continue;
    }
    const state = await loadExecutionState(
      summary.id,
      runtime.executionsDir,
    ).catch(() => null);
    if (!state) continue;
    const providersByReason = new Map<string, QueueProvider>();
    for (const reason of state.status_reasons) {
      if (reason.provider) providersByReason.set(reason.id, reason.provider);
    }
    providersByExecution.set(state.id, providersByReason);
    const matching = state.status_reasons.filter((reason) =>
      req.authenticationAttemptId
        ? state.authentication_pause?.attempt_id ===
            req.authenticationAttemptId &&
          state.authentication_pause.reason_ids.includes(reason.id)
        : // A lost daemon core's pause resumes as a shutdown's does (CAN-6481).
          reason.kind === 'app_shutdown' ||
            reason.kind === 'core_lost' ||
            reason.kind === 'provider_sign_in'
          ? !req.provider || reason.provider === req.provider
          : !req.resumeReason &&
            (reason.kind === 'provider_usage_limit' ||
              reason.kind === 'provider_authentication_required') &&
            (!req.provider || reason.provider === req.provider) &&
            reason.account_scope === 'native' &&
            (!req.provider || !reason.account_proxy_connection_id),
    );
    const executionCheckpoint =
      !req.provider &&
      state.status === 'paused' &&
      (!req.authenticationAttemptId ||
        state.authentication_pause?.attempt_id === req.authenticationAttemptId)
        ? state.shutdown_checkpoint
        : undefined;
    if (matching.length === 0 && !executionCheckpoint) continue;
    const workspace = state.project_id
      ? await lookupWorkspace(state.project_id, state.worktree_id)
      : null;
    if (state.project_id && !workspace) continue;
    const resetTimes = matching
      .map((reason) => (reason.resets_at ? Date.parse(reason.resets_at) : NaN))
      .filter(Number.isFinite);
    const item: UsageLimitedPipelineSessionItem = {
      kind: 'pipeline',
      executionId: state.id,
      statusReasonIds: [
        ...matching.map((reason) => reason.id),
        ...(executionCheckpoint ? [executionCheckpoint.id] : []),
      ],
      provider:
        req.provider ?? matching.find((reason) => reason.provider)?.provider,
      pipelineName: state.pipeline_snapshot.name,
      detectedAt: Math.min(
        ...matching.map((reason) => Date.parse(reason.detected_at)),
        ...(executionCheckpoint
          ? [Date.parse(executionCheckpoint.detected_at)]
          : []),
      ),
      ...(resetTimes.length ? { resetsAt: Math.min(...resetTimes) } : {}),
      resumeReasons: Array.from(
        new Set([
          ...(executionCheckpoint ? ['app_shutdown' as const] : []),
          ...matching.map((reason) =>
            reason.kind === 'provider_sign_in'
              ? ('provider_sign_in' as const)
              : reason.kind === 'app_shutdown' || reason.kind === 'core_lost'
                ? ('app_shutdown' as const)
                : reason.kind === 'provider_authentication_required'
                  ? ('authentication' as const)
                  : ('usage_limit' as const),
          ),
        ]),
      ),
      pausedStepCount: new Set(
        matching.map(
          (reason) => `${reason.source.job_id}.${reason.source.step_id}`,
        ),
      ).size,
      modelLabels: Array.from(
        new Set(
          matching
            .map((reason) => reason.model)
            .filter((model): model is string => Boolean(model)),
        ),
      ),
      otherBlockingReasonCount: state.status_reasons.length - matching.length,
      projectId: state.project_id,
      worktreeId: state.worktree_id,
    };
    if (workspace) {
      const { entry, worktreeName } = workspace;
      let group = groups.get(entry.id);
      if (!group) {
        group = {
          groupId: entry.id,
          groupKind: 'workspace',
          workspaceId: entry.id,
          workspaceName: entry.name,
          workspaceType: entry.type,
          workspaceColor: entry.color,
          sessions: [],
        };
        groups.set(entry.id, group);
      }
      item.worktreeName = worktreeName;
      group.sessions.push(item);
    } else {
      const localId = '__local_pipelines__';
      const group = groups.get(localId) ?? {
        groupId: localId,
        groupKind: 'local' as const,
        workspaceName: 'Local workflows',
        sessions: [],
      };
      group.sessions.push(item);
      groups.set(localId, group);
    }
  }
  return {
    groups: Array.from(groups.values())
      .filter((group) => group.sessions.length > 0)
      .sort((left, right) =>
        left.workspaceName.localeCompare(right.workspaceName),
      ),
    providersByExecution,
  };
}

export interface ResumeDeps {
  dispatchContinue: (target: UsageLimitedChatTarget) => Promise<void>;
  /**
   * `resumeStartedAt` is epoch ms captured *before* the dispatch, so the clear
   * can tell a stale registry entry from one the resumed turn just recorded by
   * re-hitting the usage limit.
   */
  clearRegistryAndBanner: (
    target: UsageLimitedChatTarget,
    resumeStartedAt: number,
  ) => Promise<void>;
  /** Another resume of the chat in flight makes it busy, not failed (CAN-8505). */
  contentionIsBusy?: boolean;
  /**
   * CAN-9878 R5: why a scheduled Bot resume's dispatch refused, from a closed
   * set, or undefined for any other failure. Only a throw before the send
   * completes counts, never the clear's.
   */
  refusalOf?: (error: unknown) => UsageResumeRefusal | undefined;
}

/** Main-only additions to a resume's result (CAN-8505). */
export interface ResumeUsageLimitedChatsResult extends ResumeUsageLimitedChatsResponse {
  /** Chats a start-now-only resume found busy: nothing was sent or queued. */
  busyTargets?: UsageLimitedChatTarget[];
  /** Why a scheduled Bot resume was refused (CAN-9878 R5). */
  refusal?: UsageResumeRefusal;
  /** The resume prompt a scheduled Bot resume sent or found admitted. */
  resumeMessageId?: string;
  /**
   * CAN-9908: failed targets the daemon chat route refused typed before any
   * write (`isDaemonHostSendRefusal`); a later daemon may take them.
   */
  heldTargets?: UsageLimitedChatTarget[];
}

/**
 * Pure orchestration for resuming usage-limited chats: dispatches `Continue`
 * into each target and, only on a successful dispatch, clears the registry
 * entry and persisted banner for that target. Per-target failures are
 * isolated — one target's failure does not abort the rest of the batch.
 */
export async function resumeUsageLimitedChatsWith(
  req: ResumeUsageLimitedChatsRequest,
  deps: ResumeDeps,
): Promise<ResumeUsageLimitedChatsResult> {
  const failedTargets: UsageLimitedChatTarget[] = [];
  const busyTargets: UsageLimitedChatTarget[] = [];
  const heldTargets: UsageLimitedChatTarget[] = [];
  let resumedCount = 0;
  let refusal: UsageResumeRefusal | undefined;
  for (const target of req.targets) {
    const release = claimTrustedChatResume(target);
    if (!release) {
      (deps.contentionIsBusy ? busyTargets : failedTargets).push(target);
      continue;
    }
    let dispatched = false;
    try {
      // Captured before the dispatch: every usage-limit record the resumed
      // turn writes is necessarily at or after this instant, which is what
      // lets the clear leave it alone.
      const resumeStartedAt = Date.now();
      await deps.dispatchContinue(target);
      dispatched = true;
      await deps.clearRegistryAndBanner(target, resumeStartedAt);
      resumedCount += 1;
    } catch (error) {
      const busy = error instanceof ChatTurnBusyError;
      (busy ? busyTargets : failedTargets).push(target);
      if (!busy && !dispatched && isDaemonHostSendRefusal(error))
        heldTargets.push(target);
      if (!busy && !dispatched && deps.refusalOf)
        refusal ??= deps.refusalOf(error);
    } finally {
      release();
    }
  }
  return {
    resumedCount,
    failedTargets,
    ...(busyTargets.length > 0 ? { busyTargets } : {}),
    ...(heldTargets.length > 0 ? { heldTargets } : {}),
    ...(refusal ? { refusal } : {}),
  };
}

/**
 * Backs the account-change resume modal's resume action: dispatches a resume
 * prompt into each target chat using its own persisted provider/model/session,
 * then clears the usage-limited registry entry and persisted banner for chats
 * that resumed successfully.
 *
 * The resume prompt is `'Continue'` unless the last turn was simply the user's
 * message hitting the usage limit before the agent did anything — in that case
 * the user's last message is re-sent so the never-processed prompt actually
 * runs (see {@link computeUsageLimitResumePrompt}).
 */
export async function handleResumeUsageLimitedChats(
  req: ResumeUsageLimitedChatsRequest,
  getWindow: () => BrowserWindow | null,
  resumeContext?:
    | string
    | {
        attemptId: string;
        userMessageId: string;
        onDispatched: () => void;
      }
    | {
        scheduledInputId: string;
        /**
         * CAN-9910: the automation schedule the resume runs for, kept on a
         * queued row so its rollback hold is checked again on delivery.
         */
        scheduleId?: string;
        gate?: {
          interruption: UsageLimitResumeInterruption;
          requireClearUsage: boolean;
          /**
           * A background Bot or Orchestrator check (CAN-9878): it follows an
           * account switch, waits when usage is not clear at dispatch, and
           * says why a refused dispatch ended.
           */
          followAccount?: boolean;
          /** CAN-10174: armed by the Bot's setting, so it needs it on. */
          armedBySetting?: boolean;
          /** CAN-10174 rule A: sends only the Continue, never the prompt. */
          continueOnly?: boolean;
        };
      }
    /** CAN-10059: a clean quit's Bot chat, from main's restart pass only. */
    | { restart: RestartResumeInterruption },
  /** The notice click's sender; set only by the Resume IPC handler. */
  sender?: UsageResumeSender,
): Promise<ResumeUsageLimitedChatsResult> {
  const scheduled =
    typeof resumeContext === 'object' && 'scheduledInputId' in resumeContext
      ? resumeContext
      : undefined;
  const restart =
    typeof resumeContext === 'object' && 'restart' in resumeContext
      ? resumeContext.restart
      : undefined;
  const requestedInterruption = req.requireClearUsageFor;
  if (
    requestedInterruption !== undefined &&
    (req.targets.length !== 1 || resumeContext !== undefined)
  ) {
    return { resumedCount: 0, failedTargets: req.targets };
  }
  const gatedResume =
    scheduled?.gate ??
    (requestedInterruption === undefined
      ? undefined
      : { interruption: requestedInterruption, requireClearUsage: true });
  const userMessageId =
    typeof resumeContext === 'string'
      ? resumeContext
      : scheduled?.scheduledInputId;
  const authentication =
    typeof resumeContext === 'object' && 'attemptId' in resumeContext
      ? resumeContext
      : undefined;
  const bannerSnapshots = new Map<string, PersistedUsageLimitBannerSnapshot>();
  const dispatchTargets = new Map<string, UsageLimitedChatTarget>();
  const targetKey = (target: UsageLimitedChatTarget): string =>
    `${target.projectId}\0${target.worktreeId}\0${target.chatId}`;
  let resumeMessageId: string | undefined;
  const followAccount =
    scheduled?.gate?.followAccount === true &&
    req.targets.every((target) => isBotProjectId(target.projectId));
  // Returned directly so its delay keeps its census row.
  return resumeUsageLimitedChatsWith(req, {
    ...(followAccount
      ? {
          // Only the two refusal points, each after a confirmed check: any
          // other throw may follow an admitted send, so it is not labelled.
          refusalOf: (error: unknown): UsageResumeRefusal | undefined =>
            !(error instanceof Error)
              ? undefined
              : error.message === USAGE_RESUME_INELIGIBLE
                ? 'ineligible'
                : error.message === BOT_RESUME_NOT_ACCEPTED
                  ? 'not_accepted'
                  : error.message === BOT_RESUME_TURNED_OFF
                    ? 'turned_off'
                    : undefined,
        }
      : {}),
    // Only an Orchestrator or Bot chat's usage check retries; a worktree
    // chat's scheduled resume keeps failing on contention.
    contentionIsBusy:
      scheduled?.gate !== undefined &&
      req.targets.every((target) => isBotProjectId(target.projectId)),
    dispatchContinue: async (target) => {
      validateUsageLimitedChatTarget(target);
      const dispatchTarget = await requireResumeChatTarget(target);
      dispatchTargets.set(targetKey(target), dispatchTarget);
      // An Orchestrator or Bot chat resumes from its notice's own Resume on
      // this computer, bound to the interruption it shows (CAN-8555), or
      // from the usage check bound to it (CAN-8505), which starts now or
      // reports busy. An unbound account-change, sign-in or Remote Control
      // resume is refused before any read, and the notice keeps asking for
      // a message.
      // CAN-10390 R1/R5: a restart's Continue also goes to a chat in a task
      // a Bot created, read now; it then sends as a Bot chat's does.
      const restartTaskBot =
        restart && !isBotProjectId(dispatchTarget.projectId)
          ? await (
              await import('../bots/bot-work-limit')
            ).restartChatBotProjectId(dispatchTarget)
          : null;
      const botResume =
        isBotProjectId(dispatchTarget.projectId) || restartTaskBot !== null;
      // A restart's Continue starts now or is dropped, as a usage check's.
      const scheduledBotResume =
        botResume && (scheduled?.gate !== undefined || restart !== undefined);
      // One resume prompt per interruption, never one per run (CAN-8505).
      const ownUserMessageId = botResume ? undefined : userMessageId;
      let admittedAtClick: ReadonlySet<string> | undefined;
      // CAN-10059 C2: a restart's Continue is only ever a Bot chat's.
      if (restart && !botResume) throw new Error(USAGE_RESUME_INELIGIBLE);
      // R5: the task's Bot is still available.
      if (restartTaskBot !== null)
        await (
          await import('../bots/bot-home')
        ).assertBotTurnHomeAvailable(restartTaskBot);
      if (botResume) {
        if (
          (requestedInterruption === undefined && !scheduledBotResume) ||
          sender?.remote
        )
          throw new Error(USAGE_RESUME_INELIGIBLE);
        await assertResumeBotScope(dispatchTarget);
        // The chat's saved queue rows are restored after a restart before
        // it is read. The user sends it admitted by now are the click's: a
        // Resume refuses input admitted after them (rule B).
        admittedAtClick =
          await getChatQueueService().recoveredAdmittedUserMessageIds(
            dispatchTarget,
          );
      }
      const tabOptions = await buildExistingTabDispatchOptions(
        dispatchTarget.projectId,
        dispatchTarget.worktreeId,
        target.chatId,
      );
      // A terminal-backed one takes its prompt in the terminal, so its notice
      // keeps asking the person to send a message there. A scheduled one
      // finds out at its admission, after the terminal's busy check.
      if (
        botResume &&
        !scheduledBotResume &&
        isTerminalBackedInterfaceMode(tabOptions.interfaceMode)
      )
        throw new Error(USAGE_RESUME_INELIGIBLE);
      const tabsFile = await readChatTabsFile(
        dispatchTarget.projectId,
        dispatchTarget.worktreeId,
        { chatIds: [target.chatId] },
      );
      const tab = tabsFile.tabs.find(
        (candidate) => candidate.id === target.chatId,
      );
      bannerSnapshots.set(
        targetKey(target),
        capturePersistedUsageLimitBannerSnapshot(tab),
      );
      // A restart's interruption is its quit's record, never the registry.
      const interrupted: UsageLimitedChatEntry | undefined = restart
        ? {
            ...target,
            // Its recorded provider: `restartResumeCurrent` requires it.
            provider: tab?.providerType ?? 'claude',
            detectedAt: restart.detectedAt,
            resumeReason: 'app_shutdown',
            interruptedUserMessageId: restart.userMessageId,
            workspaceName: '',
            chatTitle: '',
          }
        : findUsageResumeEntry(
            await readUsageLimitedChats(gatedResume !== undefined),
            target,
          );
      if (restart && !restartResumeCurrent(restart, tab))
        throw new Error(USAGE_RESUME_INELIGIBLE);
      if (
        gatedResume &&
        (!matchesUsageResumeBinding(
          gatedResume.interruption,
          usageResumeBinding(interrupted),
        ) ||
          tab?.providerType !== gatedResume.interruption.provider)
      )
        throw new Error(USAGE_RESUME_INELIGIBLE);
      if (
        gatedResume?.requireClearUsage &&
        !(await usageStillClear(
          gatedResume.interruption,
          undefined,
          followAccount,
        ))
      ) {
        // CAN-9878 R3: a background check waits and tries again instead.
        if (followAccount) throw new ChatTurnBusyError();
        throw new Error(
          'The interrupted provider account’s usage is no longer confirmed clear.',
        );
      }
      const legacyBanner = tab?.llmProviderUsageLimitBanner;
      const awaitingRestart = Object.values(tab?.interruptedTurns ?? {}).some(
        (turn) => !turn.resumedBy && !turn.abandoned,
      );
      if (!interrupted && !legacyBanner && !awaitingRestart)
        throw new Error('This chat no longer has an eligible interruption.');
      if (interrupted?.resumeReason === 'provider_sign_in' && !authentication)
        throw new Error(
          'Codex sign-in recovery requires an attempt-scoped resume request.',
        );
      if (
        authentication &&
        interrupted?.authenticationAttemptId !== authentication.attemptId
      )
        throw new Error(
          'This chat belongs to a different Codex authentication attempt.',
        );
      const pauseAttemptId =
        authentication?.attemptId ?? interrupted?.authenticationAttemptId;
      if (pauseAttemptId)
        getChatQueueService().releaseAuthenticationPause(
          dispatchTarget,
          pauseAttemptId,
        );
      if (!tab) throw new Error('The chat no longer exists.');
      // A previous dispatch may have succeeded before registry/banner cleanup
      // failed. Reconcile its exact accepted prompt instead of sending again.
      if (
        interrupted?.interruptedUserMessageId &&
        tab.messages.some(
          (message) =>
            message.id === tab.lastAcceptedUserMessageId &&
            message.userMessageSource === 'auto_resume' &&
            message.autoResume?.resumesUserMessageId ===
              interrupted.interruptedUserMessageId &&
            message.timestamp >= interrupted.detectedAt,
        )
      ) {
        if (botResume) resumeMessageId = tab.lastAcceptedUserMessageId;
        return;
      }
      const resumeIdFor = (
        resumesUserMessageId: string | undefined,
      ): string | undefined =>
        interrupted
          ? deterministicResumeMessageId(
              JSON.stringify([
                'resume',
                target,
                interrupted.detectedAt,
                resumesUserMessageId,
              ]),
            )
          : undefined;
      // A retry whose Resume the chat already admitted only clears the
      // record (rule B), even if a newer prompt has run since. This
      // interruption's id is known before its prompt is built.
      const boundResumeId =
        authentication?.userMessageId ??
        ownUserMessageId ??
        resumeIdFor(interrupted?.interruptedUserMessageId);
      if (
        botResume &&
        interrupted?.interruptedUserMessageId !== undefined &&
        boundResumeId !== undefined &&
        (await botResumeAdmitted(dispatchTarget, boundResumeId))
      ) {
        resumeMessageId = boundResumeId;
        return;
      }
      const resumeTab =
        botResume && interrupted
          ? withoutSavedOwnResume(tab, resumeIdFor)
          : tab;
      const trusted = buildTrustedAutoResume(
        {
          ...resumeTab,
          providerType: interrupted?.provider ?? tab.providerType,
        },
        interrupted?.resumeReason ??
          (legacyBanner ? 'usage_limit' : 'app_shutdown'),
        interrupted?.detectedAt ?? legacyBanner?.detectedAt,
        interrupted?.interruptedUserMessageId,
      );
      // CAN-10059 C7: a restart never re-sends a prompt the provider may
      // have had (CAN-9964): always the Continue, and nothing else. Neither
      // does a check a Bot's setting armed (CAN-10174 rule A).
      const resumePrompt: typeof trusted =
        restart || scheduled?.gate?.continueOnly === true
          ? {
              text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
              resendsUserMessage: false,
              autoResume: { ...trusted.autoResume, resendsUserMessage: false },
            }
          : trusted;
      const durableResumeMessageId =
        authentication?.userMessageId ??
        ownUserMessageId ??
        resumeIdFor(resumePrompt.autoResume.resumesUserMessageId);
      try {
        if (botResume) {
          if (
            !(gatedResume || restart) ||
            !durableResumeMessageId ||
            !admittedAtClick
          )
            throw new Error(USAGE_RESUME_INELIGIBLE);
          // CAN-10174: the switch is read last before the admission, after
          // the already-admitted returns, so a retry still only clears.
          if (
            scheduled?.gate?.armedBySetting === true &&
            !(await (
              await import('../bots/bot-usage-auto-resume')
            ).botUsageAutoResumeOn(target.projectId))
          )
            throw new Error(BOT_RESUME_TURNED_OFF);
          const admission = await botResumeAdmission(
            target,
            dispatchTarget,
            (registry, current) =>
              restart
                ? restartResumeCurrent(restart, current) &&
                  // CAN-10390 R4: a task chat's restart acts only on the
                  // Home offer of this same interruption.
                  (restartTaskBot === null ||
                    restartRegistryCurrent(
                      restart,
                      findUsageResumeEntry(registry, target),
                    ))
                : matchesUsageResumeBinding(
                    gatedResume?.interruption,
                    usageResumeBinding(findUsageResumeEntry(registry, target)),
                  ),
            durableResumeMessageId,
            {
              lastAcceptedUserMessageId: tab.lastAcceptedUserMessageId,
              admittedUserMessageIds: admittedAtClick,
              interfaceMode: tabOptions.interfaceMode,
            },
            scheduledBotResume,
          );
          resumeMessageId = durableResumeMessageId;
          if (admission === 'admitted') return;
          await dispatchBotUsageResume(
            {
              projectId: dispatchTarget.projectId,
              worktreeId: dispatchTarget.worktreeId,
              chatId: target.chatId,
              text: resumePrompt.text,
              ...(resumePrompt.fileReferences?.length
                ? { fileReferences: resumePrompt.fileReferences }
                : {}),
              ...(resumePrompt.attachmentPaths?.length
                ? { attachmentPaths: resumePrompt.attachmentPaths }
                : {}),
              ...(resumePrompt.attachmentPromptContexts?.length
                ? {
                    attachmentPromptContexts:
                      resumePrompt.attachmentPromptContexts,
                  }
                : {}),
              // One identity per interruption: a repeat adds no prompt.
              userMessageId: durableResumeMessageId,
              // The usage check's turn is its automation run's (CAN-8505).
              ...(scheduled?.gate
                ? {
                    nativeAutomationRunInputId: durableResumeMessageId,
                    ...(scheduled.scheduleId !== undefined
                      ? { nativeAutomationScheduleId: scheduled.scheduleId }
                      : {}),
                  }
                : {}),
              resumesInterruptedTurn: true,
              autoResume: resumePrompt.autoResume,
              ...(resumePrompt.resendsUserMessage && resumePrompt.inputMode
                ? { inputMode: resumePrompt.inputMode }
                : {}),
              ...tabOptions,
            },
            sender,
            scheduledBotResume ? true : undefined,
          );
          return;
        }
        const resumeRequest = {
          projectId: dispatchTarget.projectId,
          worktreeId: dispatchTarget.worktreeId,
          chatId: target.chatId,
          text: resumePrompt.text,
          ...(resumePrompt.fileReferences?.length
            ? { fileReferences: resumePrompt.fileReferences }
            : {}),
          ...(resumePrompt.attachmentPaths?.length
            ? { attachmentPaths: resumePrompt.attachmentPaths }
            : {}),
          ...(resumePrompt.attachmentPromptContexts?.length
            ? {
                attachmentPromptContexts: resumePrompt.attachmentPromptContexts,
              }
            : {}),
          // A queued Resume always has its entry's stable id; only a manual
          // click, a new press each time, mints one (CAN-9908 review E).
          userMessageId: durableResumeMessageId ?? randomUUID(),
          resumesInterruptedTurn: true,
          autoResume: resumePrompt.autoResume,
          initiationSource: 'automation' as const,
          ...(scheduled
            ? {
                nativeAutomationRunInputId: scheduled.scheduledInputId,
                ...(scheduled.scheduleId !== undefined
                  ? { nativeAutomationScheduleId: scheduled.scheduleId }
                  : {}),
              }
            : {}),
          ...(resumePrompt.resendsUserMessage && resumePrompt.inputMode
            ? { inputMode: resumePrompt.inputMode }
            : {}),
          ...tabOptions,
        };
        // CAN-9908: under the daemon chat route the Resume goes to core-daemon
        // as desktop-main:usage-resume and never runs in main. Its initiator
        // comes from the real sender: a Remote Control click is `remote`,
        // which the host send refuses typed so it never reaches the daemon as
        // this computer's user. A local Resume is refused by main first when
        // it is pinned to an account-proxy connection, or has a durable
        // message id, which is every Resume of a recorded interruption
        // (manual, queued, scheduled or restart): the pin and the usage-limit
        // registry flag have no daemon form. These stay refused until the
        // daemon send carries them; #15254's automation wire fields alone do
        // not lift them. Only a Resume with no recorded interruption reaches
        // the daemon route, which refuses its automation facts today. The
        // queue keeps a refused entry.
        const initiator = sender?.remote === true ? 'remote' : 'local';
        if (
          resolveChatMessagingRoute()() === 'daemon' &&
          initiator === 'local' &&
          (interrupted?.accountProxyConnectionId !== undefined ||
            durableResumeMessageId !== undefined)
        )
          throw daemonHostSendUnwired(
            'This resume cannot run on the background service yet.',
          );
        if (
          !(await sendHostChatThroughDaemon(
            resumeRequest,
            'usage-resume',
            initiator,
          ))
        )
          await sendWorktreeChatMessage(resumeRequest, {
            getWindow,
            requiredAccountProxyConnectionId:
              interrupted?.accountProxyConnectionId,
            ...(durableResumeMessageId
              ? { preserveUsageLimitRegistry: true }
              : {}),
          });
        if (
          durableResumeMessageId &&
          isTerminalBackedInterfaceMode(tabOptions.interfaceMode)
        ) {
          const deadline = Date.now() + 30000;
          for (;;) {
            const current = await readChatTabsFile(
              dispatchTarget.projectId,
              dispatchTarget.worktreeId,
              { chatIds: [target.chatId], pageOnly: true },
            );
            const tab = current.tabs.find(
              (candidate) => candidate.id === target.chatId,
            );
            const delivered = scheduled
              ? tab?.lastAcceptedUserMessageId === durableResumeMessageId ||
                (isInputLedger(tab?.inputDelivery) &&
                  tab.inputDelivery.rows.some(
                    (row) =>
                      row.id === durableResumeMessageId &&
                      row.payload.nativeAutomationRunInputId === row.id &&
                      row.state === 'picked-up',
                  ))
              : tab?.messages.some(
                  (message) => message.id === durableResumeMessageId,
                );
            if (delivered) break;
            if (Date.now() >= deadline || getResumeQueue().isStopping())
              throw new Error(
                'Terminal resume delivery has not been confirmed.',
              );
            await delay(250);
          }
        }
        authentication?.onDispatched();
      } catch (error) {
        if (pauseAttemptId)
          await getChatQueueService().pauseForAuthentication(
            dispatchTarget,
            pauseAttemptId,
          );
        throw error;
      }
    },
    clearRegistryAndBanner: async (target, resumeStartedAt) => {
      // A Bot chat's restart leaves a usage record or banner alone; a Bot
      // task's clears the Home offer it acted on (CAN-10390 R4).
      if (restart && isBotProjectId(target.projectId)) return;
      // A successful `Continue` dispatch must always count as resumed, even
      // if this best-effort cleanup fails (e.g. a readChatTabsFile/
      // writeChatTabsFile I/O error). Letting a cleanup failure propagate
      // would wrongly report an already-resumed chat as failed and risk a
      // retry re-dispatching `Continue` into it. Log and move on instead.
      if (authentication) {
        try {
          await clearAuthenticationInterruptedChat(
            target,
            authentication.attemptId,
          );
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error(
            '[usage-limited-chats] Failed to clear authentication-interrupted registry entry after a successful dispatch',
            error,
          );
        }
      } else
        try {
          await clearUsageLimitedChat(target, {
            onlyIfDetectedBefore: resumeStartedAt,
          });
        } catch (error) {
          // eslint-disable-next-line no-console
          console.error(
            '[usage-limited-chats] Failed to clear usage-limited registry entry after a successful dispatch',
            error,
          );
        }
      try {
        await clearPersistedUsageLimitBanner({
          ...(dispatchTargets.get(targetKey(target)) ?? target),
          expectedBannerState: bannerSnapshots.get(targetKey(target)) ?? {},
        });
      } catch (error) {
        // eslint-disable-next-line no-console
        console.error(
          '[usage-limited-chats] Failed to clear persisted usage-limit banner after a successful dispatch',
          error,
        );
      }
    },
  }).then((result) =>
    scheduled && resumeMessageId !== undefined && result.resumedCount === 1
      ? { ...result, resumeMessageId }
      : result,
  );
}

const authenticationResumeClaims = new Map<
  string,
  'in-flight' | 'cleanup-pending'
>();

function authenticationResumeMessageId(claim: string): string {
  return deterministicResumeMessageId(claim);
}

function deterministicResumeMessageId(claim: string): string {
  const digest = createHash('sha256').update(claim, 'utf8').digest('hex');
  const variant = (
    (Number.parseInt(digest[16] ?? '0', 16) & 0x3) |
    0x8
  ).toString(16);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-${variant}${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
}

function usageLimitResumeMessageId(entry: ResumeQueueEntry): string {
  return usageLimitResumeMessageIds(entry)[0] ?? '';
}

function usageLimitResumeMessageIds(entry: ResumeQueueEntry): string[] {
  if (entry.target.kind !== 'chat')
    return [
      deterministicResumeMessageId(
        JSON.stringify(['usage-limit', entry.target, entry.interruptionId]),
      ),
    ];
  return usageLimitedChatTargetReferences(entry.target).map((target) =>
    deterministicResumeMessageId(
      JSON.stringify(['usage-limit', target, entry.interruptionId]),
    ),
  );
}

async function hasAcceptedResumeReceipt(
  target: Extract<ResumeQueueEntry['target'], { kind: 'chat' }>,
  messageIds: ReadonlySet<string>,
): Promise<boolean> {
  const currentTarget = currentUsageLimitedChatTarget(target);
  const tabs = await readResumeChatTabsFile(currentTarget, {
    chatIds: [currentTarget.chatId],
    pageOnly: true,
  });
  const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
  if (!tab) return false;
  return (
    (tab.lastAcceptedUserMessageId !== undefined &&
      messageIds.has(tab.lastAcceptedUserMessageId)) ||
    (isTerminalBackedInterfaceMode(tab.interfaceMode) &&
      tab.messages.some((message) => messageIds.has(message.id)))
  );
}

async function hasPersistedResumeMessage(
  target: Extract<
    ResumeUsageLimitedSessionsRequest['targets'][number],
    { kind: 'chat' }
  >,
  userMessageIds: ReadonlySet<string>,
): Promise<boolean> {
  const currentTarget = currentUsageLimitedChatTarget(target);
  const tabs = await readResumeChatTabsFile(currentTarget, {
    chatIds: [currentTarget.chatId],
  });
  return (
    tabs.tabs
      .find((tab) => tab.id === target.chatId)
      ?.messages.some((message) => userMessageIds.has(message.id)) ?? false
  );
}

async function resolveAuthenticationAttemptId(
  target: ResumeUsageLimitedSessionsRequest['targets'][number],
): Promise<string | undefined> {
  if (target.kind === 'chat') {
    const chatTarget: UsageLimitedChatTarget = {
      projectId: target.projectId,
      worktreeId: target.worktreeId,
      chatId: target.chatId,
    };
    validateUsageLimitedChatTarget(chatTarget);
    const interrupted = (await readUsageLimitedChats(true)).find((entry) =>
      sameUsageLimitedChatTarget(entry, chatTarget),
    );
    if (interrupted?.resumeReason !== 'provider_sign_in') return undefined;
    if (!interrupted.authenticationAttemptId)
      throw new Error(
        'This Codex sign-in recovery record has no authentication attempt.',
      );
    validateId(interrupted.authenticationAttemptId, 'authenticationAttemptId');
    return interrupted.authenticationAttemptId;
  }

  validateId(target.executionId, 'executionId');
  const runtime = createElectronExecutionRuntime();
  const state = await loadExecutionState(
    target.executionId,
    runtime.executionsDir,
  ).catch(() => null);
  if (!state) return undefined;
  const hasProviderSignInReason = state.status_reasons.some(
    (reason) =>
      target.statusReasonIds.includes(reason.id) &&
      reason.kind === 'provider_sign_in',
  );
  if (!hasProviderSignInReason) return undefined;
  const attemptId = state.authentication_pause?.attempt_id;
  if (!attemptId)
    throw new Error(
      'This Codex sign-in pipeline has no authentication attempt.',
    );
  validateId(attemptId, 'authenticationAttemptId');
  return attemptId;
}

export async function handleResumeUsageLimitedSessions(
  req: ResumeUsageLimitedSessionsRequest,
  getWindow: () => BrowserWindow | null,
  queuedResumeMessageId?: string,
): Promise<ResumeUsageLimitedSessionsResponse> {
  if (req.authenticationAttemptId)
    validateId(req.authenticationAttemptId, 'authenticationAttemptId');
  let resumedCount = 0;
  let staleCount = 0;
  const failedTargets: ResumeUsageLimitedSessionsResponse['failedTargets'] = [];
  for (const target of req.targets) {
    let claim: string | undefined;
    let claimKeys: string[] = [];
    let durableClaim = false;
    let dispatched = false;
    let resumeMessageId = queuedResumeMessageId;
    const currentTarget = currentUsageLimitedSessionTarget(target);
    try {
      const persistedAttemptId = await resolveAuthenticationAttemptId(target);
      if (
        req.authenticationAttemptId &&
        persistedAttemptId !== req.authenticationAttemptId
      ) {
        staleCount += 1;
        continue;
      }
      const authenticationAttemptId =
        persistedAttemptId ?? req.authenticationAttemptId;
      if (authenticationAttemptId) {
        await codexLoginManager.assertResumeAllowed(authenticationAttemptId);
        const claimTargets: UsageLimitedSessionTarget[] =
          currentTarget.kind === 'chat'
            ? usageLimitedChatTargetReferences(currentTarget).map(
                (chatTarget): UsageLimitedSessionTarget => ({
                  ...currentTarget,
                  worktreeId: chatTarget.worktreeId,
                }),
              )
            : [currentTarget];
        claimKeys = claimTargets.map((claimTarget) =>
          JSON.stringify([authenticationAttemptId, claimTarget]),
        );
        const candidateClaim = claimKeys[0];
        if (!candidateClaim)
          throw new Error('Could not identify the authentication resume.');
        resumeMessageId ??= authenticationResumeMessageId(candidateClaim);
        const existingKey = claimKeys.find((key) =>
          authenticationResumeClaims.has(key),
        );
        const existingClaim = existingKey
          ? authenticationResumeClaims.get(existingKey)
          : undefined;
        if (existingClaim) {
          if (
            existingClaim === 'cleanup-pending' &&
            currentTarget.kind === 'chat'
          ) {
            await clearAuthenticationInterruptedChat(
              currentTarget,
              authenticationAttemptId,
            );
            await clearCodexAuthenticationResumeClaim(claimKeys);
            for (const key of claimKeys) authenticationResumeClaims.delete(key);
          }
          staleCount += 1;
          continue;
        }
        // Reserve the target before any further async work. A second renderer
        // request can otherwise pass the durable-message probe while the first
        // request is still awaiting the registry claim and dispatch twice.
        claim = candidateClaim;
        for (const key of claimKeys)
          authenticationResumeClaims.set(key, 'in-flight');
        if (currentTarget.kind === 'chat') {
          // A manual Resume also matches one sent under a saved reference. A
          // queued Resume matches only its own ID: a manual Resume it follows,
          // under any reference, is reconciled as resumed at dispatch, not
          // refused as stale (CAN-7254).
          const messageIds = new Set(
            queuedResumeMessageId === undefined
              ? claimKeys.map(authenticationResumeMessageId)
              : [queuedResumeMessageId],
          );
          if (await hasPersistedResumeMessage(currentTarget, messageIds)) {
            try {
              await clearAuthenticationInterruptedChat(
                currentTarget,
                authenticationAttemptId,
              );
            } catch (error) {
              // eslint-disable-next-line no-console
              console.error(
                '[usage-limited-chats] Failed to reconcile an already-dispatched authentication resume',
                error,
              );
            }
            await clearCodexAuthenticationResumeClaim(claimKeys);
            staleCount += 1;
            continue;
          }
          durableClaim = await claimCodexAuthenticationResume(
            candidateClaim,
            claimKeys,
          );
        }
        await codexLoginManager.assertResumeAllowed(authenticationAttemptId);
      }
      if (currentTarget.kind === 'chat') {
        // Only these three fields: the resume message ID hashes the target.
        const chatTarget: UsageLimitedChatTarget = {
          projectId: currentTarget.projectId,
          worktreeId: currentTarget.worktreeId,
          chatId: currentTarget.chatId,
        };
        validateUsageLimitedChatTarget(chatTarget);
        const response = await handleResumeUsageLimitedChats(
          { targets: [chatTarget] },
          getWindow,
          authenticationAttemptId
            ? {
                attemptId: authenticationAttemptId,
                userMessageId:
                  resumeMessageId ??
                  authenticationResumeMessageId(
                    JSON.stringify([authenticationAttemptId, target]),
                  ),
                onDispatched: (): void => {
                  dispatched = true;
                  for (const key of claimKeys)
                    authenticationResumeClaims.set(key, 'cleanup-pending');
                },
              }
            : undefined,
        );
        if (response.failedTargets.length > 0) {
          throw new Error('Chat resume dispatch failed');
        }
        resumedCount += 1;
        if (claim) {
          await clearCodexAuthenticationResumeClaim(claimKeys);
          for (const key of claimKeys) authenticationResumeClaims.delete(key);
        }
        continue;
      }
      if (currentTarget.kind !== 'pipeline') {
        throw new Error('Usage-limited session target kind is invalid');
      }
      validateId(currentTarget.executionId, 'executionId');
      if (
        !Array.isArray(currentTarget.statusReasonIds) ||
        currentTarget.statusReasonIds.length === 0
      ) {
        throw new Error('Pipeline statusReasonIds must not be empty');
      }
      const result = await resumePipelineExecutionFromMain({
        executionId: currentTarget.executionId,
        statusReasonIds: currentTarget.statusReasonIds,
        allowStaleNoop: true,
        initiationSource: 'automation',
        getWindow,
      });
      if (result.status === 'started') resumedCount += 1;
      else staleCount += 1;
      for (const key of claimKeys) authenticationResumeClaims.delete(key);
    } catch (error) {
      failedTargets.push({
        target,
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      if (claim && !dispatched) {
        if (durableClaim)
          await clearCodexAuthenticationResumeClaim(claimKeys).catch(
            () => undefined,
          );
        for (const key of claimKeys) authenticationResumeClaims.delete(key);
      }
    }
  }
  return { resumedCount, staleCount, failedTargets };
}

export function validateResumeQueueRequestTargets(
  req: ResumeUsageLimitedSessionsRequest,
): Map<string, ResumeUsageLimitedSessionsRequest['targets'][number]> {
  if (!Array.isArray(req.targets) || req.targets.length > 500)
    throw new Error('Select at most 500 sessions to resume.');
  return new Map(
    req.targets.map((target) => {
      if (target.kind === 'chat') validateUsageLimitedChatTarget(target);
      else if (target.kind === 'pipeline') {
        validateId(target.executionId, 'executionId');
        if (
          !Array.isArray(target.statusReasonIds) ||
          target.statusReasonIds.length === 0
        )
          throw new Error('Pipeline statusReasonIds must not be empty');
        for (const id of target.statusReasonIds)
          validateId(id, 'statusReasonIds');
      } else throw new Error('Invalid resume target.');
      return [resumeTargetKey(target), target] as const;
    }),
  );
}

export async function resolveResumeQueueItems(
  req: ResumeUsageLimitedSessionsRequest,
): Promise<ResumeQueueItem[]> {
  const requested = validateResumeQueueRequestTargets(req);
  const { groups, providersByExecution } =
    await listUsageLimitedIdleSessionsWithProviders(
      req.authenticationAttemptId
        ? { authenticationAttemptId: req.authenticationAttemptId }
        : {},
    );
  const items = groups.flatMap((group) =>
    group.sessions.flatMap((session): ResumeQueueItem[] => {
      if (!requested.has(resumeTargetKey(session))) return [];
      const selected = requested.get(resumeTargetKey(session));
      const target: UsageLimitedSessionTarget =
        session.kind === 'chat'
          ? {
              kind: 'chat',
              projectId: session.projectId,
              worktreeId: session.worktreeId,
              chatId: session.chatId,
            }
          : {
              kind: 'pipeline',
              executionId: session.executionId,
              statusReasonIds: session.statusReasonIds.filter(
                (id) =>
                  selected?.kind === 'pipeline' &&
                  selected.statusReasonIds.includes(id),
              ),
            };
      if (target.kind === 'pipeline' && !target.statusReasonIds.length)
        return [];
      const providers =
        target.kind === 'pipeline'
          ? Array.from(
              new Set(
                target.statusReasonIds
                  .map((id) =>
                    providersByExecution.get(target.executionId)?.get(id),
                  )
                  .filter((provider): provider is QueueProvider =>
                    Boolean(provider),
                  ),
              ),
            )
          : session.provider
            ? [session.provider]
            : [];
      return [
        {
          target,
          ...(session.kind === 'chat' && session.accountProxyConnectionId
            ? { accountProxyConnectionId: session.accountProxyConnectionId }
            : {}),
          title:
            session.kind === 'chat' ? session.chatTitle : session.pipelineName,
          workspaceName: group.workspaceName,
          providers,
          interruptionId:
            session.kind === 'chat'
              ? String(session.detectedAt)
              : target.kind === 'pipeline'
                ? [...target.statusReasonIds].sort().join(',')
                : '',
        },
      ];
    }),
  );
  return items;
}

async function reconcileResumeQueueEntry(entry: ResumeQueueEntry): Promise<{
  status: 'waiting' | 'resumed' | 'skipped' | 'failed';
  error?: string;
}> {
  const target = entry.target;
  if (target.kind === 'pipeline') {
    const state = await loadExecutionState(
      target.executionId,
      createElectronExecutionRuntime().executionsDir,
    );
    if (!state) return { status: 'skipped' };
    const reasons = new Set([
      ...state.status_reasons.map((reason) => reason.id),
      ...(state.shutdown_checkpoint ? [state.shutdown_checkpoint.id] : []),
    ]);
    return {
      status: target.statusReasonIds.some((id) => reasons.has(id))
        ? 'waiting'
        : 'resumed',
    };
  }
  const tabs = await readResumeChatTabsFile(target, {
    chatIds: [target.chatId],
    pageOnly: true,
  });
  const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
  if (!tab) return { status: 'skipped' };
  const durableMessageIds = new Set(usageLimitResumeMessageIds(entry));
  const resumeMessageIds = new Set([entry.id, ...durableMessageIds]);
  const canonicallyResumed =
    (tab.lastAcceptedUserMessageId !== undefined &&
      resumeMessageIds.has(tab.lastAcceptedUserMessageId)) ||
    (isTerminalBackedInterfaceMode(tab.interfaceMode) &&
      tab.messages.some((message) => resumeMessageIds.has(message.id)));
  if (canonicallyResumed) {
    const current = (await readUsageLimitedChats(true)).find(
      (candidate) =>
        resumeTargetKey({ kind: 'chat', ...candidate }) ===
          resumeTargetKey(target) &&
        String(candidate.detectedAt) === entry.interruptionId,
    );
    if (current?.resumeReason === 'provider_sign_in') {
      const attemptId = current.authenticationAttemptId;
      if (attemptId) {
        const claim = JSON.stringify([attemptId, target]);
        await clearAuthenticationInterruptedChat(target, attemptId);
        await clearCodexAuthenticationResumeClaim(claim);
        authenticationResumeClaims.delete(claim);
      }
    } else if (current) {
      await clearUsageLimitedChat(target, {
        onlyIfDetectedAt: current.detectedAt,
      });
    }
    return { status: 'resumed' };
  }
  // A persisted user prompt without acceptance is an ambiguous external-send
  // window. Never automatically replay it. Other waiting entries can continue.
  if (
    tab.messages.some((message) => resumeMessageIds.has(message.id)) ||
    (tab.transcript?.lastMessageAt ?? 0) > entry.createdAt
  )
    return {
      status: 'failed',
      error:
        'The app stopped during this resume. Check the session before trying again.',
    };
  return { status: 'waiting' };
}

export async function dispatchResumeQueueEntry(
  entry: ResumeQueueEntry,
  getWindow: () => BrowserWindow | null,
): Promise<'resumed' | 'skipped'> {
  const target = entry.target;
  if (target.kind === 'chat') {
    const registry = await readUsageLimitedChats(true);
    const current = registry.find(
      (candidate) =>
        resumeTargetKey({ kind: 'chat', ...candidate }) ===
        resumeTargetKey(target),
    );
    if (
      !current ||
      String(current.detectedAt) !== entry.interruptionId ||
      current.accountProxyConnectionId !== entry.accountProxyConnectionId
    )
      return 'skipped';
    const resumeMessageId = usageLimitResumeMessageId(entry);
    const resumeMessageIds = usageLimitResumeMessageIds(entry);
    if (
      current.resumeReason !== 'provider_sign_in' &&
      (await hasAcceptedResumeReceipt(
        target,
        new Set([entry.id, ...resumeMessageIds]),
      ))
    ) {
      await clearUsageLimitedChat(target, {
        onlyIfDetectedAt: current.detectedAt,
      });
      return 'resumed';
    }
    const dispatchTarget = await requireResumeChatTarget(target);
    if (
      getAllActiveSessionInfos().some(
        (session) =>
          session.projectId === dispatchTarget.projectId &&
          session.worktreeId === dispatchTarget.worktreeId &&
          session.chatId === target.chatId &&
          (session.turnActive || session.pendingMessageCount > 0),
      )
    )
      return 'skipped';
    if (current.resumeReason === 'provider_sign_in') {
      const response = await handleResumeUsageLimitedSessions(
        {
          targets: [target],
          ...(current.authenticationAttemptId
            ? { authenticationAttemptId: current.authenticationAttemptId }
            : {}),
        },
        getWindow,
        entry.id,
      );
      if (response.failedTargets.length)
        throw new Error(response.failedTargets[0].error);
      return response.resumedCount ? 'resumed' : 'skipped';
    }
    const response = await handleResumeUsageLimitedChats(
      { targets: [target] },
      getWindow,
      resumeMessageId,
    );
    // CAN-9908: refused typed by the daemon chat route before any write; the
    // entry stays queued for a daemon that accepts the Resume.
    if (response.heldTargets?.length)
      throw new ResumeQueueEntryHeldError(
        'This resume waits for the background service to accept it.',
      );
    if (response.failedTargets.length)
      throw new Error(
        'Could not resume the session. It remains available in interrupted sessions.',
      );
    return 'resumed';
  }
  const response = await handleResumeUsageLimitedSessions(
    { targets: [target] },
    getWindow,
  );
  if (response.failedTargets.length)
    throw new Error(response.failedTargets[0].error);
  return response.resumedCount ? 'resumed' : 'skipped';
}

function configureUsageLimitResumeQueue(
  getWindow: () => BrowserWindow | null,
  isRendererReady: () => boolean = (): boolean => true,
): void {
  const proxyRecovery = new AccountProxyQuotaRecovery({
    now: Date.now,
    readInterrupted: (): Promise<UsageLimitedChatEntry[]> =>
      readUsageLimitedChats(true),
    readStatus: getAccountProxyStatus,
    pinnedAuthIndex: async (entry): Promise<string | null> => {
      const { chatPins } = await import('../account-proxy/chat-pins-lazy');
      return chatPins().accountProxyChatPinnedAuthIndex(entry);
    },
    readPipelines: (): Promise<AccountProxyPipelineInterruption[]> => {
      const lookupWorkspace = createResumeWorkspaceLookup();
      return readAccountProxyPipelineInterruptions(
        createElectronExecutionRuntime().executionsDir,
        async (projectId, worktreeId) =>
          (await lookupWorkspace(projectId, worktreeId))?.entry.name,
      );
    },
    resolveItems: async (entries): Promise<ResumeQueueItem[]> => {
      const items: ResumeQueueItem[] = [];
      // Bound each existing resolver call to its public admission size.
      for (let offset = 0; offset < entries.length; offset += 500) {
        items.push(
          ...(await resolveResumeQueueItems({
            targets: entries.slice(offset, offset + 500).map((entry) => ({
              kind: 'chat',
              projectId: entry.projectId,
              worktreeId: entry.worktreeId,
              chatId: entry.chatId,
            })),
          })),
        );
      }
      return items;
    },
  });
  let admissionStatus: ReturnType<typeof getAccountProxyStatus> | undefined;
  let admissionCheckedAt = 0;
  let admissionInterruptions:
    | Promise<ReadonlyMap<string, string> | null>
    | undefined;
  let interruptionsCheckedAt = 0;
  const readAdmissionInterruptions = (): Promise<ReadonlyMap<
    string,
    string
  > | null> => {
    if (
      !admissionInterruptions ||
      Date.now() - interruptionsCheckedAt >= 5000
    ) {
      interruptionsCheckedAt = Date.now();
      admissionInterruptions = readUsageLimitedChats(true).then(
        (entries) =>
          new Map(
            entries
              .filter((entry) => entry.accountProxyConnectionId)
              .map((entry) => [
                resumeTargetKey({ kind: 'chat', ...entry }),
                `${entry.detectedAt}:${entry.accountProxyConnectionId}`,
              ]),
          ),
        () => null,
      );
    }
    return admissionInterruptions;
  };
  const readAdmissionStatus = (): ReturnType<typeof getAccountProxyStatus> => {
    if (!admissionStatus || Date.now() - admissionCheckedAt >= 5000) {
      admissionCheckedAt = Date.now();
      admissionStatus = getAccountProxyStatus({
        refresh: true,
        maxAgeMs: 30_000,
      });
    }
    return admissionStatus;
  };
  configureResumeQueue({
    readLiveAutomaticResumeInterruptionKeys: async (suppressed) => {
      const interrupted = await readUsageLimitedChats(true);
      const live = new Set(
        interrupted
          .filter((entry) => entry.accountProxyConnectionId)
          .map(
            (entry) =>
              `${resumeTargetKey({ kind: 'chat', ...entry })}:${entry.detectedAt}`,
          ),
      );
      const executionIds = new Set(
        suppressed
          .filter((entry) => entry.targetKey.startsWith('pipeline:'))
          .map((entry) => entry.targetKey.slice('pipeline:'.length)),
      );
      for (const executionId of Array.from(executionIds)) {
        // Read the canonical file directly, including hidden/terminal runs.
        // An unreadable file fails closed; it cannot erase a user's Stop.
        const state = await loadExecutionState(
          executionId,
          createElectronExecutionRuntime().executionsDir,
        ).catch(() => undefined);
        if (state === undefined) {
          for (const entry of suppressed) {
            if (entry.targetKey === `pipeline:${executionId}`)
              live.add(`${entry.targetKey}:${entry.interruptionId}`);
          }
          continue;
        }
        if (!state) continue;
        const reasons = new Set(
          state.status_reasons.map((reason) => reason.id),
        );
        for (const entry of suppressed) {
          if (
            entry.targetKey === `pipeline:${executionId}` &&
            entry.interruptionId.split(',').some((id) => reasons.has(id))
          ) {
            live.add(`${entry.targetKey}:${entry.interruptionId}`);
          }
        }
      }
      return live;
    },
    collect: (queue) => proxyRecovery.collect(queue),
    reconcile: reconcileResumeQueueEntry,
    dispatch: (entry) => dispatchResumeQueueEntry(entry, getWindow),
    canDispatch: async (entries) => {
      const nextWaitingChat = entries.find(
        (entry) => entry.status === 'waiting',
      );
      if (
        nextWaitingChat?.accountProxyConnectionId &&
        nextWaitingChat.target.kind === 'pipeline'
      ) {
        const state = await loadExecutionState(
          nextWaitingChat.target.executionId,
          createElectronExecutionRuntime().executionsDir,
        ).catch(() => null);
        const selectedReasons = new Set(nextWaitingChat.target.statusReasonIds);
        if (
          !state ||
          !state.status_reasons.some((reason) => selectedReasons.has(reason.id))
        ) {
          // Final dispatch rechecks canonical state and records a stale no-op.
          // An obsolete entry must not remain permanently waiting for quota.
          return true;
        }
        return canResumeAccountProxyPipelineEntry(
          nextWaitingChat,
          state,
          await readAdmissionStatus(),
          Date.now(),
        );
      }
      if (nextWaitingChat?.accountProxyConnectionId) {
        const interrupted = await readAdmissionInterruptions();
        if (!interrupted) return false;
        if (
          interrupted.get(resumeTargetKey(nextWaitingChat.target)) !==
          `${nextWaitingChat.interruptionId}:${nextWaitingChat.accountProxyConnectionId}`
        )
          return true;
        const interruption = proxyQueueInterruption(nextWaitingChat);
        if (
          !interruption ||
          !canResumeAccountProxyChat(
            interruption,
            await readAdmissionStatus(),
            Date.now(),
          )
        )
          return false;
      }
      if (nextWaitingChat?.target.kind === 'chat') {
        const target = nextWaitingChat.target;
        if (nextWaitingChat.accountProxyConnectionId) {
          const resolved = await resolveResumeChatTarget(target);
          if (!resolved) return false;
          // CAN-10128: this preview polls under the resume-queue lock. A
          // daemon-served chat's settings are refused anyway, so its entry
          // waits without a snapshot read (or the read's 30 s deadline). Only
          // a route switch between this check and the gate's own can read.
          const { taskChatSettingsReadByMain } =
            await import('../project-discovery/runtime-state');
          let readByMain = false;
          try {
            readByMain = taskChatSettingsReadByMain(
              resolved.projectId,
              resolved.worktreeId,
            );
          } catch {
            // An undecided scope waits like an unreadable one.
          }
          if (!readByMain) return false;
          const options = await buildExistingTabDispatchOptions(
            resolved.projectId,
            resolved.worktreeId,
            resolved.chatId,
          ).catch(() => null);
          if (!options) return false;
          const provider = nextWaitingChat.providers?.[0];
          if (
            (provider !== 'claude' && provider !== 'codex') ||
            (options.providerType && options.providerType !== provider) ||
            options.aiCreditsRouting?.active ||
            !(await previewAccountProxySessionRoute({
              harness: provider,
              requiredConnectionId: nextWaitingChat.accountProxyConnectionId,
              model: options.model,
              resolveWorkOwner: () =>
                resolveAiCreditsScopeOwner({ kind: 'work', ...resolved }),
            }))
          )
            return false;
        }
        const tabs = await readResumeChatTabsFile(target, {
          chatIds: [target.chatId],
          pageOnly: true,
        });
        const interfaceMode = tabs.tabs.find(
          (tab) => tab.id === target.chatId,
        )?.interfaceMode;
        if (isTerminalBackedInterfaceMode(interfaceMode)) {
          const window = getWindow();
          if (
            !isRendererReady() ||
            !window ||
            window.isDestroyed() ||
            window.webContents.isDestroyed()
          )
            return false;
        }
      }
      return true;
    },
  });
}

export function registerUsageLimitedChatsHandlers(
  getMainWindow: () => BrowserWindow | null,
  isRendererReady?: () => boolean,
): void {
  configureUsageLimitResumeQueue(getMainWindow, isRendererReady);
  registerIpcHandler<[], ResumeQueueSnapshot>(
    IPC_CHANNELS.getResumeQueue,
    async () => getResumeQueueSnapshot(),
  );
  registerIpcHandler<[ResumeUsageLimitedSessionsRequest], ResumeQueueSnapshot>(
    IPC_CHANNELS.enqueueResumeQueue,
    async (_event, req) =>
      enqueueResumeQueueItems(await resolveResumeQueueItems(req)),
  );
  registerIpcHandler<[ResumeQueueControl], ResumeQueueSnapshot>(
    IPC_CHANNELS.controlResumeQueue,
    async (_event, action) => {
      const queue = getResumeQueue();
      await queue.initialize();
      if (action === 'dismiss')
        await suppressDismissedAccountProxyRecovery(queue.snapshot().entries);
      return queue.control(action);
    },
  );
  registerIpcHandler<
    [ListUsageLimitedIdleChatsRequest],
    ListUsageLimitedIdleChatsResponse
  >(IPC_CHANNELS.listUsageLimitedIdleChats, (_event, req) =>
    handleListUsageLimitedIdleChats(req),
  );
  registerIpcHandler<
    [ResumeUsageLimitedChatsRequest],
    ResumeUsageLimitedChatsResponse
  >(IPC_CHANNELS.resumeUsageLimitedChats, (event, req) =>
    handleResumeUsageLimitedChats(
      req,
      getMainWindow,
      undefined,
      usageResumeSenderOf(event),
    ),
  );
  registerIpcHandler<
    [ListUsageLimitedIdleSessionsRequest],
    ListUsageLimitedIdleSessionsResponse
  >(IPC_CHANNELS.listUsageLimitedIdleSessions, (_event, req) =>
    handleListUsageLimitedIdleSessions(req),
  );
  registerIpcHandler<
    [ResumeUsageLimitedSessionsRequest],
    ResumeUsageLimitedSessionsResponse
  >(IPC_CHANNELS.resumeUsageLimitedSessions, (_event, req) =>
    handleResumeUsageLimitedSessions(req, getMainWindow),
  );
}
