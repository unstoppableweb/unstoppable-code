import {
  WORKSPACE_ROOT_REPO_ID,
  isPipelineEditorChatScope,
} from '@canopy/desktop-shared/types';
import { isBotProjectId } from '@canopy/protocol/chat-targets';
import type { CodeGraphRepositoryInput } from '@canopy/desktop-shared/types/code-graph';
import { getMergeBase } from '@canopy/code-graph/git/diff';
import {
  executeCodeGraphAgentTool,
  type CodeGraphAgentToolHost,
  type CodeGraphAgentToolKey,
  type CodeGraphAgentToolText,
} from '@canopy/code-graph/host/agent-tools';
import { invalidAgentActionArguments } from '@canopy/agent-actions';
import { CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS } from '@canopy/execution-engine/lib/canopy-injected-tool-surfaces';
import { isCodeGraphAvailableForWorkspace } from '../lib/code-graph-availability';
import { resolveWorktreeCwd } from '../lib/resolve-worktree';
import { listWorkspaceWorktreeRepoEntries } from '../lib/worktree-repo-entries';
import { isCoworkWorkspace } from '../lib/workspace-registry';
import {
  repairWorktreeCodeGraphSummary,
  worktreeCodeGraphBuildState,
} from '../code-graph/daemon-code-graph-build-status-host';
import {
  readAgentWorktreeCodeGraph,
  readWorktreeCodeGraphStatus,
  type CodeGraphDispatchVia,
} from '../code-graph/graph-reads';
import {
  buildWorktreeCodeGraphForAgent,
  type CodeGraphBuildVia,
} from '../code-graph/graph-builds';
import { codeGraphBuildRefusalOf } from '@canopy/core-runtime/node/code-graph';
import {
  agentCoreInstructions,
  agentCoreOperations,
} from './agent-core-operations';

const viaAgentTable: CodeGraphDispatchVia = (dispatcher) =>
  agentCoreOperations('codeGraph', dispatcher);
const viaAgentBuildTable: CodeGraphBuildVia = (dispatcher) =>
  agentCoreInstructions('codeGraph', dispatcher);

export interface CodeGraphToolRuntime {
  projectId: string;
  worktreeId: string;
}

function guardRejectionMessage(
  toolDisplayName: string,
  projectId: string,
  worktreeId: string,
): string | null {
  if (isCoworkWorkspace(projectId)) {
    return `${toolDisplayName} is only available for worktree chats, not standalone chats.`;
  }
  if (
    isBotProjectId(projectId) ||
    isPipelineEditorChatScope(projectId, worktreeId)
  ) {
    return `${toolDisplayName} requires a real worktree; assistant sentinel ids are not valid code graph targets.`;
  }
  return null;
}

async function resolveRepositories(
  projectId: string,
  worktreePath: string,
): Promise<CodeGraphRepositoryInput[]> {
  const entries = await listWorkspaceWorktreeRepoEntries(
    projectId,
    worktreePath,
  );
  if (entries.length === 0) {
    return [{ repoId: WORKSPACE_ROOT_REPO_ID, rootPath: worktreePath }];
  }
  return entries.map((entry) => ({
    repoId: entry.repoId,
    rootPath: entry.repoPath,
  }));
}

function codeGraphToolHost(
  runtime: CodeGraphToolRuntime,
): CodeGraphAgentToolHost {
  const { projectId, worktreeId } = runtime;
  return {
    rejection: (toolName) =>
      guardRejectionMessage(toolName, projectId, worktreeId),
    available: () => isCodeGraphAvailableForWorkspace(projectId),
    present: async () =>
      (await readWorktreeCodeGraphStatus(runtime, { via: viaAgentTable }))
        .presence === 'present',
    buildState: () => worktreeCodeGraphBuildState(projectId, worktreeId),
    read: async (kind, read) =>
      (
        await readAgentWorktreeCodeGraph(runtime, kind, read, {
          via: viaAgentTable,
        })
      ).result,
    build: () =>
      buildWorktreeCodeGraphForAgent(
        { projectId, worktreeId },
        { via: viaAgentBuildTable },
      ),
    buildRefusalOf: codeGraphBuildRefusalOf,
    buildWaitTimeoutMs: CODE_GRAPH_AGENT_BUILD_WAIT_TIMEOUT_MS,
    repairSummary: () => {
      void repairWorktreeCodeGraphSummary(projectId, worktreeId);
    },
    repositories: () =>
      resolveRepositories(projectId, resolveWorktreeCwd(projectId, worktreeId)),
    mergeBase: getMergeBase,
  };
}

export function executeDesktopCodeGraphTool(
  key: CodeGraphAgentToolKey,
  rawArgs: unknown,
  runtime: CodeGraphToolRuntime | undefined,
): Promise<CodeGraphAgentToolText> {
  return executeCodeGraphAgentTool(
    key,
    rawArgs,
    runtime ? codeGraphToolHost(runtime) : null,
    invalidAgentActionArguments,
  );
}
