import {
  CANOPY_INJECTED_TOOL_REGISTRY,
  CODE_GRAPH_INJECTED_TOOL_KEYS,
  LEDGER_INJECTED_TOOL_KEYS,
} from '@canopy/execution-engine/lib/canopy-injected-tools';
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import type { ApprovalMode } from '@canopy/desktop-shared/types';

export const CLAUDE_PLAN_MODE_READ_ONLY_TOOLS = new Set([
  'Glob',
  'Grep',
  'NotebookRead',
  'Read',
  'WebFetch',
  'WebSearch',
  ...CODE_GRAPH_INJECTED_TOOL_KEYS.filter(
    (key) => key !== 'build_or_update_code_graph',
  ).map((key) => CANOPY_INJECTED_TOOL_REGISTRY[key].claudeToolName),
]);

const CLAUDE_PLAN_MODE_BOOKKEEPING_TOOLS: ReadonlySet<string> = new Set(
  LEDGER_INJECTED_TOOL_KEYS.map(
    (key) => CANOPY_INJECTED_TOOL_REGISTRY[key].claudeToolName,
  ),
);

export function isClaudePlanModeBookkeepingTool(toolName: string): boolean {
  return CLAUDE_PLAN_MODE_BOOKKEEPING_TOOLS.has(toolName);
}

export const CLAUDE_PLAN_MODE_BOOKKEEPING_CONTEXT =
  'Plan mode: this Feed call is bookkeeping and is allowed while planning. It does not permit editing files or running commands, so keep planning.';

export function claudePermissionModeFor(
  mode: ApprovalMode,
  planMode: boolean,
): PermissionMode {
  if (planMode) {
    return 'plan';
  }
  if (mode === 'full-access') {
    return 'bypassPermissions';
  }
  return 'default';
}

export {
  approvalFileDisplayPath,
  isContainedGlobPattern,
  guardMappedReadPath,
  approvalCheckForClaudeTool,
} from '@canopy/desktop-shared/node/approvals/tool-checks';
