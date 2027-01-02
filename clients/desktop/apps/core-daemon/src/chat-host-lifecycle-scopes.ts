import { readFile, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { PrimaryChatProtectedError } from '@canopy/core-runtime/node/chat/host/messaging/primary-chat-protected-error';
import type {
  ChatForkAddress,
  projectChatFork,
} from '@canopy/core-runtime/node/chat/state/lib/chat-fork-projection';
import { continuationSourceProvider } from '@canopy/core-runtime/node/chat/state/lib/chat-set-model-reducer';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { parseWorkEntryRegistry } from '@canopy/core-runtime/node/work-entries/codec';
import {
  APP_ADVISOR_PROJECT_ID,
  APP_ADVISOR_WORKTREE_ID,
  BOT_PRIMARY_SCOPE_ID,
  botIdForProjectId,
  classifyChatScopeProject,
  type ChatScopeKind,
} from '@canopy/protocol/chat-targets';
import {
  projectChatAddress,
  readCoworkWorkspaceId,
  type HarnessSwitch,
} from './chat-host-fork';
import { retiredChatScopeReason } from './chat-host-ports';
import { assertNoSymlinkChain } from './chat-host-reads';
import { workflowScopeKind } from './chat-host-workflow-scopes';
import {
  createDaemonRepositoryPortS4Members,
  DaemonRepositoryPortRefusalError,
  daemonBotStorageAuthority,
  getProviderForModel,
} from './chat-repository-port';

type ScopeKey = { readonly projectId: string; readonly worktreeId: string };
type PersistedTab = Parameters<typeof projectChatFork>[0]['source'];
type ChatRuntime = Awaited<
  ReturnType<ChatStateV2Repository['getState']>
>['runtimeByChatId'][string];

const UNSERVED_KINDS: ReadonlySet<ChatScopeKind> = new Set([
  'app',
  'bot_alias',
  'code_review_alias',
  'plan_explore_alias',
]);

export function surfaceServesLifecycle(scope: ScopeKey): boolean {
  return (
    workflowScopeKind(scope) !== null ||
    !UNSERVED_KINDS.has(classifyChatScopeProject(scope.projectId))
  );
}

export function readOnlyArchiveReason(scope: ScopeKey): string | undefined {
  return workflowScopeKind(scope) === 'archive'
    ? retiredScopeReason(scope)
    : undefined;
}

export function scopeDiscardsUsedChats(projectId: string): boolean {
  const kind = classifyChatScopeProject(projectId);
  return kind === 'code_review' || kind === 'plan_explore';
}

export function newChatInheritsPluginDefaults(projectId: string): boolean {
  const kind = classifyChatScopeProject(projectId);
  return kind === 'workspace' || kind === 'cowork' || kind === 'standalone';
}

export function retiredScopeReason(scope: ScopeKey): string | undefined {
  return retiredChatScopeReason(scope.projectId, scope.worktreeId) ?? undefined;
}

export const REASON_ADVISOR_GLOBAL_READ_ONLY =
  'App Advisor legacy global chats are read-only.';
export const REASON_BOT_UNAVAILABLE = 'This Bot is not available.';
export const REASON_BOT_PRIMARY_UNAVAILABLE =
  "This Bot's Primary chat is not available here.";
export const REASON_BOT_ENTRY_UNKNOWN = "This Bot's task is not available.";

export async function botEntryRefusal(
  dataRoot: string,
  projectId: string,
): Promise<string | undefined> {
  if (
    classifyChatScopeProject(projectId) !== 'bot' ||
    projectId === APP_ADVISOR_PROJECT_ID
  )
    return undefined;
  try {
    await daemonBotStorageAuthority(dataRoot).gitHome(projectId);
    return undefined;
  } catch (error) {
    if (error instanceof DaemonRepositoryPortRefusalError)
      return REASON_BOT_UNAVAILABLE;
    throw error;
  }
}

async function botWorkEntryExists(
  dataRoot: string,
  { projectId, worktreeId }: ScopeKey,
): Promise<boolean> {
  const registry = ['app-workspaces', projectId, 'work-entries.json'];
  if (
    !(await assertNoSymlinkChain(
      dataRoot,
      registry,
      'file',
      await realpath(dataRoot),
    ))
  )
    return false;
  return parseWorkEntryRegistry(
    await readFile(join(dataRoot, ...registry), 'utf8'),
  ).entries.some(({ id }) => id === worktreeId);
}

export function botCreateRefusal(
  dataRoot: string,
  scope: ScopeKey,
): Promise<string | undefined> {
  return botScopeRefusal(dataRoot, scope, true);
}

export function botFileTabRefusal(
  dataRoot: string,
  scope: ScopeKey,
): Promise<string | undefined> {
  return botScopeRefusal(dataRoot, scope, false);
}

async function botScopeRefusal(
  dataRoot: string,
  scope: ScopeKey,
  needsPrimary: boolean,
): Promise<string | undefined> {
  const { projectId, worktreeId } = scope;
  if (classifyChatScopeProject(projectId) !== 'bot') return undefined;
  if (
    projectId === APP_ADVISOR_PROJECT_ID &&
    worktreeId === APP_ADVISOR_WORKTREE_ID
  )
    return REASON_ADVISOR_GLOBAL_READ_ONLY;
  const unavailable = await botEntryRefusal(dataRoot, projectId);
  if (unavailable !== undefined) return unavailable;
  if (worktreeId === BOT_PRIMARY_SCOPE_ID)
    return needsPrimary &&
      (await daemonBotStorageAuthority(dataRoot).primaryChatId(projectId)) ===
        null
      ? REASON_BOT_PRIMARY_UNAVAILABLE
      : undefined;
  return (await botWorkEntryExists(dataRoot, scope))
    ? undefined
    : REASON_BOT_ENTRY_UNKNOWN;
}

export function primaryTabCheck(
  dataRoot: string,
): (
  scope: ScopeKey,
  tab: { readonly id: string; readonly role?: unknown },
) => boolean {
  const { isRegistryPrimaryChat } = createDaemonRepositoryPortS4Members({
    bots: daemonBotStorageAuthority(dataRoot),
  });
  return ({ projectId, worktreeId }, tab) =>
    tab.role === 'primary' ||
    isRegistryPrimaryChat(projectId, worktreeId, tab.id);
}

export const REASON_PRIMARY_HANDOFF_BUSY =
  'Wait for the Primary chat to finish its turn, then hand it off.';
export const REASON_PRIMARY_HANDOFF_CHANGED =
  'The Primary chat changed while it was being handed off.';

const REASON_CONTINUATION_BUSY = 'Wait for this chat to finish its turn.';
const REASON_CONTINUATION_QUEUED =
  'This chat still has queued messages. Let them finish or clear them, then switch.';
const REASON_CONTINUATION_QUESTION =
  'This chat is waiting on your answer. Respond to the question, then switch.';

const LIVE_RUNTIME_STATUSES: ReadonlySet<string> = new Set([
  'queued',
  'starting',
  'streaming',
  'awaiting_input',
  'completing',
]);

function runsOrOwesTurn(runtime: ChatRuntime | undefined): boolean {
  return (
    runtime !== undefined &&
    (LIVE_RUNTIME_STATUSES.has(runtime.status) ||
      runtime.queuedMessageIds.length > 0 ||
      (runtime.queuedMessages ?? []).length > 0)
  );
}

export function continuationBusyReason(
  runtime: ChatRuntime | undefined,
): string | undefined {
  if (!runtime || !runsOrOwesTurn(runtime)) return undefined;
  if (runtime.status === 'awaiting_input') return REASON_CONTINUATION_QUESTION;
  return runtime.status !== 'queued' &&
    LIVE_RUNTIME_STATUSES.has(runtime.status)
    ? REASON_CONTINUATION_BUSY
    : REASON_CONTINUATION_QUEUED;
}

export async function primaryHandoffRefusal(
  dataRoot: string,
  scope: ScopeKey,
  source: PersistedTab,
  runtime: ChatRuntime | undefined,
  { atMessageId, seed }: HarnessSwitch,
): Promise<string | undefined> {
  const { projectId, worktreeId } = scope;
  if (
    worktreeId !== BOT_PRIMARY_SCOPE_ID ||
    projectId === APP_ADVISOR_PROJECT_ID ||
    seed.providerType ===
      continuationSourceProvider(source, getProviderForModel) ||
    (await botEntryRefusal(dataRoot, projectId)) !== undefined ||
    (await daemonBotStorageAuthority(dataRoot).primaryChatId(projectId)) !==
      source.id
  )
    throw new PrimaryChatProtectedError('fork');
  if (runsOrOwesTurn(runtime)) return REASON_PRIMARY_HANDOFF_BUSY;
  return source.messages[source.messages.length - 1]?.id === atMessageId
    ? undefined
    : REASON_PRIMARY_HANDOFF_CHANGED;
}

export async function scopeChatAddress(
  dataRoot: string,
  { projectId, worktreeId }: ScopeKey,
): Promise<(chatId: string) => ChatForkAddress> {
  const botId = botIdForProjectId(projectId);
  if (botId !== null)
    return (chatId) => ({ botId, taskId: worktreeId, chatId });
  const workspaceId = await readCoworkWorkspaceId(dataRoot, projectId);
  return (chatId) => projectChatAddress(workspaceId, worktreeId, chatId);
}

export function withTerminalSyncWarning(
  fork: PersistedTab,
  message: string,
  timestamp: number,
): PersistedTab {
  return {
    ...fork,
    messages: [
      ...fork.messages,
      {
        id: `${fork.id}-terminal-sync-warning`,
        role: 'system',
        timestamp,
        blocks: [{ type: 'claude_terminal_sync_warning', timestamp, message }],
      },
    ],
  };
}
