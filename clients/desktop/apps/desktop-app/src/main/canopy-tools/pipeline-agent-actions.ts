import { randomUUID } from 'node:crypto';
import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import {
  PIPELINE_AGENT_ACTION_TYPES,
  pipelineAgentActionApprovalTarget,
  type PipelineAgentActionProvider,
  type PipelineAgentActionToolKey,
} from '@canopy/execution-engine/node/ledger-tools/pipeline-agent-actions';
import type { ApprovalRule } from '@canopy/execution-engine/types/approvals';
import { windowAgentInterfacePort } from '../agent-host-adapters/window-agent-interface-port';
import type { WorktreeActionRuntime } from './worktree-actions';

export {
  PIPELINE_AGENT_ACTION_TYPES,
  pipelineAgentActionApprovalTarget,
  pipelineAgentActionToolDefinitions,
  type PipelineAgentActionProvider,
  type PipelineAgentActionToolDefinition,
  type PipelineAgentActionToolKey,
} from '@canopy/execution-engine/node/ledger-tools/pipeline-agent-actions';

export const PIPELINE_AGENT_ACTION_TOOL_KEYS =
  PIPELINE_AGENT_ACTION_INJECTED_TOOL_KEYS;

export function isPipelineAgentActionToolKey(
  key: unknown,
): key is PipelineAgentActionToolKey {
  return PIPELINE_AGENT_ACTION_TOOL_KEYS.some((candidate) => candidate === key);
}

export interface PipelineAgentActionScope {
  readonly projectId: string;
  readonly worktreeId: string;
  readonly chatId: string;
  readonly cwd: string;
  readonly executionId: string;
  readonly reviewSecretValues: readonly string[];
  readonly signal?: AbortSignal;
}

export function pipelineAgentActionChatId(executionId: string): string {
  return `pipeline:${executionId}`;
}

export function pipelineAgentActionRuntime(
  scope: PipelineAgentActionScope,
): WorktreeActionRuntime {
  return {
    projectId: scope.projectId,
    worktreeId: scope.worktreeId,
    chatId: scope.chatId,
    cwd: scope.cwd,
    allowedActionTypes: PIPELINE_AGENT_ACTION_TYPES,
    pipelineExecutionId: scope.executionId,
    reviewSecretValues: scope.reviewSecretValues,
    ...(scope.signal ? { signal: scope.signal } : {}),
    getWindow: () => null,
    interfacePort: windowAgentInterfacePort(() => null),
  };
}

export function pipelineAgentActionClaudeToolNames(): string[] {
  return PIPELINE_AGENT_ACTION_TOOL_KEYS.map(
    (key) => CANOPY_INJECTED_TOOL_REGISTRY[key].claudeToolName,
  );
}

export function pipelineAgentActionApprovalRules(
  provider: PipelineAgentActionProvider,
): ApprovalRule[] {
  const createdAt = new Date().toISOString();
  return PIPELINE_AGENT_ACTION_TOOL_KEYS.map((key): ApprovalRule => ({
    id: randomUUID(),
    behavior: 'allow',
    target: pipelineAgentActionApprovalTarget(provider, key),
    createdAt,
    origin: 'settings',
  }));
}
