// The Claude terminal launch config contract: what a host's launch builder
// takes and returns (CAN-9909 U0).
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import type { ClaudeModAdmissionSettings } from '@canopy/execution-engine/node/plugins/claude-mod-admission';
import type { SkippedClaudeMod } from '@canopy/execution-engine/types/claude-mod-admission';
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
  /** Install the Canopy approval callback only when the caller owns a session. */
  approvalHookEnabled?: boolean;
  /**
   * Writes the runtime files where the host does not own `runtimeDir`
   * (CAN-9909 W-a1': a Claude worker's folder is core-daemon's). The builder
   * then neither creates the folder nor writes into it; it hands every file
   * here in one call. Unset, it writes them itself.
   */
  writeRuntimeFiles?: (
    files: readonly ClaudeTerminalRuntimeFile[],
  ) => Promise<void>; /**
   * CAN-9905: the route token stays out of the staged files and the returned
   * env; the MCP entry reads it from the token env var, which core-daemon adds
   * to the CLI's environment when it starts the terminal.
   */
  authTokenByReference?: true;
}

/** One launch file, named relative to the runtime folder with `/`. */
export interface ClaudeTerminalRuntimeFile {
  path: string;
  content: string;
  /** `private` is owner read/write; `executable` adds owner execute (POSIX). */
  mode: 'private' | 'executable';
}

export interface ClaudeTerminalPermission {
  permissionMode?: 'plan' | 'bypassPermissions' | 'acceptEdits';
  allowDangerouslySkipPermissions?: boolean;
  /**
   * Built-in tools available for the session (CLI `--tools`). Enforces
   * read-only by construction (omit Edit/Write/Bash) so it composes with
   * `bypassPermissions`. `[]` disables all built-ins; undefined exposes the
   * full set.
   */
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
}
