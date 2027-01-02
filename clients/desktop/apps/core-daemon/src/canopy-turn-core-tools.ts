import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK } from '@canopy/core-runtime/node/agent/session';
import type { LocalMemoryScopeRequest } from '@canopy/core-runtime/node/memory';
import {
  executeSetChatAutoArchive,
  setCanopyToolAutoArchive,
} from '@canopy/execution-engine/node/canopy-tools/auto-archive';
import type {
  CanopyToolExecutorRuntime,
  CanopyToolHostFamilies,
} from '@canopy/execution-engine/node/canopy-tools/executor-ports';
import {
  executeCanopyToolPullRequestStatus,
  type CanopyToolPullRequestStatusReader,
} from '@canopy/execution-engine/node/canopy-tools/pull-request-status';
import {
  readCanopyToolMemory,
  saveCanopyToolMemory,
  searchCanopyToolMemory,
  type CanopyToolCallerHost,
  type CanopyToolMemoryAccount,
} from '@canopy/execution-engine/node/canopy-tools/session-operations';
import type { CanopyToolKey } from '@canopy/execution-engine/node/canopy-tools/tool-server';
import {
  MEMORY_GRANTS,
  type CanopyQueryDefinitionMap,
  type CORE_INSTRUCTION_DEFINITIONS,
  type CORE_MEMORY_INSTRUCTION_DEFINITIONS,
  type CORE_MEMORY_QUERY_DEFINITIONS,
} from '@canopy/protocol/canopy-core';
import {
  DAEMON_TURN_TOOL_BETWEEN_TURNS,
  limitedToolOperations,
  type DaemonTurnToolSession,
} from './canopy-turn-tools';

const MEMORY_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.memory.entry.append': [MEMORY_GRANTS.write],
  'core.memory.search': [MEMORY_GRANTS.read],
  'core.memory.entry.get': [MEMORY_GRANTS.read],
};
const AUTO_ARCHIVE_ROW: Readonly<Record<string, readonly string[]>> = {
  'core.chat.update': ['core.chat.write'],
};

const CHAT_TOOL_KEYS: readonly CanopyToolKey[] = [
  'save_memory',
  'search_memory',
  'read_memory',
  'set_auto_archive',
];

interface DaemonTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonTurnCoreToolPorts {
  readonly dispatcher: () => CanopyDispatcher;
  readonly appName: string;
  readonly memoryAccount: (
    scope: Exclude<LocalMemoryScopeRequest, { scope: 'bot' }>,
  ) => string | undefined;
  readonly blocksArchive: (chat: DaemonTurnChat) => boolean;
  readonly pullRequestStatus: () =>
    | CanopyToolPullRequestStatusReader
    | undefined;
}

export function daemonTurnCoreToolKeys(
  ports: Pick<DaemonTurnCoreToolPorts, 'pullRequestStatus'>,
): readonly CanopyToolKey[] {
  return [
    ...CHAT_TOOL_KEYS,
    ...(ports.pullRequestStatus()
      ? (['get_github_pull_request_status'] as const)
      : []),
  ];
}

interface DaemonTurnCoreTools {
  readonly hostFamilies: CanopyToolHostFamilies;
}

export function assertInTurn(
  session: Pick<DaemonTurnToolSession, 'active'>,
): void {
  if (!session.active())
    throw new CanopyOperationError({
      kind: 'failed_precondition',
      message: DAEMON_TURN_TOOL_BETWEEN_TURNS,
      retry: { kind: 'never' },
    });
}

export function createDaemonTurnCoreTools(
  ports: DaemonTurnCoreToolPorts,
  caller: CanopyToolCallerHost,
): (
  session: DaemonTurnToolSession,
  route: {
    readonly served: Set<CanopyToolKey>;
    readonly runtime: CanopyToolExecutorRuntime;
  },
) => DaemonTurnCoreTools {
  const memory = limitedToolOperations<
    typeof CORE_MEMORY_QUERY_DEFINITIONS,
    typeof CORE_MEMORY_INSTRUCTION_DEFINITIONS
  >(MEMORY_ROW, ports.dispatcher);
  const chats = limitedToolOperations<
    CanopyQueryDefinitionMap,
    Pick<typeof CORE_INSTRUCTION_DEFINITIONS, 'core.chat.update'>
  >(AUTO_ARCHIVE_ROW, ports.dispatcher);

  return (session, { served, runtime }) => {
    const { projectId, worktreeId, chatId } = session;
    const scope = { projectId, worktreeId };
    const chat = { ...scope, chatId };
    const userAccount = (): string | undefined =>
      ports.memoryAccount({ scope: 'user' });
    const projectAccount = (): string | undefined =>
      ports.memoryAccount({ scope: 'workspace', workspaceId: projectId });
    const named = (accountId: string | undefined): CanopyToolMemoryAccount =>
      accountId === undefined ? {} : { replicaAccountId: accountId };
    const accountOf = (
      memoryScope: 'user' | 'workspace',
    ): CanopyToolMemoryAccount =>
      named(memoryScope === 'user' ? userAccount() : projectAccount());

    for (const key of daemonTurnCoreToolKeys(ports)) served.add(key);
    runtime.saveLocalMemory = (request): Promise<string> => {
      assertInTurn(session);
      return saveCanopyToolMemory(memory, caller, {
        ...request,
        ...scope,
        chatId,
        provider: session.provider ?? 'claude',
        ...accountOf(request.scope),
      });
    };
    runtime.searchLocalMemory = (request): Promise<string> => {
      assertInTurn(session);
      return searchCanopyToolMemory(memory, caller, {
        ...request,
        ...scope,
        ...named(userAccount() ?? projectAccount()),
      });
    };
    runtime.readLocalMemory = (request): Promise<string> => {
      assertInTurn(session);
      return readCanopyToolMemory(memory, caller, {
        ...request,
        ...scope,
        ...accountOf(request.scope),
      });
    };

    return {
      hostFamilies: {
        execute: (
          key,
          rawArgs,
          context,
        ): ReturnType<CanopyToolHostFamilies['execute']> => {
          assertInTurn(session);
          if (key === 'set_auto_archive')
            return executeSetChatAutoArchive(
              rawArgs,
              {
                set: (enabled, call) =>
                  setCanopyToolAutoArchive(chats, caller, chat, enabled, call),
                deferral: () =>
                  ports.blocksArchive(chat)
                    ? AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK
                    : null,
              },
              context,
            );
          const readPullRequest = ports.pullRequestStatus();
          if (key === 'get_github_pull_request_status' && readPullRequest) {
            const signals = [session.turn?.()?.signal, context?.signal].filter(
              (signal): signal is AbortSignal => signal !== undefined,
            );
            return executeCanopyToolPullRequestStatus(rawArgs, {
              appName: ports.appName,
              read: readPullRequest,
              ...(signals.length > 0 && { signal: AbortSignal.any(signals) }),
            });
          }
          return undefined;
        },
      },
    };
  };
}
