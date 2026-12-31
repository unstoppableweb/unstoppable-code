import {
  isLedgerInjectedToolKey,
  type CanopyInjectedToolKey,
} from '@canopy/execution-engine/lib/canopy-injected-tools';

export type ClaudeWorkerMemoryToolExposure =
  | 'read-write'
  | 'read-only'
  | 'none';

export interface ClaudeWorkerMemoryToolPermissionInput {
  permissionMode?: 'plan' | 'acceptEdits' | 'bypassPermissions';
  tools?: string[];
}

export function resolveClaudeWorkerMemoryToolExposure(
  permission?: ClaudeWorkerMemoryToolPermissionInput,
): ClaudeWorkerMemoryToolExposure {
  if (permission?.permissionMode === 'plan') {
    return 'read-only';
  }
  if (permission?.tools === undefined) {
    return 'read-write';
  }
  return permission.tools.length > 0 ? 'read-only' : 'none';
}

export function isClaudeWorkerToolExposed(
  key: CanopyInjectedToolKey,
  exposure: ClaudeWorkerMemoryToolExposure,
  ledgerTools = false,
  pipelineAgentActions = false,
): boolean {
  if (isLedgerInjectedToolKey(key)) {
    return ledgerTools;
  }
  if (key === 'search_actions' || key === 'dispatch_action') {
    return pipelineAgentActions;
  }
  if (key === 'save_memory') {
    return exposure === 'read-write';
  }
  if (
    key === 'search_memory' ||
    key === 'read_memory' ||
    key === 'search_chats' ||
    key === 'read_chat_excerpt'
  ) {
    return exposure !== 'none';
  }
  return true;
}
