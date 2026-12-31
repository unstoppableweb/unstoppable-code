/*
 * Claude runtime port shapes (CAN-9909, Lane 3 PR 4a). Type-only: this module
 * holds no implementation, so Electron main may import its types.
 *
 * The shapes name Claude SDK, execution-engine and protocol types that
 * core-runtime may not import. They bind to core-runtime's slots in
 * `@canopy/core-runtime/node/agent/providers/claude` through
 * `ClaudeRuntimePortRegistry`, the way `AgentSessionHostExtensionRegistry`
 * binds the session host's types.
 */
import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import type { PreferencesAuthorityRead } from '@canopy/core-runtime/node/preferences';
import type { CoreFeatureFlagKey } from '@canopy/protocol/feature-flags';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { readClaudeDeliveryHistory } from './claude-delivery-history';
import type { runClaudeModSurfaceCommand } from './claude-mod-surface-bridge';
import type { requestBackgroundSnapshot } from './claude-turn-lifecycle';
import type {
  captureClaudeStopFence,
  getContextUsageForClaudeSession,
  interruptClaudeSessionForStop,
  isClaudeStopFenceCurrent,
  stopNativeSubagentForClaudeSession,
  stopTaskForClaudeSession,
} from './claude-session';
import type { getClaudeWorkerRuntime } from './claude-worker-runtime';
import type { ClaudeSessionHostPort } from './session-host-port';

/** The Ollama server the host runs, as Claude-compatible invocations use it. */
export interface ClaudeHostOllamaService {
  ensureServerRunning(
    reason: 'chat' | 'helper' | 'pipeline' | 'settings-refresh' | 'pull',
  ): Promise<unknown>;
  assertAnthropicCompatibleApi(): Promise<void>;
  assertInstalled(modelId: string): Promise<void>;
  getState(): Promise<{ readonly port: number }>;
}

/**
 * What the Claude runtime and the shared Claude launch helpers ask of the
 * process that hosts them. Electron main answers from its own services
 * (`agent-host-adapters/desktop-claude-runtime-host.ts`).
 */
export interface ClaudeRuntimeHostPort {
  /** The host's client feature flag value. */
  isFeatureFlagEnabled(key: CoreFeatureFlagKey): boolean;
  /** The host's process warning log. */
  logWarn(message: string, context?: unknown): void;

  /** The host's data folder. */
  getDataDir(): string;
  /** A fresh read of the preferences file and its authority. */
  readPreferencesFileDetailed(): Promise<
    PreferencesAuthorityRead<PreferencesData>
  >;

  /** Plugin ids Claude's own settings enable at `cwd`. */
  resolveAmbientClaudePluginIds(options: {
    readonly home: string;
    readonly cwd: string;
    readonly configDir?: string;
    readonly settingSources?: readonly SettingSource[];
  }): Promise<string[]>;
  /** Claude's layered enabled plugins and their install paths; null if unreadable. */
  readClaudeEnabledPlugins(
    claudeConfigDir: string,
    projectPath?: string,
    settingSources?: readonly SettingSource[],
  ): Map<string, string> | null;
  reportPluginLaunchFailure(
    error: unknown,
    source: 'plugin.claude_projection' | 'plugin.mcp_server_read',
  ): void;

  /** Claude Code's projects folder for a config folder. */
  getClaudeCodeProjectsDir(configDir?: string, cwd?: string): string;
  claudeProjectDirCandidates(
    cwd: string,
    platform?: NodeJS.Platform | null,
  ): Promise<string[]>;
  findClaudeCodeSessionTranscriptCandidates(
    sdkSessionId: string,
    cwd: string,
    configDir?: string,
  ): Promise<{ paths: string[]; scanExhausted: boolean }>;

  /** What the Claude session asks of its host (`./session-host-port`). */
  readonly session: ClaudeSessionHostPort;

  readonly ollama: {
    /** Why Ollama cannot run on this platform. */
    readonly unsupportedPlatformMessage: string;
    service(): ClaudeHostOllamaService;
    /** The Claude SDK environment that points it at the local Ollama server. */
    buildClaudeCompatibleEnv(port: number): Record<string, string>;
  };
}

/**
 * What the host process asks of the Claude runtime without importing its
 * implementation (`createClaudeRuntime` in `./runtime`).
 */
export interface ClaudeRuntimePort {
  readonly readClaudeDeliveryHistory: typeof readClaudeDeliveryHistory;
  readonly requestBackgroundSnapshot: typeof requestBackgroundSnapshot;
  readonly runClaudeModSurfaceCommand: typeof runClaudeModSurfaceCommand;
  /** The worker-owned Claude harness runtime (Claude, and Ollama over it). */
  readonly getClaudeWorkerRuntime: typeof getClaudeWorkerRuntime;
  /** Stop fences for an in-flight Claude turn. */
  readonly captureClaudeStopFence: typeof captureClaudeStopFence;
  readonly isClaudeStopFenceCurrent: typeof isClaudeStopFenceCurrent;
  readonly interruptClaudeSessionForStop: typeof interruptClaudeSessionForStop;
  /** Per-session reads and stops on a live Claude session. */
  readonly getContextUsageForClaudeSession: typeof getContextUsageForClaudeSession;
  readonly stopTaskForClaudeSession: typeof stopTaskForClaudeSession;
  readonly stopNativeSubagentForClaudeSession: typeof stopNativeSubagentForClaudeSession;
}

declare module '@canopy/core-runtime/node/agent/providers/claude' {
  interface ClaudeRuntimePortRegistry {
    host: ClaudeRuntimeHostPort;
    runtime: ClaudeRuntimePort;
  }
}
