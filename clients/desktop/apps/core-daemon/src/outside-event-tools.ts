import {
  BOT_MODE_MATRIX,
  classifyBotNativeTool,
  isMailTurnNativeRead,
} from '@canopy/core-runtime/node/bots/tool-mode';
import { claudeInjectedToolKey } from './agent-claude-worker-approvals';
import type { DaemonTurnToolKey } from './chat-turn-instructions';
import { BOT_DAEMON_TOOL_RULES } from '@canopy/protocol/bots/daemon-bot-tools';
import { WORKER_AGENT_APP_TOOLS } from '@canopy/protocol/canopy-core';

export const DAEMON_OUTSIDE_EVENT_READS_ONLY =
  "The Bots that started this work couldn't be read, so only reads are allowed now. The call didn't run. To allow it, the person can switch this chat to Full access, which lifts every limit in this chat.";

const OTHER_READS: readonly DaemonTurnToolKey[] = [
  'get_git_preferences',
  'search_chats',
  'read_chat_excerpt',
  'show_visual',
  'preview_visual',
  'get_code_graph_context',
  'query_code_graph',
  'search_code_graph',
  'explain_code_symbol',
  'get_impact_radius',
  'detect_changed_symbols',
  'compare_change_impact',
  'get_review_context',
];

const PASSED: ReadonlySet<string> = new Set([
  ...OTHER_READS,
  ...WORKER_AGENT_APP_TOOLS,
  ...Object.entries(BOT_DAEMON_TOOL_RULES)
    .filter(([, { actionClass }]) => actionClass === 'read')
    .map(([key]) => key),
]);

export async function outsideEventToolRefusal(
  toolName: string,
  toolInput: unknown,
): Promise<string | null> {
  const own = claudeInjectedToolKey(toolName);
  if (own !== undefined)
    return PASSED.has(own) ? null : DAEMON_OUTSIDE_EVENT_READS_ONLY;
  const action = await classifyBotNativeTool(toolName, toolInput, undefined);
  return BOT_MODE_MATRIX[action]['read-only'] === 'allowed' &&
    isMailTurnNativeRead(toolName, toolInput)
    ? null
    : DAEMON_OUTSIDE_EVENT_READS_ONLY;
}
