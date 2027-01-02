import type {
  AgentProviderType,
  ChatModel,
} from '@canopy/desktop-shared/types';
import { resolveAnthropicMockEnvOverride } from '@canopy/execution-engine/node/e2e-mock-env';
import type { AgentProvider } from '@canopy/core-runtime/node/agent/session';
import type { ClaudeCompatibleInvocation } from './claude-session';
import { assertAgentWorkerContext } from '@canopy/desktop-shared/node/lib/agent-worker-context';
import type { WorkerProviderRuntime } from '@canopy/core-runtime/node/agent/providers/shared';

export type ClaudeHarnessProviderType = 'claude' | 'ollama';

export interface ClaudeInvocationRequest {
  readonly providerType: ClaudeHarnessProviderType;
  readonly model: ChatModel | undefined;
  readonly reason: 'session-start' | 'model-change' | 'pipeline';
}

export interface ClaudeWorkerRuntime extends WorkerProviderRuntime {
  readonly harness: 'claude';
  prepareInvocation(
    request: ClaudeInvocationRequest,
  ): Promise<ClaudeCompatibleInvocation>;
}

class DesktopClaudeWorkerRuntime implements ClaudeWorkerRuntime {
  readonly harness = 'claude' as const;

  async providerFor(providerType: AgentProviderType): Promise<AgentProvider> {
    assertAgentWorkerContext('ClaudeWorkerRuntime.providerFor');
    if (providerType === 'ollama') {
      const { OllamaProvider } = await import('./ollama-provider');
      return new OllamaProvider({
        prepareInvocation: (model, reason) =>
          this.prepareInvocation({ providerType: 'ollama', model, reason }),
      });
    }
    const { ClaudeCodeProvider } = await import('./claude-session');
    return new ClaudeCodeProvider({
      prepareInvocation: (model, reason) =>
        this.prepareInvocation({ providerType: 'claude', model, reason }),
    });
  }

  async prepareInvocation({
    providerType,
    model,
    reason,
  }: ClaudeInvocationRequest): Promise<ClaudeCompatibleInvocation> {
    if (providerType === 'ollama') {
      const { resolveClaudeCompatibleInvocation } =
        await import('@canopy/desktop-shared/node/claude/ollama-claude-compatible');
      if (reason === 'pipeline')
        return resolveClaudeCompatibleInvocation(model, {
          providerType: 'ollama',
          ensureRunningReason: 'pipeline',
          assertInstalled: true,
        });
      return resolveClaudeCompatibleInvocation(model, {
        ensureRunningReason: 'chat',
        assertInstalled:
          reason === 'session-start' || reason === 'model-change',
      });
    }
    const envOverride = resolveAnthropicMockEnvOverride();
    return {
      providerType: 'claude',
      ...(model ? { sdkModel: model } : {}),
      ...(envOverride ? { envOverride } : {}),
    };
  }
}

const runtime = new DesktopClaudeWorkerRuntime();

export function getClaudeWorkerRuntime(): ClaudeWorkerRuntime {
  return runtime;
}
