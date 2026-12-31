import { join } from 'node:path';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import { AUTO_ARCHIVE_DEFERRED_FOR_BACKGROUND_WORK } from '@canopy/core-runtime/node/agent/session';
import { recordedWorkspaceType } from '@canopy/core-runtime/node/github/daemon-pull-request-host';
import type { LocalMemoryScopeRequest } from '@canopy/core-runtime/node/memory';
import { readNodeW5File } from '@canopy/core-runtime/node/w5/file-store';
import { createW5RecordImageReaders } from '@canopy/core-runtime/node/w5/record-image-repositories';
import type { CodeGraphAgentToolKey } from '@canopy/code-graph/host/agent-tools';
import { CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import {
  executeSetChatAutoArchive,
  setCanopyToolAutoArchive,
} from '@canopy/execution-engine/node/canopy-tools/auto-archive';
import { invalidCanopyToolArguments } from '@canopy/execution-engine/node/canopy-tools/execute';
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
  createDaemonTurnCodeGraphTools,
  type DaemonTurnCodeGraphPorts,
  type DaemonTurnCodeGraphTools,
} from './canopy-turn-code-graph';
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

const CODE_GRAPH_TOOL_KEYS: readonly CodeGraphAgentToolKey[] = [
  'get_code_graph_context',
  'build_or_update_code_graph',
  'query_code_graph',
  'search_code_graph',
  'explain_code_symbol',
  'get_impact_radius',
  'detect_changed_symbols',
  'compare_change_impact',
  'get_review_context',
];

const asCodeGraphKey = (key: string): CodeGraphAgentToolKey | undefined =>
  CODE_GRAPH_TOOL_KEYS.find((candidate) => candidate === key);

interface DaemonTurnChat {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
}

export interface DaemonTurnCoreToolPorts {
  readonly dataRoot: string;
  readonly dispatcher: () => CanopyDispatcher;
  readonly appName: string;
  readonly memoryAccount: (
    scope: Exclude<LocalMemoryScopeRequest, { scope: 'bot' }>,
  ) => string | undefined;
  readonly blocksArchive: (chat: DaemonTurnChat) => boolean;
  readonly codeGraph: () => DaemonTurnCodeGraphPorts | undefined;
  readonly pullRequestStatus: () =>
    | CanopyToolPullRequestStatusReader
    | undefined;
}

interface DaemonTurnCoreToolOffer {
  readonly keys: readonly CanopyToolKey[];
  readonly codeGraph: Promise<readonly CanopyToolKey[]>;
}

export function createDaemonTurnCoreToolOffer(
  ports: Pick<
    DaemonTurnCoreToolPorts,
    'dataRoot' | 'codeGraph' | 'pullRequestStatus'
  >,
): (projectId: string) => DaemonTurnCoreToolOffer {
  const manifests = createW5RecordImageReaders({
    root: () => join(ports.dataRoot, 'workspaces'),
    store: { read: readNodeW5File },
  }).manifest();
  const codeGraphOn = async (projectId: string): Promise<boolean> => {
    const graph = ports.codeGraph();
    if (!graph) return false;
    const manifest = await manifests.read(projectId);
    return (
      manifest.authority === 'ok' &&
      recordedWorkspaceType(manifest.document) !== 'cowork' &&
      (await graph.enabled(projectId))
    );
  };
  return (projectId) => ({
    keys: [
      ...CHAT_TOOL_KEYS,
      ...(ports.pullRequestStatus()
        ? (['get_github_pull_request_status'] as const)
        : []),
    ],
    codeGraph: codeGraphOn(projectId).then(
      (on) => (on ? CODE_GRAPH_TOOL_KEYS : []),
      () => [],
    ),
  });
}

interface DaemonTurnCoreTools {
  readonly hostFamilies: CanopyToolHostFamilies;
  readonly ready: Promise<void>;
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
  offerOf: ReturnType<typeof createDaemonTurnCoreToolOffer>,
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

  let codeGraphTools: DaemonTurnCodeGraphTools | undefined;
  const codeGraph = (
    graph: DaemonTurnCodeGraphPorts,
  ): DaemonTurnCodeGraphTools =>
    (codeGraphTools ??= createDaemonTurnCodeGraphTools({
      ports: graph,
      dispatcher: ports.dispatcher,
      caller: { ...caller, interfaceKind: 'mcp' },
      buildWaitTimeoutMs: CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS,
    }));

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

    const offer = offerOf(projectId);
    for (const key of offer.keys) served.add(key);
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
      ready: offer.codeGraph.then((keys) => {
        for (const key of keys) served.add(key);
      }),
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
          const graphKey = asCodeGraphKey(key);
          const graph = ports.codeGraph();
          return graphKey && graph
            ? codeGraph(graph)(
                graphKey,
                rawArgs,
                scope,
                invalidCanopyToolArguments,
              )
            : undefined;
        },
      },
    };
  };
}
