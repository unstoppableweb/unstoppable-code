import { readMcpActivationRecord } from '@canopy/protocol/mcp-servers';
import type { PersistedChatBlock } from '../types';

export function normalizeFingerprintText(value: string): string {
  return value.trim().replace(/\s+/g, ' ');
}

export function blockFingerprint(block: PersistedChatBlock): string {
  switch (block.type) {
    case 'text':
      if (block.providerErrorDetails !== undefined)
        return `provider_error:${JSON.stringify([block.text, block.providerErrorDetails])}`;
      if (block.botDecisionOverride !== undefined)
        return `bot_decision_override:${JSON.stringify([block.botDecisionOverride.toolUseId, block.botDecisionOverride.kind])}`;
      if (block.botModeChange !== undefined)
        return `bot_mode_change:${JSON.stringify([block.botModeChange.sequence, block.botModeChange.mode])}`;
      return `${block.type}:${normalizeFingerprintText(block.text)}`;
    case 'thinking':
      return `${block.type}:${normalizeFingerprintText(block.text)}`;
    case 'file_references':
      return `file_references:${block.references
        .map((reference) => reference.displayPath || reference.absolutePath)
        .join('\n')}`;
    case 'tool_use':
      return `tool_use:${block.toolName}:${block.input}`;
    case 'tool_result':
      return `tool_result:${block.toolUseId}:${block.toolName}:${block.output}:${String(block.isError)}${block.interruption ? `:interrupted:${block.interruption.reason}:${block.interruption.at}` : ''}`;
    case 'compaction_info':
      return `compaction_info:${block.sourceEventId ?? ''}:${block.sessionId ?? ''}:${normalizeFingerprintText(block.summary ?? block.reason ?? '')}`;
    case 'mcp_activation': {
      const record = readMcpActivationRecord(block.record);
      if (!record) break;
      return `mcp_activation:${record.activationId}:${record.attemptId}:${record.desiredGeneration}:${record.phase}:${record.admission}:${record.failureCode ?? ''}`;
    }
    case 'claude_terminal_sync_warning':
      return `claude_terminal_sync_warning:${String(block.timestamp)}:${normalizeFingerprintText(block.message ?? '')}`;
    case 'session_restart_info':
      return `session_restart_info:${String(block.timestamp)}:${block.provider ?? ''}`;
    case 'account_proxy_switch':
      return `account_proxy_switch:${block.sourceEventId ?? String(block.timestamp)}:${normalizeFingerprintText(block.account)}`;
    case 'claude_mods_skipped':
      return `claude_mods_skipped:${block.sourceEventId ?? String(block.timestamp)}:${block.mods.map((mod) => `${mod.pluginId}\u0000${mod.reason}`).join('\n')}`;
    case 'turn_timer':
      return `turn_timer:${String(block.startedAt)}:${String(block.pausedAt)}:${String(block.resumedAt)}:${String(block.accumulatedPausedDurationMs)}:${String(block.completedAt)}`;
    case 'hook_info':
      return `hook_info:${block.triggerName}:${String(block.timestamp)}`;
    case 'automation_info':
      return `automation_info:${block.activityName ?? ''}:${String(block.timestamp)}`;
    case 'voice_turn':
      return `voice_turn:${block.speaker}:${block.sessionId}:${String(block.timestamp)}:${normalizeFingerprintText(block.text)}`;
    case 'rebase_resolution_info':
      return `rebase_resolution_info:${block.kind}:${block.repoName}:${block.branchName}`;
    case 'builtin_gh_chat_info':
      return `builtin_gh_chat_info:${block.kind}:${block.repoName ?? ''}:${block.branchName ?? ''}`;
    case 'pending_setup_info':
      return `pending_setup_info:${String(block.timestamp)}`;
    case 'approval_safety_denied_info':
      return `approval_safety_denied_info:${block.receiptId}`;
    case 'approval_resolution_info':
      return `approval_resolution_info:${block.resolvedBy}:${block.mode}:${block.previousMode ?? ''}:${String(block.timestamp)}:${block.titles.join('\u0000')}`;
    case 'revert_info':
      return `revert_info:${block.revertedFromMessageId}:${String(block.revertedFromTimestamp)}`;
  }
  try {
    return JSON.stringify(block);
  } catch {
    return `unserializable_block:${String(block.type)}`;
  }
}

export const LAYOUT_BLOCK_TYPES: ReadonlySet<string> = new Set<string>([
  'mcp_activation',
  'turn_timer',
  'hook_info',
  'automation_info',
  'voice_turn',
  'claude_terminal_sync_warning',
  'session_restart_info',
  'account_proxy_switch',
  'claude_mods_skipped',
  'rebase_resolution_info',
  'builtin_gh_chat_info',
  'pending_setup_info',
  'approval_resolution_info',
  'approval_safety_denied_info',
  'revert_info',
]);
