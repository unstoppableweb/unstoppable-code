import { BRAND } from '@canopy/brand/current';
import type { ApprovalCheck } from '@canopy/protocol/approval-policy';
import { CANOPY_INJECTED_TOOL_REGISTRY } from '../../lib/canopy-injected-tools';
import type { PermissionPreset } from '../../builtin-actions/agent-prompt/logic';
import type { LedgerToolKey } from './runtime';

const FEED_TOOLS: ReadonlySet<LedgerToolKey> = new Set<LedgerToolKey>([
  'add_ledger_entry',
  'search_ledger_entries',
  'update_ledger_entry',
]);

const PRESETS: ReadonlySet<string> = new Set<PermissionPreset>([
  'none',
  'read_only',
  'dangerous_all',
  'plan',
]);

export function headlessLedgerToolAllowed(
  preset: string,
  tool: LedgerToolKey | undefined,
): boolean {
  return tool !== undefined && FEED_TOOLS.has(tool) && PRESETS.has(preset);
}

export function ledgerToolApprovalTarget(
  provider: 'claude' | 'codex' | 'opencode',
  key: LedgerToolKey,
): Extract<ApprovalCheck, { kind: 'tool' | 'mcp' }> {
  const tool = CANOPY_INJECTED_TOOL_REGISTRY[key];
  return provider === 'codex'
    ? { kind: 'tool', toolName: tool.codexToolName }
    : { kind: 'mcp', server: BRAND.tools.namespace, tool: tool.displayName };
}
