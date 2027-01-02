import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import type { PreferencesAuthorityRead } from '@canopy/core-runtime/node/preferences';
import type { CoreFeatureFlagKey } from '@canopy/protocol/feature-flags';
import type { PreferencesData } from '@canopy/protocol/preferences';
import type { readClaudeDeliveryHistory } from './claude-delivery-history';
import type {
  ClaudeModSurfaceChat,
  runClaudeModSurfaceCommand,
} from './claude-mod-surface-bridge';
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

export interface ClaudeHostOllamaService {
  ensureServerRunning(
    reason: 'chat' | 'helper' | 'pipeline' | 'settings-refresh' | 'pull',
  ): Promise<unknown>;
  assertAnthropicCompatibleApi(): Promise<void>;
  assertInstalled(modelId: string): Promise<void>;
  getState(): Promise<{ readonly port: number }>;
}

export interface ClaudeRuntimeHostPort {
  isFeatureFlagEnabled(key: CoreFeatureFlagKey): boolean;
  logWarn(message: string, context?: unknown): void;

  getDataDir(): string;
  readPreferencesFileDetailed(): Promise<
    PreferencesAuthorityRead<PreferencesData>
  >;

  resolveAmbientClaudePluginIds(options: {
    readonly home: string;
    readonly cwd: string;
    readonly configDir?: string;
    readonly settingSources?: readonly SettingSource[];
  }): Promise<string[]>;
  readClaudeEnabledPlugins(
    claudeConfigDir: string,
    projectPath?: string,
    settingSources?: readonly SettingSource[],
  ): Promise<Map<string, string> | null>;
  reportPluginLaunchFailure(
    error: unknown,
    source: 'plugin.claude_projection' | 'plugin.mcp_server_read',
  ): void;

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

  readonly session: ClaudeSessionHostPort;

  readonly ollama: {
    readonly unsupportedPlatformMessage: string;
    service(): ClaudeHostOllamaService;
    buildClaudeCompatibleEnv(port: number): Record<string, string>;
  };
}

export interface ClaudeRuntimePort {
  readonly readClaudeDeliveryHistory: typeof readClaudeDeliveryHistory;
  readonly requestBackgroundSnapshot: typeof requestBackgroundSnapshot;
  readonly claudeModSurfaceSession: (
    chat: ClaudeModSurfaceChat,
  ) => { readonly lastUserMessageId: string | undefined } | undefined;
  readonly runClaudeModSurfaceCommand: typeof runClaudeModSurfaceCommand;
  readonly getClaudeWorkerRuntime: typeof getClaudeWorkerRuntime;
  readonly captureClaudeStopFence: typeof captureClaudeStopFence;
  readonly isClaudeStopFenceCurrent: typeof isClaudeStopFenceCurrent;
  readonly interruptClaudeSessionForStop: typeof interruptClaudeSessionForStop;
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
