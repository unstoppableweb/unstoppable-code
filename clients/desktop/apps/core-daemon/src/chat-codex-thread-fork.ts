import {
  CanopyOperationError,
  canopyCapabilityUnavailableError,
  canopyInvalidArgumentError,
  canopyPermissionDeniedError,
  defineRuntimeModule,
  type RuntimeModule,
} from '@canopy/core-runtime';
import type { DaemonAgentCodexThreadFork } from '@canopy/core-runtime/node/agent/daemon-host-protocol';
import type { ChatStateV2Repository } from '@canopy/core-runtime/node/chat/state/services/chat-state-v2-repository';
import { isValidId } from '@canopy/core-runtime/node/identifiers';
import { isDesktopPeerCaller } from '@canopy/core-runtime/runtime/dispatch-tag-scope';
import {
  CORE_CHAT_CODEX_THREAD_GRANTS,
  CORE_CHAT_CODEX_THREAD_INSTRUCTION_DEFINITIONS,
  type CoreChatCodexThreadForkErrorCode,
  type CoreChatCodexThreadForkParams,
} from '@canopy/protocol/canopy-core';
import {
  isBotProjectId,
  isReservedProjectId,
  SHARED_CONTAINER_VIEWER_PROJECT_ID,
} from '@canopy/protocol/chat-targets';
import {
  DEFAULT_CODEX_SPEED,
  readCodexSpeedRecord,
} from '@canopy/protocol/codex-speed';
import type { PreferencesData } from '@canopy/protocol/preferences';
import {
  COWORK_WORKSPACE_FILE_ROOT_ID,
  WORKSPACE_ROOT_REPO_ID,
} from '@canopy/protocol/ui-labels';
import type { DaemonAgentCodexThreadWorker } from './agent-host-worker';
import {
  resolveChatTurnRoot,
  type DaemonChatFileRoots,
} from './chat-host-file-roots';
import {
  guardDaemonChatBotEntry,
  resolveDaemonChatStorageDirectory,
} from './chat-host-ports';
import { translateChatReadError } from './chat-host-reads';
import { storedAgent } from './chat-turn-provider';

export const CORE_CHAT_CODEX_THREAD_CALLER_GRANTS = [
  CORE_CHAT_CODEX_THREAD_GRANTS.fork,
] as const;

export interface CodexForkChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

type ForkPreferences = Pick<
  PreferencesData,
  | 'codexMultiAgentAppAdvisorEnabled'
  | 'codexMultiAgentStandaloneChatsEnabled'
  | 'codexMultiAgentWorktreeChatsEnabled'
  | 'codexMaxConcurrentSubagents'
  | 'providerModelConfigDefaults'
>;

export interface DaemonCodexThreadForksOptions {
  readonly fileRoots: DaemonChatFileRoots;
  readonly worker: () => DaemonAgentCodexThreadWorker | undefined;
  readonly getRepository: () =>
    | Pick<ChatStateV2Repository, 'transactWith'>
    | undefined;
  readonly admitScopeWrite: (
    scope: Omit<CodexForkChat, 'chatId'>,
    run: () => Promise<void>,
  ) => Promise<void>;
  readonly readPreferences: () => Promise<ForkPreferences | undefined>;
  readonly environment: (
    scope: DaemonAgentCodexThreadFork['scope'],
  ) => Promise<Readonly<Record<string, string>>>;
  readonly onError?: (message: string, error: unknown) => void;
}

export interface DaemonCodexThreadForks {
  readonly module: RuntimeModule;
  readonly settled: (chat: CodexForkChat, signal: AbortSignal) => Promise<void>;
}

function refused(
  kind: 'conflict' | 'not_found' | 'failed_precondition' | 'internal',
  code: CoreChatCodexThreadForkErrorCode,
  message: string,
): CanopyOperationError {
  return new CanopyOperationError({
    kind,
    code,
    message,
    retry: { kind: 'never' },
  });
}

function assertIds(params: CoreChatCodexThreadForkParams): void {
  const { projectId, worktreeId, chatId, selectedRepoId } = params;
  if (projectId === SHARED_CONTAINER_VIEWER_PROJECT_ID)
    throw canopyPermissionDeniedError(
      'Shared-container recipient workspaces are read-only',
    );
  if (!isValidId(projectId) && !isReservedProjectId(projectId))
    throw canopyInvalidArgumentError('Invalid projectId.');
  if (!isValidId(worktreeId))
    throw canopyInvalidArgumentError('Invalid worktreeId.');
  if (!isValidId(chatId)) throw canopyInvalidArgumentError('Invalid chatId.');
  if (
    selectedRepoId !== undefined &&
    selectedRepoId !== WORKSPACE_ROOT_REPO_ID &&
    !isValidId(selectedRepoId)
  )
    throw canopyInvalidArgumentError('Invalid selectedRepoId.');
}

async function forkFolder(
  roots: DaemonChatFileRoots,
  { projectId, worktreeId }: CodexForkChat,
  selectedRepoId: string | undefined,
): Promise<{ readonly path: string; readonly standalone: boolean }> {
  const scope = { projectId, worktreeId };
  let path: string | null | undefined;
  let standalone = false;
  if (isBotProjectId(projectId)) {
    const root = await roots.voiceRoot?.(scope);
    path = root ? await resolveChatTurnRoot(roots, scope, root) : null;
  } else {
    const folders = ((await roots.listFileRoots?.(scope)) ?? []).filter(
      ({ kind }) => kind !== 'attachments',
    );
    const work = folders.find(
      ({ id, kind }) =>
        id === COWORK_WORKSPACE_FILE_ROOT_ID && kind === 'standalone',
    );
    standalone = work !== undefined;
    path = (
      work ??
      (selectedRepoId !== undefined && selectedRepoId !== WORKSPACE_ROOT_REPO_ID
        ? folders.find(({ id }) => id === selectedRepoId)
        : (folders.find(({ kind }) => kind === 'workspace-root') ??
          (folders.length === 1 ? folders[0] : undefined)))
    )?.absolutePath;
  }
  if (!path)
    throw new CanopyOperationError({
      kind: 'not_found',
      message: "The chat's folder was not found.",
      retry: { kind: 'never' },
    });
  return { path, standalone };
}

export function createDaemonCodexThreadForks(
  options: DaemonCodexThreadForksOptions,
): DaemonCodexThreadForks {
  const pending = new Map<
    string,
    { readonly sourceThreadId: string; readonly result: Promise<string> }
  >();
  const keyOf = ({ projectId, worktreeId, chatId }: CodexForkChat): string =>
    JSON.stringify([projectId, worktreeId, chatId]);

  const save = async (
    {
      projectId,
      worktreeId,
      chatId,
      sourceThreadId,
    }: CodexForkChat & {
      readonly sourceThreadId: string;
    },
    threadId: string,
  ): Promise<void> => {
    const scope = { projectId, worktreeId };
    let outcome = 'missing' as 'missing' | 'taken' | 'saved';
    await options.admitScopeWrite(scope, async () => {
      const repository = options.getRepository();
      if (!repository)
        throw canopyCapabilityUnavailableError(
          "This background service doesn't hold these chats yet.",
        );
      await repository.transactWith(
        scope,
        ({ tabsFile }) => {
          const tab = tabsFile.tabs.find(({ id }) => id === chatId);
          if (!tab || tab.kind === 'file') {
            outcome = 'missing';
            return [];
          }
          const agent = storedAgent(tab);
          if (
            (agent !== undefined && agent !== 'codex') ||
            (tab.sdkSessionId !== undefined &&
              tab.sdkSessionId !== sourceThreadId)
          ) {
            outcome = 'taken';
            return [];
          }
          outcome = 'saved';
          return [
            {
              type: 'tab.metadata_patched',
              tabId: chatId,
              patch: { sdkSessionId: threadId },
            },
          ];
        },
        { source: 'provider', chatIds: [chatId] },
      );
    });
    if (outcome === 'missing')
      throw refused(
        'not_found',
        'core.chat.codexThread.fork.chatMissing',
        'The forked chat was not found, so its Codex thread was not saved.',
      );
    if (outcome === 'taken')
      throw refused(
        'failed_precondition',
        'core.chat.codexThread.fork.chatHasThread',
        'The forked chat went on before its Codex thread was ready.',
      );
  };

  const run = async (
    params: CoreChatCodexThreadForkParams,
  ): Promise<string> => {
    const { projectId, worktreeId, chatId, sourceThreadId } = params;
    try {
      await guardDaemonChatBotEntry(projectId, [
        resolveDaemonChatStorageDirectory(projectId, worktreeId),
      ]);
    } catch (error) {
      translateChatReadError(error, 'snapshot');
    }
    const folder = await forkFolder(
      options.fileRoots,
      params,
      params.selectedRepoId,
    );
    const worker = options.worker();
    if (!worker)
      throw canopyCapabilityUnavailableError(
        'This background service runs no agents.',
      );
    const scope = { workspaceId: projectId, worktreeId, chatId };
    const preferences = await options.readPreferences().catch(() => undefined);
    const multiAgentEnabled = isBotProjectId(projectId)
      ? preferences?.codexMultiAgentAppAdvisorEnabled
      : folder.standalone
        ? preferences?.codexMultiAgentStandaloneChatsEnabled
        : preferences?.codexMultiAgentWorktreeChatsEnabled;
    const maxConcurrentSubagents = preferences?.codexMaxConcurrentSubagents;
    let threadId: string;
    try {
      threadId = await worker.fork({
        scope,
        sourceThreadId,
        cwd: folder.path,
        environment: await options.environment(scope),
        speed:
          params.speed ??
          readCodexSpeedRecord(
            preferences?.providerModelConfigDefaults?.codex,
          ) ??
          DEFAULT_CODEX_SPEED,
        ...(multiAgentEnabled !== undefined && { multiAgentEnabled }),
        ...(maxConcurrentSubagents !== undefined && { maxConcurrentSubagents }),
      });
    } catch (error) {
      if (error instanceof CanopyOperationError) throw error;
      options.onError?.('Codex thread fork failed', error);
      throw refused(
        'internal',
        'core.chat.codexThread.fork.failed',
        "Codex couldn't fork this chat's thread.",
      );
    }
    if (params.saveToChat) await save(params, threadId);
    return threadId;
  };

  const fork = (params: CoreChatCodexThreadForkParams): Promise<string> => {
    assertIds(params);
    const key = keyOf(params);
    const existing = pending.get(key);
    if (existing) {
      if (existing.sourceThreadId !== params.sourceThreadId)
        throw refused(
          'conflict',
          'core.chat.codexThread.fork.otherSource',
          'A different source thread is already being forked into this chat',
        );
      return existing.result;
    }
    const result = run(params).finally(() => pending.delete(key));
    pending.set(key, { sourceThreadId: params.sourceThreadId, result });
    return result;
  };

  return {
    settled: async (chat, signal) => {
      const running = pending.get(keyOf(chat))?.result;
      if (!running || signal.aborted) return;
      let stopWaiting = (): void => undefined;
      const aborted = new Promise<void>((resolve) => {
        stopWaiting = resolve;
      });
      signal.addEventListener('abort', stopWaiting, { once: true });
      try {
        await Promise.race([
          running.then(
            () => undefined,
            () => undefined,
          ),
          aborted,
        ]);
      } finally {
        signal.removeEventListener('abort', stopWaiting);
      }
    },
    module: defineRuntimeModule({
      name: 'core.chat.codexThread',
      plane: 'core',
      definitions: {
        queries: {},
        instructions: CORE_CHAT_CODEX_THREAD_INSTRUCTION_DEFINITIONS,
        streams: {},
      },
      handlers: {
        queries: {},
        instructions: {
          'core.chat.codexThread.fork': async (params, context) => {
            if (!isDesktopPeerCaller(context.caller))
              throw canopyPermissionDeniedError(
                'Forking a Codex thread is restricted to the desktop peer.',
              );
            return { threadId: await fork(params) };
          },
        },
        streams: {},
      },
    }),
  };
}
