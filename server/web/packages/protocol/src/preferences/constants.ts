import {
  DEFAULT_CLAUDE_MODEL,
  DEFAULT_CODEX_MODEL,
  type ChatModel,
  type ClaudeModel,
  type CodexModel,
} from '../chat-models';
import type { McpHttpAuthHandler } from '../mcp-servers';
import { DEFAULT_SIDEBAR_WIDTH_PX } from '../ui-layout';
import type { ActivationQuietHours, ChatEnrichmentMode } from './types';

export const DEFAULT_LINEAR_CHAT_ENRICHMENT_MODE: ChatEnrichmentMode =
  'replace';
export const DEFAULT_GITHUB_CHAT_ENRICHMENT_MODE: ChatEnrichmentMode = 'hover';
export const DEFAULT_ISSUE_TRACKER_CHAT_ENRICHMENT_MODE: ChatEnrichmentMode =
  'replace';

export const DEFAULT_VOICE_DICTATION_ENABLED = true;
export const VOICE_SPEAKING_SPEED_MIN = 0.75;
export const VOICE_SPEAKING_SPEED_MAX = 2;
export const DEFAULT_VOICE_SPEAKING_SPEED = 1;
export const VOICE_ID_PATTERN = /^[a-z]{2}_[a-z]{1,24}$/;
export const DEFAULT_VOICE_ID = 'af_heart';
export const VOICE_MICROPHONE_ID_MAX_LENGTH = 256;
export const DEFAULT_GLOBAL_FOCUS_SHORTCUT_ENABLED = false;
export const DEFAULT_MAX_ACTIVE_CHAT_TURNS = 10;
export const DEFAULT_CLAUDE_MAX_TURNS = 500;
export const CLAUDE_MAX_TURNS_MIN = 1;
export const CLAUDE_MAX_TURNS_MAX = 9999;

export function normalizeClaudeMaxTurns(value: unknown): number | null {
  if (value === null) return null;
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= CLAUDE_MAX_TURNS_MIN &&
    value <= CLAUDE_MAX_TURNS_MAX
    ? value
    : DEFAULT_CLAUDE_MAX_TURNS;
}
export const DEFAULT_MAX_ACTIVE_PIPELINE_EXECUTIONS = 5;
export const BYTES_PER_GIB = 1024 * 1024 * 1024;
export const DEFAULT_MEMORY_HOLD_ENABLED = true;
export const DEFAULT_MEMORY_DIAGNOSTICS_ENABLED = false;
export const DEFAULT_BYPASS_CODEX_APP_SERVER_IDLE_TIMEOUT_UNDER_CRITICAL_PRESSURE = true;
export const DEFAULT_MEMORY_PRESSURE_WARNING_THRESHOLD_BYTES =
  2 * BYTES_PER_GIB;
export const DEFAULT_MEMORY_PRESSURE_CRITICAL_THRESHOLD_BYTES =
  4 * BYTES_PER_GIB;

export { SIDEBAR_MIN_WIDTH } from '../ui-layout';
export const SIDEBAR_MAX_WIDTH = 480;
export const DEFAULT_SIDEBAR_WIDTH = DEFAULT_SIDEBAR_WIDTH_PX;

export const DEFAULT_ACTIVATION_QUIET_HOURS: ActivationQuietHours = {
  enabled: true,
  startHour: 22,
  endHour: 8,
};

export const DEFAULT_MCP_HTTP_AUTH_HANDLER: McpHttpAuthHandler = 'canopy';

export const DEFAULT_OLLAMA_SERVER_PORT = 11534;

export const DEFAULT_MCP_PROXY_PORT = 37645;

export const DEFAULT_HIDE_ANTHROPIC_NAV = true;

export const DEFAULT_CLAUDE_SESSION_IDLE_TIMEOUT_MINUTES = 10;

export const DEFAULT_CODEX_APP_SERVER_IDLE_TIMEOUT_MINUTES = 10;

export const DEFAULT_MODEL: ClaudeModel = DEFAULT_CLAUDE_MODEL;
export const DEFAULT_CREDITS_CODEX_MODEL: CodexModel = 'gpt-6-luna';
export const DEFAULT_SUMMARY_MODEL: ChatModel = 'gpt-6-luna';
export const DEFAULT_HANDOFF_SUMMARY_MODEL: ChatModel = 'haiku';
export const DEFAULT_SUMMARY_FALLBACK_MODEL: ChatModel = 'sonnet';
export const DEFAULT_LOCAL_MEMORY_MODEL: ChatModel = 'gpt-6.1-sol';
export const DEFAULT_LOCAL_MEMORY_FALLBACK_MODEL: ChatModel =
  DEFAULT_CLAUDE_MODEL;
export const DEFAULT_BRANCH_NAMING_MODEL: ChatModel = 'haiku';
export const DEFAULT_COMMIT_GENERATION_MODEL: ChatModel = 'sonnet';
export const DEFAULT_PR_GENERATION_MODEL: ChatModel = 'sonnet';
export const DEFAULT_PIPELINE_ADVISOR_MODEL: ChatModel = DEFAULT_CODEX_MODEL;

export const DEFAULT_APP_ADVISOR_MODEL: ChatModel = DEFAULT_CODEX_MODEL;
export const DEFAULT_CRON_GENERATION_MODEL: ChatModel = DEFAULT_CODEX_MODEL;
export const DEFAULT_IF_COMMAND_GENERATION_MODEL: ChatModel =
  DEFAULT_CODEX_MODEL;
