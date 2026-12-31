import type { CoreAgentClaudeWorkerRuntimeFile } from '@canopy/protocol/canopy-core';

/*
 * The portable Claude launch contract (CAN-9909 B3a): data-only inputs, host
 * ports and outputs of the Claude terminal/worker launch builder. Nothing here
 * imports Electron, the brand package or a provider SDK; a host binds them.
 */

/** The launch host's platform, passed in: the builder never reads its own. */
export type ClaudeLaunchPlatform = 'darwin' | 'linux' | 'win32';

/** Claude's settings sources (the SDK's `SettingSource`). */
export type ClaudeLaunchSettingSource = 'user' | 'project' | 'local';

/** Branded names the launch uses; core-runtime cannot import the brand. */
export interface ClaudeLaunchBrand {
  /** Prefix of the staged file names, e.g. `canopy`. */
  readonly internalName: string;
  /** Product name in user-facing warnings. */
  readonly displayName: string;
  /** The env var an interactive terminal's hook reads its token from. */
  readonly integrationTokenEnvVar: string;
  /** The branded env name for a suffix, e.g. `CANOPY_PROJECT_ID`. */
  envName(suffix: string): string;
  /** Every branded spelling of a suffix's env name. */
  envCandidates(suffix: string): readonly string[];
}

/** The bundled executables the staged files name. */
export interface ClaudeLaunchStagingBinaries {
  readonly ripgrepBinaryPath: string;
  /** The trusted private Node runtime the hook stubs run on. */
  readonly nodeExecutablePath: string;
}

/** The bundled executables the launch command and env name. */
export interface ClaudeLaunchRuntimeBinaries {
  readonly claudeBinaryPath: string;
  readonly rtkBinaryPath: string;
  /**
   * Env RTK reads for its managed database and tee folder. A daemon worker
   * takes only `RTK_TELEMETRY_DISABLED`, `RTK_DB_PATH` and `RTK_TEE_DIR`.
   */
  readonly rtkManagedEnv: Readonly<Record<string, string>>;
  /**
   * Windows only: the Git Bash `bash.exe` Claude's Bash tool runs, as the
   * host resolved it (`CLAUDE_CODE_GIT_BASH_PATH`).
   */
  readonly gitBashPath?: string;
}

export type ClaudeLaunchBinaries = ClaudeLaunchStagingBinaries &
  ClaudeLaunchRuntimeBinaries;

/** The launch's loopback MCP and hook endpoints (one bearer token for both). */
export interface ClaudeLaunchEndpoint {
  readonly mcpUrl: string;
  readonly hookUrl: string;
}

/**
 * Where the hook callback reads its bearer token: `env` sets it in the Claude
 * process's env; `mcp-config-file` keeps it only in the 0600 MCP config.
 */
export type ClaudeHookTokenTransport = 'env' | 'mcp-config-file';

export interface ClaudeLaunchPermission {
  readonly permissionMode?: 'plan' | 'bypassPermissions' | 'acceptEdits';
  readonly allowDangerouslySkipPermissions?: boolean;
  /**
   * Built-in tools available for the session (CLI `--tools`). `[]` disables
   * all built-ins; undefined exposes the full set.
   */
  readonly tools?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly disallowedTools?: readonly string[];
}

/** Thinking flags already clamped for the model by the host. */
export interface ClaudeLaunchThinking {
  readonly effort?: string;
  /** The Ultra tier's settings flag. */
  readonly ultracode?: boolean;
}

/** What a staged file is, so a host that writes it can pick its file mode. */
export type ClaudeLaunchFileRole =
  | 'hook-callback-script'
  | 'hook-callback-stub'
  | 'rtk-hook-script'
  | 'rtk-hook-stub'
  | 'caffeinate-shim'
  | 'settings'
  | 'mcp-config'
  | 'runtime'
  | 'env';

/** One launch file, relative to the runtime folder; `mcp-config` holds the token. */
export interface StagedClaudeLaunchFile extends CoreAgentClaudeWorkerRuntimeFile {
  readonly role: ClaudeLaunchFileRole;
}

/** A data-only stdio MCP server entry. */
export interface ClaudeLaunchMcpStdioEntry {
  readonly type?: 'stdio';
  readonly command: string;
  readonly args?: readonly string[];
  readonly env?: Readonly<Record<string, string>>;
}

/** A data-only remote MCP server entry. */
export interface ClaudeLaunchMcpRemoteEntry {
  readonly type: 'http' | 'sse';
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** A data-only MCP server entry. */
export type ClaudeLaunchMcpServerEntry =
  | ClaudeLaunchMcpStdioEntry
  | ClaudeLaunchMcpRemoteEntry;

/** The input of the L5 plugin port: who launches, where, on what. */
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

/**
 * Resolves a daemon Claude worker's plugins (owned by the plugins lane, B3b).
 * Data in, data out; a refusal launches the worker with no plugins.
 */
export interface ClaudeWorkerPluginPort {
  resolveWorkerPlugins(
    request: ClaudeWorkerPluginRequest,
  ): Promise<ClaudeWorkerPluginResolution>;
}

export type ClaudeWorkerLaunchRefusalCode =
  /** The organization model policy blocks the launch's model. */
  | 'model_blocked'
  /** A plugin MCP entry names a reserved or already-taken server key. */
  | 'plugin_mcp_reserved'
  /** The plugin port answered plugin folders, which B3a cannot admit safely. */
  | 'plugin_dirs_unsupported'
  /** The launch reads ambient Claude settings sources, which can enable plugins. */
  | 'setting_sources_unsupported'
  /** The B1 route's authorization is not a bearer token. */
  | 'endpoint_authorization_invalid'
  /**
   * A typed launch option or listed env value is malformed: a flag-shaped
   * (leading `-`) or control-bearing value, a value outside its schema, or a
   * Windows env name given twice with different values.
   */
  | 'invalid_option_value';

/** A launch refused before anything was staged; the message is fixed text. */
export class ClaudeWorkerLaunchRefusedError extends Error {
  constructor(
    readonly code: ClaudeWorkerLaunchRefusalCode,
    message: string,
  ) {
    super(message);
    this.name = 'ClaudeWorkerLaunchRefusedError';
  }
}
