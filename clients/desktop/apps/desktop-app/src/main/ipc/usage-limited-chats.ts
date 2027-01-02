import type { UsageResumeRefusal } from '@canopy/desktop-shared/lib/usage-limit-resume-outlook';
import { classifyError } from '@canopy/protocol/app-errors/classification';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import { worktreeNameOf } from '@canopy/protocol/worktree-reference';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import { ORCHESTRATOR_LABEL } from '@canopy/protocol/ui-labels';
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
import { isChatScopeRefusal } from '../canopy-runtime/daemon-chat-session';
import {
  daemonHostSendUnwired,
  pinnedUsageResumeSender,
  daemonRemoteHostSendUnwired,
  isDaemonHostSendRefusal,
  withPinnedUsageResumeSend,
} from '../canopy-runtime/daemon-host-chat-send';
import {
  isMainHostedPromptQueued,
  isMainHostedPromptWithdrawn,
  stoppedMainHostedPrompt,
} from '../canopy-runtime/daemon-chat-provider-event-route';
import {
  asOwnUsageResume,
  OWN_RESUME_SERVICE_OLDER,
  OWN_RESUME_SETTINGS_UNREAD,
  OWN_RESUME_WOULD_SPEND_CREDITS,
  OWN_RESUME_OTHER_PAYER,
  OWN_RESUME_WOULD_USE_PROXY,
} from '../canopy-runtime/own-usage-resume';
import { withStoredSendSettings } from '../lib/stored-send-settings';
import { isBotsExperimentEnabled } from '../bots/gate';
import {
  CORE_CHAT_PINNED_RESUME_BUSY_MESSAGE,
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE,
  CORE_CHAT_RESUME_PAYER_CHANGED_MESSAGE,
  CORE_CHAT_RESUME_TOOLS_OFF_MESSAGE,
  isRefusedResumeMessage,
} from '@canopy/protocol/canopy-core';
import {
  ACCOUNT_PROXY_RESUME_UNSERVED,
  isPinnedResumeReason,
  pinnedResumeRefusal,
} from '../services/pinned-usage-resume';
import { isChatStateConstructionAdmitted } from '../services/chat-state-construction-gate';
import {
  replayNotSentKind,
  resumeToolsRefused,
} from '../canopy-runtime/daemon-chat-send-launch';
import {
  assertKeepsBackgroundWork,
  assertPageHoldsWholeMessage,
  BACKGROUND_WORK_RUNS,
  hasMainHostedLiveSession,
  readHostSendChat,
  readMainHostedChatTail,
  readMainHostedHostChat,
  readMainHostedStoredChat,
  STORED_HISTORY_OWED,
  STORED_SESSION_NONE,
  STORED_SESSION_UNREAD,
  type MainHostedHostChat,
} from '../services/main-hosted-host-chat';
import { mainSendsIntoServedChats } from '../services/served-chat-dispatch';
import { CanopyOperationError } from '@canopy/core-runtime/runtime/errors';
import { hasDaemonAdmittedSend } from '../services/daemon-admitted-sends';
import { noteHostedAutomationTurn } from '../services/hosted-automation-turn';
import { getAccountProxyStatus } from '../account-proxy/service';
import {
  readAccountProxyPipelineInterruptions,
  canResumeAccountProxyPipelineEntry,
} from '../account-proxy/pipeline-recovery';
import {
  AccountProxyQuotaRecovery,
  type AccountProxyPipelineInterruption,
  canResumeAccountProxyChat,
  proxyQueueInterruption,
} from '../account-proxy/quota-recovery';
import { codexLoginManager } from '../auth/codex-login';
import { getDesktopAuthPauseBridge } from '../lib/auth-pause-bridge';
import { isRefusedBeforeSave } from '../agent-runs/background-service-refusal';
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
  type UsageLimitedChatItem,
  type UsageLimitedChatEntry,
  type UsageLimitedChatTarget,
  type UsageLimitResumeInterruption,
  type UsageLimitedSessionGroup,
  type UsageLimitedPipelineSessionItem,
} from '@canopy/desktop-shared/types';
import {
  buildTrustedAutoResume,
  claimOrJoinChatResume,
  claimTrustedChatResume,
} from '../lib/trusted-auto-resume';
import {
  deterministicResumeMessageId,
  resumeSendIds,
} from '../lib/resume-message-ids';
import { endsInAutomaticTurn } from '@canopy/agent-transcript/lib/automatic-turns';
import { isRootUserTurnBoundary } from '@canopy/agent-transcript/lib/turn-boundary';
import {
  describeUsageLimitResumePromptKind,
  USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
} from '@canopy/execution-engine/lib/usage-limit-resume-prompt';
import {
  resumeRefusalReason,
  type ResumeRefusalReason,
} from '@canopy/desktop-shared/lib/resume-refusal-reason';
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
import { readInterruptedChatTranscript } from '../services/interrupted-chat-reads';
import {
  daemonResumeChatBusy,
  daemonResumeChatRuns,
  daemonResumeChatSkips,
  dispatchCheckedResume,
  expiredResumeSession,
  findResumeTask,
  listResumeChatRows,
  orResumeChatUnread,
  passes,
  readBeforeResumeStart,
  readDaemonResumeChat,
  readDaemonResumeTabs,
  readResumePreviewMessages,
  reconcileResumeOrWait,
  ResumeChatBusyError,
  RESUME_UNCERTAIN,
  readResumeReceiptOf,
  type ResumeCheck,
  resumeChatsOnDaemon,
  ResumeChatUnreadError,
  RESUME_UNREAD,
  resumeEndOf,
  resumeRetryOf,
  scopeHoldsResumeChat,
  unreadAsAnswer,
  withinReadLimit,
} from '../lib/resume-chat-reads';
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
import {
  continueRunsOnceResumed,
  resumeRunInTurn,
} from '../pipelines/chat-resume-continues-run';
import { resumePipelineExecutionFromMain } from '../pipelines/pipeline-resume-service';
import { isRealWorkspaceTarget } from '@canopy/desktop-shared/node/lib/chat-targets';
import {
  assertChatScopeAcceptsTurns,
  retiredChatScopeReason,
  RetiredChatScopeError,
} from '../lib/retired-chat-scope-guard';
import {
  isStartBusy,
  SERVICE_BUSY_READ_MESSAGE,
  SERVICE_BUSY_SEND_MESSAGE,
} from '../canopy-runtime/service-overload-repeat';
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

function isFlatCoworkTarget(target: UsageLimitedChatTarget): boolean {
  return (
    target.worktreeId === COWORK_HOME_WORKTREE_ID &&
    target.projectId !== STANDALONE_CHAT_PROJECT_ID &&
    !isBotProjectId(target.projectId) &&
    resumeChatsOnDaemon()
  );
}

async function findResumeChatEntry(
  projectId: string,
  chatId: string,
  afresh: boolean,
): Promise<{ entryId: string | null; archivedInEntryId: string | null }> {
  const { findWorkEntryForChat } = await import('../lib/work-entry-chat-owner');
  return findResumeTask(
    projectId,
    chatId,
    (progress) =>
      findWorkEntryForChat(projectId, chatId, progress, {
        strict: resumeChatsOnDaemon(),
      }),
    afresh,
  );
}

const RESUME_LOOKUP_UNREAD =
  'This resume waits until the background service can read where the chat is kept in its project.';

async function resolveResumeChatTarget(
  target: UsageLimitedChatTarget,
  afresh = false,
): Promise<UsageLimitedChatTarget | null> {
  const flat = isFlatCoworkTarget(target);
  if (target.projectId !== STANDALONE_CHAT_PROJECT_ID && !flat) return target;
  const projectId = flat
    ? target.projectId
    : resolveCoworkWorkspaceId(target.worktreeId);
  const owner = await findResumeChatEntry(
    projectId,
    target.chatId,
    afresh,
  ).catch(async (error: unknown) => {
    if (!resumeChatsOnDaemon()) throw error;
    if (flat && (await scopeHoldsResumeChat(target)))
      return { entryId: null, archivedInEntryId: null };
    throw new ResumeChatUnreadError(
      error instanceof ResumeChatUnreadError ? error.failure : error,
      RESUME_LOOKUP_UNREAD,
    );
  });
  if (owner.archivedInEntryId && !owner.entryId) return null;
  return {
    projectId,
    worktreeId: owner.entryId ?? COWORK_HOME_WORKTREE_ID,
    chatId: target.chatId,
  };
}

async function findSavedUsageLimit(
  entries: UsageLimitedChatEntry[],
  target: UsageLimitedChatTarget,
): Promise<UsageLimitedChatEntry | undefined> {
  const own = findUsageResumeEntry(entries, target);
  if (
    own ||
    target.projectId === STANDALONE_CHAT_PROJECT_ID ||
    isBotProjectId(target.projectId) ||
    target.worktreeId === COWORK_HOME_WORKTREE_ID
  )
    return own;
  const home = { ...target, worktreeId: COWORK_HOME_WORKTREE_ID };
  const saved = findUsageResumeEntry(entries, home);
  if (!saved || !isFlatCoworkTarget(home)) return undefined;
  const moved = await resolveResumeChatTarget(home);
  return moved?.worktreeId === target.worktreeId ? saved : undefined;
}

async function savedUsageLimitTarget(
  target: UsageLimitedChatTarget,
  strict: boolean,
): Promise<UsageLimitedChatTarget> {
  if (!resumeChatsOnDaemon() || !isRecord(target)) return target;
  const { projectId, worktreeId, chatId } = target;
  if (
    typeof projectId !== 'string' ||
    typeof worktreeId !== 'string' ||
    typeof chatId !== 'string'
  )
    return target;
  const entries = strict
    ? await orResumeChatUnread(readUsageLimitedChats(true))
    : await readUsageLimitedChats(true).catch(() => undefined);
  const saved = entries && (await findSavedUsageLimit(entries, target));
  return saved
    ? {
        projectId: saved.projectId,
        worktreeId: saved.worktreeId,
        chatId: saved.chatId,
      }
    : target;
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

async function assertStillAtHome(
  target: UsageLimitedChatTarget,
  readIn: UsageLimitedChatTarget,
): Promise<void> {
  const current = currentUsageLimitedChatTarget(target);
  if (
    !resumeChatsOnDaemon() ||
    readIn.worktreeId !== COWORK_HOME_WORKTREE_ID ||
    (current.projectId !== STANDALONE_CHAT_PROJECT_ID &&
      !isFlatCoworkTarget(current))
  )
    return;
  const again = await resolveResumeChatTarget(current, true);
  if (again?.worktreeId !== COWORK_HOME_WORKTREE_ID)
    throw new ResumeChatUnreadError(
      new Error('The chat moved to its Work Entry while it was read.'),
    );
}

async function readResumeChatTabsFile(
  target: UsageLimitedChatTarget,
  selection: ChatReadSelection,
  check?: ResumeCheck,
): Promise<ChatTabsFile> {
  const resolved = await requireResumeChatTarget(target);
  const tabs = resumeChatsOnDaemon()
    ? await readDaemonResumeChat(resolved, check)
    : await readChatTabsFile(
        resolved.projectId,
        resolved.worktreeId,
        selection,
      );
  if (!tabs.tabs.some(({ id }) => id === target.chatId))
    await assertStillAtHome(target, resolved);
  return tabs;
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
  unread?: ResumeChatUnreadError;
} | null>;

function unreadLocation(error: unknown): ResumeChatUnreadError {
  if (error instanceof ResumeChatUnreadError) return error;
  throw error;
}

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
    const saved =
      worktreeId && chatId ? { projectId, worktreeId, chatId } : undefined;
    const movedTarget =
      saved &&
      (projectId === STANDALONE_CHAT_PROJECT_ID || isFlatCoworkTarget(saved))
        ? saved
        : undefined;
    if (projectId === STANDALONE_CHAT_PROJECT_ID) {
      if (!worktreeId) return null;
      projectId = resolveCoworkWorkspaceId(worktreeId);
      worktreeId = undefined;
    }
    let pending = workspaces.get(projectId);
    if (!pending) {
      pending = readWorkspace(projectId);
      workspaces.set(projectId, pending);
    }
    const workspace = await pending;
    if (!workspace) return null;
    const chatTarget = movedTarget
      ? await resolveResumeChatTarget(movedTarget).catch(unreadLocation)
      : undefined;
    if (chatTarget instanceof ResumeChatUnreadError)
      return { entry: workspace.entry, worktreeName: '', unread: chatTarget };
    if (movedTarget && !chatTarget) return null;
    if (chatTarget) worktreeId = chatTarget.worktreeId;
    if (worktreeId && !chatTarget && !workspace.worktreeNames.has(worktreeId))
      return null;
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
  if (req.target !== undefined && req.includeResumePreview !== undefined)
    throw classifyError(
      new Error('includeResumePreview is not accepted with target'),
      'input.not_accepted',
    );
  const reads = createUsageLimitedListingReads();
  const groups =
    req.target !== undefined
      ? await listUsageLimitedChatForTarget(req, req.target)
      : await listUsageLimitedIdleChats(
          req,
          createResumeWorkspaceLookup(),
          reads,
        );
  const filter = { provider: req.provider };
  const listed = groups
    .map((group) => ({
      ...group,
      chats: group.chats.filter((chat) => matchesListing(chat, filter)),
    }))
    .filter((group) => group.chats.length > 0);
  if (listed.length === 0) refuseUnreadListing(reads, filter);
  return listed;
}

async function assertResumeBotScope(
  target: UsageLimitedChatTarget,
): Promise<void> {
  if (!isBotProjectId(target.projectId)) return;
  const { assertBotChatScope } = await import('../bots/bot-chat-scope');
  await assertBotChatScope(target, 'send');
}

export interface UsageResumeSender {
  readonly remote: boolean;
}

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

const BOT_RESUME_NOT_ACCEPTED =
  'The resume was stopped before the chat accepted it.';
const BOT_RESUME_TURNED_OFF = 'Resume after usage limits is off.';

async function dispatchBotUsageResume(
  request: ChatSendMessageRequest,
  sender: UsageResumeSender | undefined,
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
  if (!(await botResumeAdmitted(request, request.userMessageId)))
    throw new Error(BOT_RESUME_NOT_ACCEPTED);
}

const MAX_RESUME_RESENDS = 2;

const SHOWN_RESUME_REASONS: ReadonlySet<string> = new Set([
  ACCOUNT_PROXY_RESUME_UNSERVED,
  CORE_CHAT_PINNED_RESUME_BUSY_MESSAGE,
  SERVICE_BUSY_READ_MESSAGE,
  SERVICE_BUSY_SEND_MESSAGE,
  STORED_SESSION_UNREAD,
  STORED_SESSION_NONE,
  STORED_HISTORY_OWED,
  CORE_CHAT_RESUME_ACCOUNT_UNKNOWN_MESSAGE,
  CORE_CHAT_RESUME_OTHER_ACCOUNT_MESSAGE,
  CORE_CHAT_RESUME_PAYER_CHANGED_MESSAGE,
  CORE_CHAT_RESUME_TOOLS_OFF_MESSAGE,
  OWN_RESUME_SERVICE_OLDER,
  OWN_RESUME_SETTINGS_UNREAD,
  OWN_RESUME_WOULD_SPEND_CREDITS,
  OWN_RESUME_OTHER_PAYER,
  OWN_RESUME_WOULD_USE_PROXY,
  'The desktop daemon is not reachable now.',
  'This chat has settings that cannot be read here yet.',
  'This chat could not be read just now, so nothing was sent. Try again.',
]);

function chatReadReason(error: unknown): string {
  return error instanceof Error &&
    (SHOWN_RESUME_REASONS.has(error.message) ||
      error.message === BACKGROUND_WORK_RUNS)
    ? error.message
    : "This chat's settings cannot be read here yet.";
}

function isUnreadBeforeSave(error: unknown): error is CanopyOperationError {
  return (
    error instanceof CanopyOperationError &&
    error.payload.code === 'core.chat.settings.unread' &&
    isRefusedBeforeSave(error)
  );
}

function resumeReadLasts(error: unknown): boolean {
  return (
    isDaemonHostSendRefusal(error) &&
    !resumeRetryOf(error) &&
    !isUnreadBeforeSave(error)
  );
}

async function readResumeChat(target: UsageLimitedChatTarget): Promise<{
  readonly chat: MainHostedHostChat | undefined;
  readonly stored: boolean;
}> {
  if (hasMainHostedLiveSession(target)) {
    const chat = await readMainHostedHostChat(target);
    if (chat) await assertKeepsBackgroundWork(target, chat.options);
    return { chat, stored: false };
  }
  return { chat: await readMainHostedStoredChat(target), stored: true };
}

function resumeExplanationOf(error: unknown): string | undefined {
  if (!(error instanceof Error)) return undefined;
  if (isStartBusy(error)) return SERVICE_BUSY_SEND_MESSAGE;
  return replayNotSentKind(error) ||
    error instanceof RetiredChatScopeError ||
    error instanceof ResumeChatBusyError ||
    SHOWN_RESUME_REASONS.has(error.message) ||
    isRefusedResumeMessage(error.message) ||
    isPinnedResumeReason(error.message)
    ? error.message
    : undefined;
}

async function pinnedMainHostedResume(
  target: UsageLimitedChatTarget,
  connectionId: string,
): Promise<
  | { readonly chat: MainHostedHostChat | undefined; readonly stored: boolean }
  | { readonly wait: string; readonly held: boolean; readonly lasts: boolean }
> {
  if (!pinnedUsageResumeSender())
    return { wait: ACCOUNT_PROXY_RESUME_UNSERVED, held: true, lasts: true };
  let read: Awaited<ReturnType<typeof readResumeChat>>;
  try {
    read = await withinReadLimit(readResumeChat(target));
  } catch (error) {
    return {
      wait: chatReadReason(error),
      held: true,
      lasts: resumeReadLasts(error),
    };
  }
  const { chat, stored } = read;
  if (!chat) return { chat, stored };
  const refusal = await pinnedResumeRefusal(
    { ...chat.options, ...target },
    connectionId,
  );
  return refusal === undefined
    ? { chat, stored }
    : { wait: refusal, held: false, lasts: false };
}

export async function pinnedResumeQueueWait(
  entry: Pick<ResumeQueueEntry, 'accountProxyConnectionId' | 'providers'>,
  target: UsageLimitedChatTarget,
): Promise<string | false | undefined> {
  if (!entry.accountProxyConnectionId) return undefined;
  const pinned = await pinnedMainHostedResume(
    target,
    entry.accountProxyConnectionId,
  );
  if ('wait' in pinned) return pinned.wait;
  const provider = entry.providers?.[0];
  if (
    !pinned.chat ||
    (pinned.chat.tab.providerType && pinned.chat.tab.providerType !== provider)
  )
    return false;
  return undefined;
}

async function dispatchMainHostedUsageResume(
  target: UsageLimitedChatTarget,
  dispatchTarget: UsageLimitedChatTarget,
  context: {
    readonly sender: UsageResumeSender | undefined;
    readonly userMessageId: string | undefined;
    readonly gate:
      | {
          readonly interruption: UsageLimitResumeInterruption;
          readonly requireClearUsage: boolean;
          readonly continueOnly?: boolean;
        }
      | undefined;
    readonly scheduled: boolean;
    readonly restart: RestartResumeInterruption | undefined;
    readonly authenticationAttemptId: string | undefined;
  },
): Promise<string> {
  const { gate, restart } = context;
  if (context.sender?.remote) throw daemonRemoteHostSendUnwired();
  const refuse = (): never => {
    throw daemonHostSendUnwired(
      'This chat cannot be resumed from here yet. Send a message in it to continue.',
    );
  };
  if (restart) await assertRestartResumeCurrent(restart, dispatchTarget);
  const interrupted = findUsageResumeEntry(
    await orResumeChatUnread(
      readUsageLimitedChats(
        gate !== undefined ||
          context.scheduled ||
          context.userMessageId !== undefined,
      ),
    ),
    target,
  );
  if (restart && !restartRegistryCurrent(restart, interrupted))
    throw new Error(USAGE_RESUME_INELIGIBLE);
  if (!interrupted) return refuse();
  if (
    gate &&
    !matchesUsageResumeBinding(
      gate.interruption,
      usageResumeBinding(interrupted),
    )
  )
    throw new Error(USAGE_RESUME_INELIGIBLE);
  if (gate?.requireClearUsage && !(await usageStillClear(gate.interruption)))
    throw new Error(
      'The interrupted provider account’s usage is no longer confirmed clear.',
    );
  const { interruptedUserMessageId: resumed } = interrupted;
  if (
    !resumed ||
    interrupted.authenticationAttemptId !== context.authenticationAttemptId ||
    (interrupted.resumeReason === 'provider_sign_in') !==
      (context.authenticationAttemptId !== undefined)
  )
    return refuse();
  const pin = interrupted.accountProxyConnectionId;
  const sendPinned = pin === undefined ? undefined : pinnedUsageResumeSender();
  if (pin !== undefined && !sendPinned)
    throw daemonHostSendUnwired(ACCOUNT_PROXY_RESUME_UNSERVED);
  let chat: MainHostedHostChat | undefined;
  let stored: boolean;
  if (pin === undefined)
    ({ chat, stored } = await readResumeSettings(dispatchTarget));
  else {
    const pinned = await pinnedMainHostedResume(dispatchTarget, pin);
    if ('wait' in pinned) {
      const refusal = pinned.held
        ? daemonHostSendUnwired(pinned.wait)
        : new Error(pinned.wait);
      throw pinned.lasts ? refusal : passes(refusal);
    }
    ({ chat, stored } = pinned);
  }
  if (!chat) throw new Error('The chat no longer exists.');
  const busyRefusal = (): Error =>
    passes(
      daemonHostSendUnwired(
        pin === undefined
          ? 'This chat is running a turn.'
          : CORE_CHAT_PINNED_RESUME_BUSY_MESSAGE,
      ),
    );
  if (chat.tab.providerType !== interrupted.provider)
    throw new Error(USAGE_RESUME_INELIGIBLE);
  if (isTerminalBackedInterfaceMode(chat.options.interfaceMode))
    throw daemonHostSendUnwired('Send a message in its terminal to continue.');
  if (pin === undefined || stored) {
    const expired = await expiredResumeSession(dispatchTarget);
    if (expired !== undefined) throw daemonHostSendUnwired(expired);
  }
  const firstId =
    context.userMessageId ??
    deterministicResumeMessageId(
      JSON.stringify(['resume', target, interrupted.detectedAt, resumed]),
    );
  const ids = resumeSendIds(firstId);
  const tail = await orResumeChatUnread(readMainHostedChatTail(dispatchTarget));
  const own = tail.findIndex((message) => ids.includes(message.id));
  if (
    own >= 0 &&
    tail
      .slice(own + 1)
      .some(
        (message) =>
          !ids.includes(message.id) && isRootUserTurnBoundary(message),
      )
  )
    return refuse();
  const messages = own < 0 ? tail : tail.slice(0, own);
  const trusted = buildTrustedAutoResume(
    { messages: [...messages], providerType: interrupted.provider },
    interrupted.resumeReason ?? 'usage_limit',
    interrupted.detectedAt,
    resumed,
  );
  const prompt: typeof trusted =
    restart || gate?.continueOnly
      ? {
          text: USAGE_LIMIT_RESUME_CONTINUE_PROMPT,
          resendsUserMessage: false,
          autoResume: { ...trusted.autoResume, resendsUserMessage: false },
        }
      : trusted;
  assertPageHoldsWholeMessage(messages, prompt);
  let withoutTools = false;
  let failedSends = 0;
  for (const [index, userMessageId] of ids.entries()) {
    const spent = isMainHostedPromptWithdrawn({
      ...dispatchTarget,
      userMessageId,
    });
    const saved =
      index === 0 ? own >= 0 : tail.some(({ id }) => id === userMessageId);
    if (
      !saved &&
      (await daemonResumeChatBusy(
        dispatchTarget,
        context.authenticationAttemptId !== undefined,
      ))
    )
      throw busyRefusal();
    if (context.scheduled)
      noteHostedAutomationTurn({ ...dispatchTarget, userMessageId });
    try {
      const built: ChatSendMessageRequest = {
        ...chat.options,
        ...(withoutTools && { deferredToolsAllowed: false }),
        projectId: dispatchTarget.projectId,
        worktreeId: dispatchTarget.worktreeId,
        chatId: dispatchTarget.chatId,
        userMessageId,
        text: prompt.text,
        fileReferences: prompt.fileReferences,
        attachmentPaths: prompt.attachmentPaths,
        attachmentPromptContexts: prompt.attachmentPromptContexts,
        inputMode: prompt.resendsUserMessage ? prompt.inputMode : undefined,
        resumesInterruptedTurn: true,
        autoResume: prompt.autoResume,
        initiationSource: 'automation',
      };
      const request = stored
        ? await withStoredSendSettings(built).catch((error: unknown) => {
            const refusal = daemonHostSendUnwired(chatReadReason(error));
            throw resumeReadLasts(error) ? refusal : passes(refusal);
          })
        : built;
      if (pin !== undefined && sendPinned)
        await withPinnedUsageResumeSend(request, () =>
          sendPinned(request, pin),
        );
      else
        await dispatchLocalWorktreeChatMessage(
          asOwnUsageResume(request, interrupted.usageResumeAccountEmail),
          undefined,
          false,
          undefined,
          'usage-resume',
        );
      return userMessageId;
    } catch (error) {
      if (error instanceof ChatTurnBusyError) throw busyRefusal();
      if (
        pin === undefined &&
        (await isMainHostedPromptQueued({ ...dispatchTarget, userMessageId }))
      )
        return userMessageId;
      const toolsOff = !withoutTools && resumeToolsRefused(error);
      if (toolsOff) withoutTools = true;
      const neverRan = toolsOff || replayNotSentKind(error) === 'never_ran';
      if (!spent && !neverRan) failedSends += 1;
      if (
        stoppedMainHostedPrompt({ ...dispatchTarget, userMessageId }) ||
        (!neverRan &&
          !isMainHostedPromptWithdrawn({ ...dispatchTarget, userMessageId })) ||
        failedSends > MAX_RESUME_RESENDS ||
        index === ids.length - 1
      )
        throw isUnreadBeforeSave(error) ? passes(error) : error;
    }
  }
  return refuse();
}

async function readResumeSettings(
  target: UsageLimitedChatTarget,
): Promise<Awaited<ReturnType<typeof readResumeChat>>> {
  const served = mainSendsIntoServedChats(target.projectId);
  try {
    return await withinReadLimit(
      served
        ? readHostSendChat(target).then((chat) => ({ chat, stored: false }))
        : readResumeChat(target),
    );
  } catch (error) {
    const unfit = served ? undefined : resumeEndOf(error);
    if (unfit !== undefined) throw passes(daemonHostSendUnwired(unfit));
    if (isDaemonHostSendRefusal(error)) throw error;
    throw new ResumeChatUnreadError(error);
  }
}

async function assertRestartResumeCurrent(
  restart: RestartResumeInterruption,
  dispatchTarget: UsageLimitedChatTarget,
): Promise<void> {
  const bot = await (
    await import('../bots/bot-work-limit')
  ).restartChatBotProjectId(dispatchTarget);
  if (bot === null) throw new Error(USAGE_RESUME_INELIGIBLE);
  await (await import('../bots/bot-home')).assertBotTurnHomeAvailable(bot);
  const { tabs } = await readDaemonResumeChat(dispatchTarget);
  const tab = tabs.find(({ id }) => id === dispatchTarget.chatId);
  if (
    tab?.lastAcceptedUserMessageId !== restart.userMessageId ||
    tab.providerType !== restart.provider
  )
    throw new Error(USAGE_RESUME_INELIGIBLE);
}

async function resolveDaemonBotResume(
  target: UsageLimitedChatTarget,
  dispatchTarget: UsageLimitedChatTarget,
  context: {
    readonly sender: UsageResumeSender | undefined;
    readonly gate: UsageLimitResumeInterruption | undefined;
    readonly restart: RestartResumeInterruption | undefined;
  },
): Promise<string> {
  const { gate, restart } = context;
  if (context.sender?.remote || (!gate && !restart))
    throw new Error(USAGE_RESUME_INELIGIBLE);
  await assertResumeBotScope(dispatchTarget);
  const recorded = restart
    ? undefined
    : findUsageResumeEntry(await readUsageLimitedChats(true), target);
  if (gate && !matchesUsageResumeBinding(gate, usageResumeBinding(recorded)))
    throw new Error(USAGE_RESUME_INELIGIBLE);
  const resumed = restart?.userMessageId ?? recorded?.interruptedUserMessageId;
  const detectedAt = restart?.detectedAt ?? recorded?.detectedAt;
  if (resumed !== undefined && detectedAt !== undefined) {
    const userMessageId = deterministicResumeMessageId(
      JSON.stringify(['resume', target, detectedAt, resumed]),
    );
    if (await botResumeAdmitted(dispatchTarget, userMessageId, resumed))
      return userMessageId;
  }
  throw daemonHostSendUnwired(
    `Chats with ${isBotsExperimentEnabled() ? 'Bots' : ORCHESTRATOR_LABEL} can't be resumed here yet. Send a message in the chat instead.`,
  );
}

interface BotResumeClickSnapshot {
  readonly lastAcceptedUserMessageId: string | undefined;
  readonly admittedUserMessageIds: ReadonlySet<string>;
  readonly interfaceMode: Awaited<
    ReturnType<typeof buildExistingTabDispatchOptions>
  >['interfaceMode'];
}

function botResumeAdmitted(
  target: UsageLimitedChatTarget,
  userMessageId: string,
  resumesUserMessageId?: string,
): Promise<boolean> {
  return hasDaemonAdmittedSend(target, userMessageId, resumesUserMessageId);
}

async function botResumeAdmission(
  target: UsageLimitedChatTarget,
  dispatchTarget: UsageLimitedChatTarget,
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
  const [registryAgain, { interfaceMode: interfaceModeAgain }] =
    await readBindingAndMode();
  const tab = tabsFile.tabs.find((candidate) => candidate.id === target.chatId);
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
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    worktreeId === APP_ADVISOR_WORKTREE_ID
  )
    return [];
  try {
    await assertResumeBotScope(chatTarget);
  } catch {
    return [];
  }
  const entries = await readUsageLimitedChats(resumeChatsOnDaemon());
  const entry = await findSavedUsageLimit(entries, chatTarget).catch(
    (error: unknown): undefined => {
      unreadAsAnswer(error);
      return undefined;
    },
  );
  if (!entry) return [];
  if (
    !isBotProjectId(projectId) &&
    (await daemonResumeChatRuns(() => resolveResumeChatTarget(chatTarget)))
  )
    return [];
  const sessions = isBotProjectId(projectId) ? [] : getAllActiveSessionInfos();
  const groups = buildUsageLimitedChatGroups(
    [entry],
    req.provider,
    { activeChatIds: sessions.map((session) => session.chatId), sessions },
    () => true,
  );
  const moved = findUsageResumeEntry(entries, chatTarget) === undefined;
  const usageResumeInterruption =
    req.includeUsageResumeInterruption && !moved
      ? usageResumeBinding(entry)
      : undefined;
  return groups.map((group) => ({
    ...group,
    chats: group.chats.map((chat) => ({
      ...chat,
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

interface UsageLimitedListingReads {
  entries: () => ReturnType<typeof readUsageLimitedChats>;
  tabs: (projectId: string, worktreeId: string) => Promise<ListedChatTabs>;
  transcript: (
    target: UsageLimitedChatTarget,
    interrupted: boolean,
  ) => Promise<PersistedChatMessage[] | undefined>;
  unread: { readonly chat: UsageLimitedChatItem; readonly error: unknown }[];
}

type ListedChatTabs = Awaited<ReturnType<typeof listResumeChatRows>>;

function matchesListing(
  chat: UsageLimitedChatItem,
  req: ListUsageLimitedIdleSessionsRequest,
): boolean {
  return (
    (!req.provider || !chat.accountProxyConnectionId) &&
    (!req.resumeReason || chat.resumeReason === req.resumeReason) &&
    (!req.authenticationAttemptId ||
      chat.authenticationAttemptId === req.authenticationAttemptId)
  );
}

function refuseUnreadListing(
  reads: UsageLimitedListingReads,
  req: ListUsageLimitedIdleSessionsRequest,
): void {
  const outage = reads.unread.find(
    ({ chat, error }) =>
      matchesListing(chat, req) &&
      !isChatScopeRefusal(
        error instanceof ResumeChatUnreadError ? error.failure : error,
      ),
  );
  if (outage) throw outage.error;
}

function createUsageLimitedListingReads(): UsageLimitedListingReads {
  let entries: ReturnType<typeof readUsageLimitedChats> | undefined;
  const tabs = new Map<string, Promise<ListedChatTabs>>();
  const transcripts = new Map<
    string,
    Promise<PersistedChatMessage[] | undefined>
  >();
  return {
    entries: () => (entries ??= readUsageLimitedChats(resumeChatsOnDaemon())),
    tabs: (projectId, worktreeId): Promise<ListedChatTabs> => {
      const key = `${projectId}\0${worktreeId}`;
      const pending =
        tabs.get(key) ?? listResumeChatRows(projectId, worktreeId);
      tabs.set(key, pending);
      return pending;
    },
    transcript: (
      target,
      interrupted,
    ): Promise<PersistedChatMessage[] | undefined> => {
      const key = `${target.projectId}\0${target.worktreeId}\0${target.chatId}\0${interrupted}`;
      let pending = transcripts.get(key);
      if (!pending) {
        pending = (
          interrupted
            ? readInterruptedChatTranscript(target)
            : readResumePreviewMessages(target)
        ).catch(() => undefined);
        transcripts.set(key, pending);
      }
      return pending;
    },
    unread: [],
  };
}

async function listUsageLimitedIdleChats(
  req: ListUsageLimitedIdleChatsRequest,
  lookupWorkspace: ResumeWorkspaceLookup,
  reads: UsageLimitedListingReads,
): Promise<ListUsageLimitedIdleChatsResponse> {
  const entries = await reads.entries();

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
      let context: Awaited<ReturnType<ResumeWorkspaceLookup>>;
      const interrupted = chat.resumeReason === 'app_shutdown';
      let tabsFile: ListedChatTabs | undefined;
      try {
        context = await lookupWorkspace(
          chat.projectId,
          chat.worktreeId,
          chat.chatId,
        );
        if (!context) continue;
        const { projectId, worktreeId } = context.chatTarget ?? chat;
        if (!context.unread)
          tabsFile = await reads
            .tabs(projectId, worktreeId)
            .catch((error: unknown) => {
              if (interrupted || !resumeChatsOnDaemon()) throw error;
              return undefined;
            });
      } catch (error) {
        reads.unread.push({ chat, error });
        continue;
      }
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
      if (tabsFile?.runningChatIds?.has(chat.chatId)) continue;
      const tab = tabsFile?.tabs.find(
        (candidate) => candidate.id === chat.chatId,
      );
      let unread = context.unread;
      if (tabsFile && !tab) {
        const failure = await assertStillAtHome(chat, readTarget).catch(
          unreadLocation,
        );
        if (!failure) {
          if (tabsFile.saved)
            void clearUsageLimitedChat(chat, {
              onlyIfDetectedAt: chat.detectedAt,
            });
          continue;
        }
        unread = failure;
      }
      if (interrupted && unread) {
        reads.unread.push({ chat, error: unread });
        continue;
      }
      const messages =
        req.includeResumePreview && tab
          ? await reads.transcript(readTarget, interrupted)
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
        worktreeId: currentUsageLimitedChatTarget(chat).worktreeId,
        chatTitle: tab?.title ?? chat.chatTitle,
        worktreeName: worktreeName ?? chat.worktreeId,
        ...(resumePromptKind ? { resumePromptKind } : {}),
        ...(messages && endsInAutomaticTurn(messages)
          ? { resumesAutomaticMessage: true as const }
          : {}),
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
  unread: UsageLimitedListingReads['unread'];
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
    const chats = group.chats.filter((chat) => matchesListing(chat, req));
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
        : reason.kind === 'app_shutdown' ||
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
  const listed = Array.from(groups.values()).filter(
    (group) => group.sessions.length > 0,
  );
  if (listed.length === 0) refuseUnreadListing(reads, req);
  return {
    groups: listed.sort((left, right) =>
      left.workspaceName.localeCompare(right.workspaceName),
    ),
    providersByExecution,
    unread: reads.unread,
  };
}

export interface ResumeDeps {
  dispatchContinue: (target: UsageLimitedChatTarget) => Promise<void>;
  clearRegistryAndBanner: (
    target: UsageLimitedChatTarget,
    resumeStartedAt: number,
  ) => Promise<void>;
  contentionIsBusy?: boolean;
  joinsRunning?: boolean;
  passingIsBusy?: boolean;
  strictRecord?: boolean;
  onFailure?: (error: unknown) => void;
  refusalOf?: (error: unknown) => UsageResumeRefusal | undefined;
}

export interface ResumeUsageLimitedChatsResult
  extends ResumeUsageLimitedChatsResponse, ResumeRefusalReason {
  busyTargets?: UsageLimitedChatTarget[];
  busyReason?: string;
  refusal?: UsageResumeRefusal;
  resumeMessageId?: string;
  heldTargets?: UsageLimitedChatTarget[];
  explanation?: string;
}

function shownRefusal(error: unknown): string | undefined {
  if (!(error instanceof CanopyOperationError)) return undefined;
  const { details, message } = error.payload;
  return typeof details === 'object' &&
    details !== null &&
    Reflect.get(details, 'reason') !== 'host_state_unwired'
    ? message
    : undefined;
}

const RESUME_ALREADY_STARTING = 'This chat is already being resumed.';

export async function resumeUsageLimitedChatsWith(
  req: ResumeUsageLimitedChatsRequest,
  deps: ResumeDeps,
): Promise<ResumeUsageLimitedChatsResult> {
  const failedTargets: UsageLimitedChatTarget[] = [];
  const busyTargets: UsageLimitedChatTarget[] = [];
  const heldTargets: UsageLimitedChatTarget[] = [];
  let resumedCount = 0;
  let refusal: UsageResumeRefusal | undefined;
  let explanation: string | undefined;
  let refusalReason: string | undefined;
  let busyReason: string | undefined;
  for (const asked of req.targets) {
    let target: UsageLimitedChatTarget;
    try {
      target = await savedUsageLimitTarget(asked, deps.strictRecord === true);
    } catch (error) {
      deps.onFailure?.(error);
      const passing =
        deps.passingIsBusy === true ? resumeRetryOf(error) : undefined;
      busyReason ??= passing?.message;
      (passing ? busyTargets : failedTargets).push(asked);
      continue;
    }
    const release = deps.joinsRunning
      ? await claimOrJoinChatResume(target)
      : claimTrustedChatResume(target);
    if (release === 'resumed') {
      resumedCount += 1;
      continue;
    }
    if (!release) {
      deps.onFailure?.(passes(new Error(RESUME_ALREADY_STARTING)));
      if (!deps.contentionIsBusy && req.targets.length === 1)
        refusalReason = RESUME_ALREADY_STARTING;
      (deps.contentionIsBusy ? busyTargets : failedTargets).push(asked);
      continue;
    }
    let dispatched = false;
    try {
      const resumeStartedAt = Date.now();
      await deps.dispatchContinue(target);
      dispatched = true;
      await deps.clearRegistryAndBanner(target, resumeStartedAt);
      resumedCount += 1;
    } catch (error) {
      const passing =
        deps.passingIsBusy === true && !dispatched
          ? resumeRetryOf(error)
          : undefined;
      const busy = error instanceof ChatTurnBusyError || passing !== undefined;
      busyReason ??= passing?.message;
      if (!dispatched) deps.onFailure?.(error);
      (busy ? busyTargets : failedTargets).push(asked);
      if (!busy && !dispatched && isDaemonHostSendRefusal(error)) {
        heldTargets.push(asked);
        if (req.targets.length === 1) refusalReason = shownRefusal(error);
      } else if (
        !busy &&
        !dispatched &&
        req.targets.length === 1 &&
        error instanceof CanopyOperationError &&
        isRefusedResumeMessage(error.message)
      )
        refusalReason = error.message;
      if (!busy && !dispatched && deps.refusalOf)
        refusal ??= deps.refusalOf(error);
      if (!dispatched) explanation ??= resumeExplanationOf(error);
    } finally {
      release(dispatched);
    }
  }
  return {
    resumedCount,
    failedTargets,
    ...(busyTargets.length > 0 ? { busyTargets } : {}),
    ...(busyReason === undefined ? {} : { busyReason }),
    ...(heldTargets.length > 0 ? { heldTargets } : {}),
    ...(refusalReason === undefined ? {} : { refusalReason }),
    ...(refusal ? { refusal } : {}),
    ...(explanation !== undefined ? { explanation } : {}),
  };
}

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
        scheduleId?: string;
        gate?: {
          interruption: UsageLimitResumeInterruption;
          requireClearUsage: boolean;
          followAccount?: boolean;
          armedBySetting?: boolean;
          continueOnly?: boolean;
        };
      }
    | { restart: RestartResumeInterruption },
  sender?: UsageResumeSender,
  onFailure?: ResumeDeps['onFailure'],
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
  return resumeUsageLimitedChatsWith(req, {
    ...(onFailure && { onFailure }),
    ...(scheduled && { passingIsBusy: true }),
    joinsRunning: scheduled === undefined && restart === undefined,
    ...((gatedResume !== undefined ||
      userMessageId !== undefined ||
      authentication !== undefined) && { strictRecord: true }),
    ...(followAccount
      ? {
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
    contentionIsBusy:
      scheduled?.gate !== undefined &&
      req.targets.every((target) => isBotProjectId(target.projectId)),
    dispatchContinue: async (target) => {
      validateUsageLimitedChatTarget(target);
      assertChatScopeAcceptsTurns(target.projectId, target.worktreeId);
      const dispatchTarget = await requireResumeChatTarget(target);
      dispatchTargets.set(targetKey(target), dispatchTarget);
      if (!scheduled && !restart)
        await continueRunsOnceResumed(
          dispatchTarget,
          getWindow,
          sender?.remote !== true,
        );
      if (
        !isChatStateConstructionAdmitted() &&
        !isBotProjectId(dispatchTarget.projectId)
      ) {
        resumeMessageId = await dispatchMainHostedUsageResume(
          target,
          dispatchTarget,
          {
            sender,
            userMessageId:
              authentication?.userMessageId ??
              (scheduled ? undefined : userMessageId),
            gate: gatedResume,
            scheduled: scheduled !== undefined,
            restart,
            authenticationAttemptId: authentication?.attemptId,
          },
        );
        authentication?.onDispatched();
        if (authentication)
          getDesktopAuthPauseBridge()?.releaseAuthenticationPause(
            dispatchTarget,
            authentication.attemptId,
          );
        return;
      }
      if (!isChatStateConstructionAdmitted()) {
        resumeMessageId = await resolveDaemonBotResume(target, dispatchTarget, {
          sender,
          gate: gatedResume?.interruption,
          restart,
        });
        return;
      }
      const restartTaskBot =
        restart && !isBotProjectId(dispatchTarget.projectId)
          ? await (
              await import('../bots/bot-work-limit')
            ).restartChatBotProjectId(dispatchTarget)
          : null;
      const botResume =
        isBotProjectId(dispatchTarget.projectId) || restartTaskBot !== null;
      const scheduledBotResume =
        botResume && (scheduled?.gate !== undefined || restart !== undefined);
      const ownUserMessageId = botResume ? undefined : userMessageId;
      let admittedAtClick: ReadonlySet<string> | undefined;
      if (restart && !botResume) throw new Error(USAGE_RESUME_INELIGIBLE);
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
      const interrupted: UsageLimitedChatEntry | undefined = restart
        ? {
            ...target,
            provider: tab?.providerType ?? 'claude',
            detectedAt: restart.detectedAt,
            resumeReason: 'app_shutdown',
            interruptedUserMessageId: restart.userMessageId,
            workspaceName: '',
            chatTitle: '',
          }
        : findUsageResumeEntry(
            await orResumeChatUnread(
              readUsageLimitedChats(
                gatedResume !== undefined || resumeChatsOnDaemon(),
              ),
            ),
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
      const daemonHoldsPause =
        pauseAttemptId !== undefined &&
        resolveChatMessagingRoute()() === 'daemon';
      const releaseDaemonPause = (): void => {
        if (daemonHoldsPause && pauseAttemptId !== undefined)
          getDesktopAuthPauseBridge()?.releaseAuthenticationPause(
            dispatchTarget,
            pauseAttemptId,
          );
      };
      if (pauseAttemptId && !daemonHoldsPause)
        getChatQueueService().releaseAuthenticationPause(
          dispatchTarget,
          pauseAttemptId,
        );
      if (!tab) throw new Error('The chat no longer exists.');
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
        releaseDaemonPause();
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
        releaseDaemonPause();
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
          if (admission === 'admitted') {
            releaseDaemonPause();
            return;
          }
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
              userMessageId: durableResumeMessageId,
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
          releaseDaemonPause();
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
        releaseDaemonPause();
      } catch (error) {
        if (pauseAttemptId && !daemonHoldsPause)
          await getChatQueueService().pauseForAuthentication(
            dispatchTarget,
            pauseAttemptId,
          );
        throw error;
      }
    },
    clearRegistryAndBanner: async (target, resumeStartedAt) => {
      if (restart && isBotProjectId(target.projectId)) return;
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

function resumeCheck(
  ids: ReadonlySet<string>,
  isRecord: (entry: UsageLimitedChatEntry) => boolean,
): ResumeCheck & {
  readonly record: () => Promise<UsageLimitedChatEntry | undefined>;
} {
  let read: Promise<UsageLimitedChatEntry | undefined> | undefined;
  const record = (): Promise<UsageLimitedChatEntry | undefined> =>
    (read ??= orResumeChatUnread(readUsageLimitedChats(true)).then((entries) =>
      entries.find(isRecord),
    ));
  return {
    ids,
    record,
    interrupted: async () => {
      const recorded = await record();
      return recorded && (recorded.interruptedUserMessageId ?? null);
    },
  };
}

async function readResumeReceipt(
  target: Extract<ResumeQueueEntry['target'], { kind: 'chat' }>,
  check: ResumeCheck,
): ReturnType<typeof readResumeReceiptOf> {
  const currentTarget = currentUsageLimitedChatTarget(target);
  const tabs = await readResumeChatTabsFile(
    currentTarget,
    { chatIds: [currentTarget.chatId], pageOnly: true },
    check,
  );
  const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
  return tab && readResumeReceiptOf(tab, check);
}

async function hasPersistedResumeMessage(
  target: Extract<
    ResumeUsageLimitedSessionsRequest['targets'][number],
    { kind: 'chat' }
  >,
  userMessageIds: ReadonlySet<string>,
): Promise<boolean> {
  const currentTarget = currentUsageLimitedChatTarget(target);
  const check = resumeCheck(userMessageIds, (entry) =>
    sameUsageLimitedChatTarget(entry, currentTarget),
  );
  const tabs = await readResumeChatTabsFile(
    currentTarget,
    { chatIds: [currentTarget.chatId] },
    check,
  );
  const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
  if (!tab?.messages.some(({ id }) => userMessageIds.has(id))) return false;
  const receipt = await readResumeReceiptOf(tab, check);
  if (receipt === 'accepted') return true;
  const last = tab.messages.filter(isRootUserTurnBoundary).pop();
  if (receipt === 'saved' && last && userMessageIds.has(last.id)) return false;
  throw new Error(RESUME_UNCERTAIN);
}

async function releaseHeldSignIn(
  { projectId, worktreeId, chatId }: UsageLimitedChatTarget,
  attemptId: string,
): Promise<void> {
  if (!resumeChatsOnDaemon()) return;
  const held = await requireResumeChatTarget({ projectId, worktreeId, chatId });
  getDesktopAuthPauseBridge()?.releaseAuthenticationPause(held, attemptId);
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
    const interrupted = (
      await orResumeChatUnread(readUsageLimitedChats(true))
    ).find((entry) => sameUsageLimitedChatTarget(entry, chatTarget));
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
  sender?: UsageResumeSender,
  onFailure?: ResumeDeps['onFailure'],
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
        claim = candidateClaim;
        for (const key of claimKeys)
          authenticationResumeClaims.set(key, 'in-flight');
        if (currentTarget.kind === 'chat') {
          const firstIds =
            queuedResumeMessageId === undefined
              ? claimKeys.map(authenticationResumeMessageId)
              : [queuedResumeMessageId];
          const messageIds = new Set(
            resumeChatsOnDaemon() ? firstIds.flatMap(resumeSendIds) : firstIds,
          );
          if (await hasPersistedResumeMessage(currentTarget, messageIds)) {
            await releaseHeldSignIn(currentTarget, authenticationAttemptId);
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
          sender,
          onFailure,
        );
        if (response.failedTargets.length > 0) {
          throw new Error(
            response.explanation ??
              resumeRefusalReason(response) ??
              'Chat resume dispatch failed',
          );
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
      const { executionId, statusReasonIds } = currentTarget;
      const result = await resumeRunInTurn(executionId, () =>
        resumePipelineExecutionFromMain({
          executionId,
          statusReasonIds,
          allowStaleNoop: true,
          initiationSource: 'automation',
          ...(sender?.remote !== true && { keepsStarter: true }),
          getWindow,
        }),
      );
      if (result.status === 'started') resumedCount += 1;
      else staleCount += 1;
      for (const key of claimKeys) authenticationResumeClaims.delete(key);
    } catch (error) {
      if (resumeRetryOf(error)) onFailure?.(error);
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
  const { groups, providersByExecution, unread } =
    await listUsageLimitedIdleSessionsWithProviders(
      req.authenticationAttemptId
        ? { authenticationAttemptId: req.authenticationAttemptId }
        : {},
    );
  const missed = unread.find(({ chat: { projectId, worktreeId, chatId } }) =>
    requested.has(
      resumeTargetKey({ kind: 'chat', projectId, worktreeId, chatId }),
    ),
  );
  if (missed) throw missed.error;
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

const RESUME_CUT_OFF =
  'The app stopped during this resume. Check the session before trying again.';
const RESUME_CUT_OFF_HOLDS = `${RESUME_CUT_OFF} If messages are waiting in it, press Start now there to send them.`;

export async function reconcileResumeQueueEntry(
  entry: ResumeQueueEntry,
): Promise<{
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
  const durableMessageIds = new Set(usageLimitResumeMessageIds(entry));
  const resumeMessageIds = new Set(
    [entry.id, ...durableMessageIds].flatMap(resumeSendIds),
  );
  const check = resumeCheck(
    resumeMessageIds,
    (candidate) =>
      resumeTargetKey({ kind: 'chat', ...candidate }) ===
        resumeTargetKey(target) &&
      String(candidate.detectedAt) === entry.interruptionId,
  );
  const tabs = await readResumeChatTabsFile(
    target,
    { chatIds: [target.chatId], pageOnly: true },
    check,
  );
  const tab = tabs.tabs.find((candidate) => candidate.id === target.chatId);
  if (!tab) return { status: 'skipped' };
  const receipt = await readResumeReceiptOf(tab, check);
  if (receipt === 'uncertain')
    return { status: 'failed', error: RESUME_UNCERTAIN };
  if (receipt === 'accepted') {
    const current = await check.record();
    if (current?.resumeReason === 'provider_sign_in') {
      const attemptId = current.authenticationAttemptId;
      if (attemptId) {
        const claim = JSON.stringify([attemptId, target]);
        await releaseHeldSignIn(target, attemptId);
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
  if (
    tab.messages.some((message) => resumeMessageIds.has(message.id)) ||
    (tab.transcript?.lastMessageAt ?? 0) > entry.createdAt
  )
    return {
      status: 'failed',
      error:
        resumeChatsOnDaemon() &&
        (await check.record())?.resumeReason === 'provider_sign_in'
          ? RESUME_CUT_OFF_HOLDS
          : RESUME_CUT_OFF,
    };
  return { status: 'waiting' };
}

export async function dispatchResumeQueueEntry(
  entry: ResumeQueueEntry,
  getWindow: () => BrowserWindow | null,
): Promise<'resumed' | 'skipped'> {
  const target = entry.target;
  if (target.kind === 'chat') {
    assertChatScopeAcceptsTurns(target.projectId, target.worktreeId);
    const registry = await orResumeChatUnread(readUsageLimitedChats(true));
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
    const receipt =
      current.resumeReason === 'provider_sign_in'
        ? undefined
        : await readResumeReceipt(target, {
            ids: new Set(
              [entry.id, ...resumeMessageIds].flatMap(resumeSendIds),
            ),
            interrupted: () =>
              Promise.resolve(current.interruptedUserMessageId ?? null),
          });
    if (receipt === 'uncertain') throw new Error(RESUME_UNCERTAIN);
    if (receipt === 'accepted') {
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
    if (
      await daemonResumeChatSkips(
        dispatchTarget,
        current.resumeReason === 'provider_sign_in'
          ? undefined
          : current.interruptedUserMessageId,
      )
    ) {
      await assertStillAtHome(target, dispatchTarget);
      return 'skipped';
    }
    let failure: unknown;
    const onFailure = (error: unknown): void => {
      failure = error;
    };
    const assertNotForNow = (): void => {
      const retry = resumeRetryOf(failure);
      if (retry) throw retry;
      const end = resumeEndOf(failure);
      if (end !== undefined) throw new Error(end);
    };
    if (current.resumeReason === 'provider_sign_in') {
      const response = await handleResumeUsageLimitedSessions(
        {
          targets: [target],
          ...(current.authenticationAttemptId
            ? { authenticationAttemptId: current.authenticationAttemptId }
            : {}),
        },
        getWindow,
        resumeChatsOnDaemon() ? resumeMessageId : entry.id,
        undefined,
        onFailure,
      );
      assertNotForNow();
      if (response.failedTargets.length && isDaemonHostSendRefusal(failure))
        throw new ResumeQueueEntryHeldError(
          shownRefusal(failure) ??
            'This resume waits for the background service to accept it.',
        );
      if (response.failedTargets.length)
        throw new Error(response.failedTargets[0].error);
      return response.resumedCount ? 'resumed' : 'skipped';
    }
    const response = await handleResumeUsageLimitedChats(
      { targets: [target] },
      getWindow,
      resumeMessageId,
      undefined,
      onFailure,
    );
    assertNotForNow();
    if (response.heldTargets?.length)
      throw new ResumeQueueEntryHeldError(
        response.explanation ??
          resumeRefusalReason(response) ??
          'This resume waits for the background service to accept it.',
      );
    if (response.failedTargets.length)
      throw new Error(
        response.explanation ??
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
    reconcile: (entry) =>
      reconcileResumeOrWait(entry, reconcileResumeQueueEntry),
    dispatch: (entry) =>
      dispatchCheckedResume(entry, reconcileResumeQueueEntry, (checked) =>
        dispatchResumeQueueEntry(checked, getWindow),
      ),
    canDispatch: async (entries) => {
      const nextWaitingChat = entries.find(
        (entry) => entry.status === 'waiting',
      );
      const waiting = nextWaitingChat?.target;
      if (
        waiting?.kind === 'chat' &&
        retiredChatScopeReason(waiting.projectId, waiting.worktreeId) !== null
      )
        return true;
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
        if (!interrupted) return resumeChatsOnDaemon() ? RESUME_UNREAD : false;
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
          const resolved = await readBeforeResumeStart(target, () =>
            resolveResumeChatTarget(target),
          );
          if (resolved === 'unread') return false;
          if (!resolved) return false;
          const wait = await pinnedResumeQueueWait(nextWaitingChat, resolved);
          if (wait !== undefined) return wait;
        }
        const tabs = await readBeforeResumeStart(target, async () =>
          resumeChatsOnDaemon()
            ? readDaemonResumeTabs(await requireResumeChatTarget(target))
            : readResumeChatTabsFile(target, {
                chatIds: [target.chatId],
                pageOnly: true,
              }),
        );
        if (tabs === 'unread') return false;
        const interfaceMode = tabs?.tabs.find(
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

function refuseRemoteQueueStart(
  event: Parameters<typeof usageResumeSenderOf>[0],
): void {
  if (!isChatStateConstructionAdmitted() && usageResumeSenderOf(event).remote)
    throw daemonRemoteHostSendUnwired();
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
    async (event, req) => {
      refuseRemoteQueueStart(event);
      return enqueueResumeQueueItems(await resolveResumeQueueItems(req));
    },
  );
  registerIpcHandler<[ResumeQueueControl], ResumeQueueSnapshot>(
    IPC_CHANNELS.controlResumeQueue,
    async (event, action) => {
      if (action === 'resume') refuseRemoteQueueStart(event);
      const queue = getResumeQueue();
      await queue.initialize();
      if (action === 'dismiss')
        await suppressDismissedAccountProxyRecovery(queue.snapshot().entries);
      await queue.control(action);
      return getResumeQueueSnapshot();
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
  >(IPC_CHANNELS.resumeUsageLimitedSessions, (event, req) =>
    handleResumeUsageLimitedSessions(
      req,
      getMainWindow,
      undefined,
      isChatStateConstructionAdmitted()
        ? undefined
        : usageResumeSenderOf(event),
    ),
  );
}
