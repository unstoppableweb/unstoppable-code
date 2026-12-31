import {
  query as claudeQuery,
  type SettingSource,
} from '@anthropic-ai/claude-agent-sdk';
import { claudeNativeMemoryOptions } from '@canopy/execution-engine/node/lib/native-memory';

/*
 * CAN-9912: worker-plane leaf module for Claude SDK environment discovery on
 * core-daemon. Keeps `@anthropic-ai/claude-agent-sdk` and its native-memory
 * launch options out of the core-plane import graph, mirroring
 * `agent-claude-turn-harness.ts`.
 */

export type ClaudeDiscoveryQueryFn = typeof claudeQuery;
export type ClaudeDiscoverySettingSource = SettingSource;

export function getClaudeNativeMemoryOptions(
  localMemoryEnabled: boolean,
): ReturnType<typeof claudeNativeMemoryOptions> {
  return claudeNativeMemoryOptions(localMemoryEnabled);
}

export interface ClaudeDiscoveryQueryStartInput {
  readonly cwd: string;
  readonly abortController: AbortController;
  readonly claudeBinaryPath: string;
  readonly ripgrepBinaryPath: string;
  readonly env: Record<string, string | undefined>;
  readonly settingSources: ClaudeDiscoverySettingSource[];
  readonly strictEmptyMcpConfig: boolean;
  readonly plugins: { type: 'local'; path: string }[];
  readonly localMemoryEnabled: boolean;
  readonly admissionSettings?: Record<string, unknown>;
  readonly onStderr: (data: string) => void;
  readonly queryOverride?: ClaudeDiscoveryQueryFn;
}

export function startClaudeDiscoveryQuery(
  input: ClaudeDiscoveryQueryStartInput,
): ReturnType<ClaudeDiscoveryQueryFn> {
  const runQuery = input.queryOverride ?? claudeQuery;
  const emptyPromptInput = (async function* (): AsyncGenerator<never> {})();
  const nativeMemoryOptions = claudeNativeMemoryOptions(
    input.localMemoryEnabled,
  );
  return runQuery({
    prompt: emptyPromptInput,
    options: {
      cwd: input.cwd,
      abortController: input.abortController,
      pathToClaudeCodeExecutable: input.claudeBinaryPath,
      env: input.env,
      permissionMode: 'bypassPermissions',
      allowDangerouslySkipPermissions: true,
      settingSources: input.settingSources,
      ...(input.strictEmptyMcpConfig
        ? { strictMcpConfig: true, mcpServers: {} }
        : {}),
      sandbox: {
        ripgrep: {
          command: input.ripgrepBinaryPath,
        },
      },
      ...(input.plugins.length > 0 ? { plugins: input.plugins } : {}),
      ...nativeMemoryOptions,
      ...(input.admissionSettings ? { settings: input.admissionSettings } : {}),
      stderr: input.onStderr,
    },
  });
}
