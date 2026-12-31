import { access } from 'node:fs/promises';
import { join } from 'node:path';
import type { CanopyDispatcher } from '@canopy/core-runtime';
import { worktreeStorageKey } from '@canopy/core-runtime/node/w5/worktree-storage-keys';
import type { ClaudeSessionHostWorkspacePort } from '@canopy/desktop-shared/node/agent/providers/claude/session-host-port';
import { CODE_GRAPH_AVAILABILITY_PROMPT } from '@canopy/execution-engine/lib/canopy-tool-prompt/worktree-session';
import {
  createClaudeCodeGraphOrientation,
  readClaudeCodeGraphToolAnswer,
} from '@canopy/execution-engine/node/claude/code-graph-orientation';
import {
  CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
  isClaudeCodeGraphBuildToolName,
  isClaudeCodeGraphPostToolUse,
  isClaudeCodeGraphToolName,
} from '@canopy/execution-engine/node/claude/code-graph-search-steering';
import {
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DAEMON_CODE_GRAPH_DEFINITIONS } from './code-graph';
import type { DaemonTurnCodeGraphPorts } from './canopy-turn-code-graph';
import { limitedToolOperations } from './canopy-turn-tools';

const STEERING_ROW: Readonly<Record<string, readonly string[]>> = {
  'worker.codeGraph.query': [WORKER_CODE_GRAPH_GRANTS.read],
  'worker.codeGraph.languages.validate': [WORKER_CODE_GRAPH_GRANTS.read],
};

interface CodeGraphChat {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonClaudeTurnCodeGraph {
  readonly prompt?: string;
  readonly steering: ClaudeSessionHostWorkspacePort['codeGraph'];
}

export interface DaemonClaudeCodeGraph {
  exists(chat: CodeGraphChat): Promise<boolean>;
  forTurn(chat: CodeGraphChat): Promise<DaemonClaudeTurnCodeGraph | undefined>;
}

export function createDaemonClaudeCodeGraph(options: {
  readonly dataRoot: string;
  readonly ports: () => DaemonTurnCodeGraphPorts | undefined;
  readonly dispatcher: () => CanopyDispatcher;
  readonly caller: CanopyCallerDescriptor;
}): DaemonClaudeCodeGraph {
  const operations = limitedToolOperations<
    typeof DAEMON_CODE_GRAPH_DEFINITIONS.queries,
    typeof DAEMON_CODE_GRAPH_DEFINITIONS.instructions
  >(STEERING_ROW, options.dispatcher);
  const caller: CanopyCallerDescriptor = {
    ...options.caller,
    principalId: 'desktop-code-graph-reads',
    grants: [WORKER_CODE_GRAPH_GRANTS.read],
  };
  const databasePath = (projectId: string, worktreeId: string): string =>
    join(
      options.dataRoot,
      'workspaces',
      projectId,
      'worktree-data',
      worktreeStorageKey(projectId, worktreeId),
      'code-graph',
      'graph.db',
    );
  const exists = ({ projectId, worktreeId }: CodeGraphChat): Promise<boolean> =>
    access(databasePath(projectId, worktreeId)).then(
      () => true,
      () => false,
    );
  const orientation = createClaudeCodeGraphOrientation({
    databasePath,
    repositoryRoots: async ({ projectId, worktreeId }) => {
      const ports = options.ports();
      if (!ports) throw new Error('The code graph is not served.');
      const repositories = await ports.repositories({ projectId, worktreeId });
      return repositories.map(({ rootPath }) => rootPath);
    },
    buildStamp: async ({ projectId, worktreeId }) => {
      const { result } = await operations.query(
        'worker.codeGraph.query',
        {
          scope: { workspaceId: projectId, worktreeId },
          queryKind: 'fingerprint-metadata',
          read: { kind: 'build-stamp' },
        },
        { caller },
      );
      const { isCodeGraphReadResult } =
        await import('@canopy/code-graph/host/read-protocol');
      return isCodeGraphReadResult(result) &&
        result.kind === 'fingerprint-metadata'
        ? (result.value.lastBuildAt ?? null)
        : null;
    },
  });
  const steering: ClaudeSessionHostWorkspacePort['codeGraph'] = Object.freeze({
    steeringContext: CLAUDE_CODE_GRAPH_STEERING_CONTEXT,
    ...orientation,
    isBuildToolName: isClaudeCodeGraphBuildToolName,
    isPostToolUse: isClaudeCodeGraphPostToolUse,
    isToolName: isClaudeCodeGraphToolName,
    readToolAnswer: readClaudeCodeGraphToolAnswer,
    loadConfiguredSourceExtensions: ({ projectId, worktreeId }) =>
      Promise.resolve()
        .then(() =>
          operations.query(
            'worker.codeGraph.languages.validate',
            { scope: { workspaceId: projectId, worktreeId } },
            { caller },
          ),
        )
        .then(
          ({ languages }) => languages.flatMap(({ extensions }) => extensions),
          () => [],
        ),
  });
  return {
    exists,
    forTurn: async (chat) => {
      const enabled = await options
        .ports()
        ?.enabled(chat.projectId)
        .catch(() => false);
      if (enabled !== true) return undefined;
      return {
        ...((await exists(chat)) && { prompt: CODE_GRAPH_AVAILABILITY_PROMPT }),
        steering,
      };
    },
  };
}
