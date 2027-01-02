import { randomUUID } from 'node:crypto';
import {
  CODE_REVIEW_CHAT_PROJECT_ID,
  PIPELINE_EDITOR_PROJECT_ID,
  PLAN_EXPLORE_CHAT_PROJECT_ID,
  STANDALONE_CHAT_PROJECT_ID,
  type ArchivedChatSummary,
  type ChatSendMessageRequest,
  type ChatStateCommandPort,
  type PersistedChatMessage,
  type PersistedChatTab,
} from '@canopy/desktop-shared/types';
import {
  CORE_CHAT_INITIAL_TITLE_CLOSED,
  CORE_CHAT_INITIAL_TITLE_MAX_LENGTH,
  CoreChatLifecycleResultSchema,
  CoreChatUpdateParamsSchema,
} from '@canopy/protocol/canopy-core';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { WorkOwner } from '@canopy/protocol/llm-gateway';
import { hasPlaceholderChatTitle } from '@canopy/core-runtime/node/chat/state/services/provider-event-helpers';
import { buildStandaloneChatLinkTarget } from '../lib/standalone-link-target';
import { logMainProcessWarn } from '../lib/main-process-logging';

type Scope = { readonly projectId: string; readonly worktreeId: string };

export interface DaemonInitialChatTitleStore {
  getInitialChatTitlePrompt(
    scope: Scope,
    chatId: string,
  ): Promise<string | null>;
  commitInitialChatTitle(
    scope: Scope,
    chatId: string,
    description: string,
  ): Promise<boolean>;
}

export type InitialTitleUpdate = (
  params: ReturnType<typeof CoreChatUpdateParamsSchema.parse>,
) => Promise<unknown>;

export interface DaemonInitialChatTitleOptions {
  readonly port?: () => Promise<
    Pick<ChatStateCommandPort, 'getState' | 'getTranscriptPage'> | undefined
  >;
  readonly update?: InitialTitleUpdate;
  readonly handedOffMessageId?: string;
}

const MAX_TRANSCRIPT_BYTES = 2 * 1024 * 1024;

const settledChats = new Set<string>();

function chatKey(scope: Scope, chatId: string): string {
  return JSON.stringify([scope.projectId, scope.worktreeId, chatId]);
}

async function runningDaemonChatPort(): Promise<
  Pick<ChatStateCommandPort, 'getState' | 'getTranscriptPage'> | undefined
> {
  const { getActiveDesktopRuntimeIfAccepting } =
    await import('./desktop-runtime');
  return getActiveDesktopRuntimeIfAccepting()?.daemonChatStatePort;
}

async function daemonSessionUpdate(
  params: ReturnType<typeof CoreChatUpdateParamsSchema.parse>,
): Promise<unknown> {
  const { openDaemonChatSession } = await import('./daemon-chat-session');
  const client = await openDaemonChatSession('electron-main:chat-title', [
    'core.chat.write',
  ]);
  return client.instruction('core.chat.update', params, {
    metadata: { idempotencyKey: params.commandId },
  });
}

function liveChatUnnamed(
  tab: Pick<
    PersistedChatTab,
    | 'kind'
    | 'readOnly'
    | 'customTitle'
    | 'description'
    | 'title'
    | 'automaticTitleState'
  >,
): boolean {
  return (
    tab.kind !== 'file' &&
    tab.readOnly !== true &&
    tab.automaticTitleState !== 'closed' &&
    !tab.customTitle?.trim() &&
    !tab.description?.trim() &&
    (tab.automaticTitleState === 'pending' ||
      hasPlaceholderChatTitle(tab.title ?? ''))
  );
}

function archivedChatUnnamed(
  entry: Pick<ArchivedChatSummary, 'customTitle' | 'description'> | undefined,
): boolean {
  return (
    entry !== undefined &&
    !entry.customTitle?.trim() &&
    !entry.description?.trim()
  );
}

function promptText(message: PersistedChatMessage): string {
  return message.blocks
    .flatMap((block) => (block.type === 'text' ? [block.text] : []))
    .join('')
    .trim();
}

function namesChat(message: PersistedChatMessage): boolean {
  return (
    message.role === 'user' &&
    message.hidden !== true &&
    !message.parentToolUseId &&
    !message.parentBlockId &&
    message.userMessageSource !== 'deferred_tools_reload' &&
    message.userMessageSource !== 'immediate_turn_restart'
  );
}

function reachedTheAgent(
  message: PersistedChatMessage,
  tab: PersistedChatTab | undefined,
  handedOffMessageId: string | undefined,
): boolean {
  const { id } = message;
  if (tab?.unacceptedTurnEnds?.[id] !== undefined) return false;
  if (id === handedOffMessageId) return true;
  if (tab === undefined) return false;
  return (
    (message.remoteInput !== true && message.handoffPending !== true) ||
    tab.lastAcceptedUserMessageId === id ||
    tab.turnEnds?.[id] !== undefined
  );
}

async function readWholeTranscript(
  port: Pick<ChatStateCommandPort, 'getTranscriptPage'>,
  scope: Scope,
  chatId: string,
): Promise<PersistedChatMessage[] | undefined> {
  const messages: PersistedChatMessage[] = [];
  let bytes = 0;
  let before: number | undefined;
  let transcriptRevision: number | undefined;
  do {
    const page = await port.getTranscriptPage({
      projectId: scope.projectId,
      worktreeId: scope.worktreeId,
      chatId,
      ...(before !== undefined && { before, transcriptRevision }),
    });
    if (
      page.before !== undefined &&
      before !== undefined &&
      page.before >= before
    )
      throw new Error('The chat history could not be read.');
    messages.unshift(...page.messages);
    bytes += Buffer.byteLength(JSON.stringify(page.messages), 'utf8');
    before = page.before;
    transcriptRevision = page.transcriptRevision;
    if (before !== undefined && bytes >= MAX_TRANSCRIPT_BYTES) return undefined;
  } while (before !== undefined);
  return messages;
}

export function daemonInitialChatTitles(
  options: DaemonInitialChatTitleOptions = {},
): DaemonInitialChatTitleStore {
  const port = options.port ?? runningDaemonChatPort;
  const update = options.update ?? daemonSessionUpdate;
  return {
    getInitialChatTitlePrompt: async (scope, chatId) => {
      if (settledChats.has(chatKey(scope, chatId))) return null;
      const chats = await port();
      if (!chats) throw new Error('The chat is not reachable now.');
      const { tabsFile, archives } = await chats.getState({
        projectId: scope.projectId,
        worktreeId: scope.worktreeId,
      });
      const live = tabsFile.tabs.find(({ id }) => id === chatId);
      const archived = live
        ? undefined
        : archives.find((entry) => entry.chatId === chatId);
      if (live ? !liveChatUnnamed(live) : !archivedChatUnnamed(archived)) {
        if (live?.automaticTitleState === 'closed')
          settledChats.add(chatKey(scope, chatId));
        return null;
      }
      const messages = await readWholeTranscript(chats, scope, chatId);
      if (!messages) {
        logMainProcessWarn(
          `[chat-summary] ${chatId}: history too long to find the first message; not named`,
        );
        settledChats.add(chatKey(scope, chatId));
        return null;
      }
      for (const message of messages) {
        if (!namesChat(message)) continue;
        if (!reachedTheAgent(message, live, options.handedOffMessageId))
          continue;
        return promptText(message);
      }
      return null;
    },
    commitInitialChatTitle: async (scope, chatId, description) => {
      const title = description
        .trim()
        .slice(0, CORE_CHAT_INITIAL_TITLE_MAX_LENGTH)
        .trim();
      if (!title) return false;
      const commandId = `chat-title:${chatId}:${randomUUID()}`;
      const { outcome, reason } = CoreChatLifecycleResultSchema.parse(
        await update(
          CoreChatUpdateParamsSchema.parse({
            projectId: scope.projectId,
            worktreeId: scope.worktreeId,
            commandId,
            origin: 'desktop',
            action: {
              type: 'chat.commit_initial_title',
              tabId: chatId,
              description: title,
            },
            _meta: { idempotencyKey: commandId },
          }),
        ),
      );
      if (
        outcome === 'conflict' ||
        (outcome === 'rejected' && reason !== CORE_CHAT_INITIAL_TITLE_CLOSED)
      )
        throw new Error(`The chat title was not saved (${outcome}).`);
      settledChats.add(chatKey(scope, chatId));
      return outcome === 'applied' || outcome === 'already_applied';
    },
  };
}

export interface DaemonChatTitleSchedule<TWindow> {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  getWindow: () => TWindow;
  workOwner: Promise<WorkOwner | undefined>;
  titleStore: DaemonInitialChatTitleStore;
  standaloneChatProjectId?: string;
  linkTarget?: ReturnType<typeof buildStandaloneChatLinkTarget>;
}

export function scheduleDaemonChatTitle<TWindow>(
  req: Pick<
    ChatSendMessageRequest,
    | 'projectId'
    | 'worktreeId'
    | 'chatId'
    | 'userMessageId'
    | 'selectedRepoId'
    | 'assistantMode'
  >,
  deps: {
    readonly schedule: (options: DaemonChatTitleSchedule<TWindow>) => void;
    readonly getWindow: () => TWindow;
    readonly resolveCwd: (
      projectId: string,
      worktreeId: string,
      selectedRepoId?: string,
    ) => string;
    readonly isCowork: (projectId: string) => boolean;
    readonly workOwner: Promise<WorkOwner | undefined>;
    readonly titles?: DaemonInitialChatTitleOptions;
  },
): void {
  const { projectId, worktreeId, chatId } = req;
  if (
    isBotProjectId(projectId) ||
    projectId === PIPELINE_EDITOR_PROJECT_ID ||
    projectId === PLAN_EXPLORE_CHAT_PROJECT_ID ||
    projectId === CODE_REVIEW_CHAT_PROJECT_ID ||
    req.assistantMode === 'app-advisor'
  )
    return;
  let cwd: string;
  try {
    cwd = deps.resolveCwd(projectId, worktreeId, req.selectedRepoId);
  } catch (error) {
    logMainProcessWarn(
      `[chat-summary] ${chatId}: no folder to name the chat from`,
      error,
    );
    return;
  }
  const legacyStandalone = projectId === STANDALONE_CHAT_PROJECT_ID;
  const standaloneProjectId = legacyStandalone ? worktreeId : projectId;
  deps.schedule({
    projectId,
    worktreeId,
    chatId,
    cwd,
    getWindow: deps.getWindow,
    workOwner: deps.workOwner,
    titleStore: daemonInitialChatTitles({
      ...deps.titles,
      handedOffMessageId: req.userMessageId,
    }),
    ...(legacyStandalone || deps.isCowork(projectId)
      ? {
          standaloneChatProjectId: standaloneProjectId,
          linkTarget: buildStandaloneChatLinkTarget(
            standaloneProjectId,
            chatId,
          ),
        }
      : {}),
  });
}
