import type { CoreAgentClaudeWorkerRuntimeFile } from '@canopy/protocol/canopy-core';

export type ClaudeLaunchPlatform = 'darwin' | 'linux' | 'win32';

export type ClaudeLaunchSettingSource = 'user' | 'project' | 'local';

export interface ClaudeLaunchBrand {
  readonly internalName: string;
  readonly displayName: string;
  readonly integrationTokenEnvVar: string;
  envName(suffix: string): string;
  envCandidates(suffix: string): readonly string[];
}

export interface ClaudeLaunchStagingBinaries {
  readonly ripgrepBinaryPath: string;
  readonly nodeExecutablePath: string;
}

export interface ClaudeLaunchRuntimeBinaries {
  readonly claudeBinaryPath: string;
  readonly rtkBinaryPath: string;
  readonly rtkManagedEnv: Readonly<Record<string, string>>;
  readonly gitBashPath?: string;
}

export type ClaudeLaunchBinaries = ClaudeLaunchStagingBinaries &
  ClaudeLaunchRuntimeBinaries;

export interface ClaudeLaunchEndpoint {
  readonly mcpUrl: string;
  readonly hookUrl: string;
}

export type ClaudeHookTokenTransport = 'env' | 'mcp-config-file';

export interface ClaudeLaunchPermission {
  readonly permissionMode?: 'plan' | 'bypassPermissions' | 'acceptEdits';
  readonly allowDangerouslySkipPermissions?: boolean;
  readonly tools?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
}

export interface ClaudeLaunchThinking {
  readonly effort?: string;
  readonly ultracode?: boolean;
}

export type ClaudeLaunchFileRole =
  | 'hook-callback-script'
  | 'hook-callback-stub'
  | 'rtk-hook-script'
  | 'rtk-hook-stub'
  | 'mcp-headers-helper-script'
  | 'mcp-headers-helper-stub'
  | 'caffeinate-shim'
  | 'settings'
  | 'mcp-config'
  | 'runtime'
  | 'env';

export interface StagedClaudeLaunchFile extends CoreAgentClaudeWorkerRuntimeFile {
  readonly role: ClaudeLaunchFileRole;
}

export interface ClaudeLaunchMcpStdioEntry {
  readonly type?: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

export interface ClaudeLaunchMcpRemoteEntry {
  readonly type: 'http' | 'sse';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type ClaudeLaunchMcpServerEntry =
  | ClaudeLaunchMcpStdioEntry
  | ClaudeLaunchMcpRemoteEntry;

export interface ClaudeWorkerPluginRequest {
  readonly sessionId: string;
  readonly workspacePath: string;
  readonly harness: 'claude';
  readonly platform: ClaudeLaunchPlatform;
}

export type ClaudeWorkerPluginResolution =
  | {
      readonly ok: true;
      readonly pluginDirs: readonly string[];
      readonly mcpServers: Readonly<Record<string, ClaudeLaunchMcpServerEntry>>;
    }
  | { readonly ok: false; readonly reason: string };

export interface ClaudeWorkerPluginPort {
  resolveWorkerPlugins(
    request: ClaudeWorkerPluginRequest,
  ): Promise<ClaudeWorkerPluginResolution>;
}

export type ClaudeWorkerLaunchRefusalCode =
  | 'model_blocked'
  | 'plugin_mcp_reserved'
  | 'plugin_dirs_unsupported'
  | 'setting_sources_unsupported'
  | 'endpoint_authorization_invalid'
  | 'invalid_option_value';

export class ClaudeWorkerLaunchRefusedError extends Error {
  constructor(
    readonly code: ClaudeWorkerLaunchRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'ClaudeWorkerLaunchRefusedError';
  }
}
