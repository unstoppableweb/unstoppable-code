import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeModAdmissionSettings } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { SkippedClaudeMod } from '@canopy/execution-engine/types/claude-mod-admission';
import type { SkippedPickNotice } from '@canopy/protocol/skipped-picks';
import type {
  ApprovalMode,
  ChatModel,
  ChatTabPluginSelections,
  ThinkingLevel,
} from '@canopy/desktop-shared/types';

export interface ClaudeTerminalLaunchConfigInput {
  projectId: string;
  worktreeId: string;
  chatId: string;
  cwd: string;
  runtimeDir: string;
  sessionKey: string;
  authToken: string;
  sdkSessionId: string;
  resumeExistingSession: boolean;
  planMode?: boolean;
  approvalMode?: ApprovalMode;
  permission?: ClaudeTerminalPermission;
  settingSources?: SettingSource[];
  maxTurns?: number;
  model?: ChatModel;
  thinkingLevel?: ThinkingLevel;
  systemPromptAppend?: string;
  initialPrompt?: string;
  pluginSelections?: ChatTabPluginSelections;
  rtkEnabled?: boolean;
  preventClaudeNativeCaffeinate?: boolean;
  canopyMcpServerName?: string;
  mcpServers?: Record<string, unknown>;
  claudeEnvOverride?: Record<string, string>;
  approvalHookEnabled?: boolean;
  writeRuntimeFiles?: (
    files: readonly ClaudeTerminalRuntimeFile[],
  ) => Promise<void>;
  authTokenByReference?: true;
}

export interface ClaudeTerminalRuntimeFile {
  path: string;
  content: string;
  mode: 'private' | 'executable';
}

export interface ClaudeTerminalPermission {
  permissionMode?: 'plan' | 'bypassPermissions' | 'acceptEdits';
  allowDangerouslySkipPermissions?: boolean;
  tools?: string[];
  allowedTools?: string[];
  disallowedTools?: string[];
}

export interface ClaudeTerminalLaunchConfig {
  executable: string;
  args: string[];
  env: Record<string, string>;
  pathPrepend?: string[];
  cwd: string;
  runtimeDir: string;
  settingsPath: string;
  mcpConfigPath: string;
  sessionKey: string;
  authToken: string;
  sdkSessionId: string;
  claudeModAdmission?: {
    settings?: ClaudeModAdmissionSettings;
    skippedMods: readonly SkippedClaudeMod[];
  };
  skippedPicks?: readonly SkippedPickNotice[];
}
