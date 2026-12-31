import { randomUUID } from 'node:crypto';
import {
  CanopyOperationError,
  type CanopyDispatcher,
} from '@canopy/core-runtime';
import {
  codeGraphBuildFailedError,
  codeGraphBuildRefusalOf,
  codeGraphReadRefusalOf,
} from '@canopy/core-runtime/node/code-graph';
import type {
  CodeGraphAgentToolHost,
  CodeGraphAgentToolKey,
  CodeGraphAgentToolText,
} from '@canopy/code-graph/host/agent-tools';
import type { GitRepositoryReader } from '@canopy/core-runtime/node/git';
import type { CodeGraphRepositoryInput } from '@canopy/code-graph/types/code-graph';
import type { CodeGraphBuildState } from '@canopy/code-graph/types/code-graph-tools';
import {
  WORKER_CODE_GRAPH_GRANTS,
  type CanopyCallerDescriptor,
} from '@canopy/protocol/canopy-core';
import type { DAEMON_CODE_GRAPH_DEFINITIONS } from './code-graph';
import { limitedToolOperations } from './canopy-turn-tools';

interface DaemonTurnCodeGraphScope {
  readonly projectId: string;
  readonly worktreeId: string;
}

export interface DaemonTurnCodeGraphPorts {
  readonly enabled: (projectId: string) => Promise<boolean>;
  readonly repositories: (
    scope: DaemonTurnCodeGraphScope,
  ) => Promise<CodeGraphRepositoryInput[]>;
  readonly mergeBase: (rootPath: string, ref: string) => Promise<string | null>;
}

export function daemonCodeGraphMergeBase(
  git: Pick<GitRepositoryReader, 'read'>,
  requestTimeoutMs: number,
): DaemonTurnCodeGraphPorts['mergeBase'] {
  return async (directory, ref): Promise<string | null> => {
    try {
      const base = (
        await git.read(
          { kind: 'merge-base', ref, timeoutMs: 15_000 },
          directory,
          {
            signal: AbortSignal.timeout(requestTimeoutMs),
            environment: undefined,
          },
        )
      ).trim();
      return base === '' ? null : base;
    } catch {
      return null;
    }
  };
}

const CODE_GRAPH_ROW: Readonly<Record<string, readonly string[]>> = {
  'worker.codeGraph.query': [WORKER_CODE_GRAPH_GRANTS.read],
  'worker.codeGraph.status.get': [WORKER_CODE_GRAPH_GRANTS.read],
  'worker.codeGraph.build': [WORKER_CODE_GRAPH_GRANTS.write],
};

export type DaemonTurnCodeGraphTools = (
  key: CodeGraphAgentToolKey,
  rawArgs: unknown,
  scope: DaemonTurnCodeGraphScope,
  invalidArguments: (toolName: string) => CodeGraphAgentToolText,
) => Promise<CodeGraphAgentToolText>;

export function createDaemonTurnCodeGraphTools(options: {
  readonly ports: DaemonTurnCodeGraphPorts;
  readonly dispatcher: () => CanopyDispatcher;
  readonly caller: Omit<CanopyCallerDescriptor, 'principalId' | 'grants'>;
  readonly buildWaitTimeoutMs: number;
}): DaemonTurnCodeGraphTools {
  const { ports } = options;
  const operations = limitedToolOperations<
    typeof DAEMON_CODE_GRAPH_DEFINITIONS.queries,
    typeof DAEMON_CODE_GRAPH_DEFINITIONS.instructions
  >(CODE_GRAPH_ROW, options.dispatcher);
  const reader: CanopyCallerDescriptor = {
    ...options.caller,
    principalId: 'desktop-code-graph-reads',
    grants: [WORKER_CODE_GRAPH_GRANTS.read],
  };
  const builder: CanopyCallerDescriptor = {
    ...options.caller,
    principalId: 'desktop-code-graph-builds',
    grants: [WORKER_CODE_GRAPH_GRANTS.write],
  };
  return async (key, rawArgs, { projectId, worktreeId }, invalidArguments) => {
    const [
      { executeCodeGraphAgentTool },
      { CodeGraphReadFailureError },
      { isCodeGraphReadResult },
    ] = await Promise.all([
      import('@canopy/code-graph/host/agent-tools'),
      import('@canopy/code-graph/host/read-failure'),
      import('@canopy/code-graph/host/read-protocol'),
    ]);
    const enabled = await ports.enabled(projectId);
    const scope = { workspaceId: projectId, worktreeId };
    let buildState: CodeGraphBuildState = 'idle';
    const readError = (error: unknown): unknown => {
      const refusal = codeGraphReadRefusalOf(error);
      if (refusal !== null) return new CodeGraphReadFailureError(refusal);
      return error instanceof CanopyOperationError &&
        error.payload.kind === 'cancelled'
        ? new CodeGraphReadFailureError('canceled')
        : error;
    };
    const host: CodeGraphAgentToolHost = {
      rejection: () => null,
      available: () => enabled,
      present: async () => {
        const status = await operations
          .query('worker.codeGraph.status.get', { scope }, { caller: reader })
          .catch((error: unknown) => {
            throw readError(error);
          });
        ({ buildState } = status);
        return status.presence === 'present';
      },
      buildState: () => buildState,
      read: async (queryKind, read) => {
        const answer = await operations
          .query(
            'worker.codeGraph.query',
            {
              scope,
              queryKind,
              read:
                read.kind === 'calls'
                  ? { kind: 'calls', calls: [...read.calls] }
                  : read,
            },
            { caller: reader },
          )
          .catch((error: unknown) => {
            throw readError(error);
          });
        ({ buildState } = answer);
        if (!isCodeGraphReadResult(answer.result))
          throw new CodeGraphReadFailureError('invalid-response');
        return answer.result;
      },
      build: async () => {
        const result = await operations.instruction(
          'worker.codeGraph.build',
          {
            graphScope: {
              kind: 'worktree',
              ...scope,
              mode: 'verified',
              requestedBy: 'agent',
            },
          },
          {
            caller: builder,
            metadata: { idempotencyKey: randomUUID() },
          },
        );
        if (result.kind !== 'worktree')
          throw codeGraphBuildFailedError('malformed_response');
        return result;
      },
      buildRefusalOf: codeGraphBuildRefusalOf,
      buildWaitTimeoutMs: options.buildWaitTimeoutMs,
      repairSummary: () => {
        void operations
          .instruction(
            'worker.codeGraph.build',
            {
              graphScope: {
                kind: 'worktree',
                ...scope,
                mode: 'incremental',
                background: { trigger: 'summary-repair' },
              },
            },
            {
              caller: builder,
              metadata: { idempotencyKey: randomUUID() },
            },
          )
          .catch(() => undefined);
      },
      repositories: () => ports.repositories({ projectId, worktreeId }),
      mergeBase: ports.mergeBase,
    };
    return executeCodeGraphAgentTool(key, rawArgs, host, invalidArguments);
  };
}
