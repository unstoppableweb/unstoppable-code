import type {
  AgentProvider,
  AgentSession,
  AgentSessionOptions,
} from '@canopy/core-runtime/node/agent/session';
import {
  isOllamaModel,
  stripOllamaModelPrefix,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import { isOllamaSupportedOnPlatform } from '@canopy/desktop-shared/platform-capabilities';
import {
  ClaudeCodeProvider,
  type ClaudeCodeProviderOptions,
  type ClaudeCompatibleInvocation,
} from './claude-session';
import { resolveClaudeCompatibleInvocation } from '@canopy/desktop-shared/node/claude/ollama-claude-compatible';
import { claudeRuntimeHostPort } from '@canopy/core-runtime/node/agent/providers/claude';
import type { AgentInterfacePort } from './session-host';

export class OllamaProvider implements AgentProvider {
  private readonly delegate: ClaudeCodeProvider;

  constructor(options?: {
    prepareInvocation?: ClaudeCodeProviderOptions['prepareInvocation'];
  }) {
    this.delegate = new ClaudeCodeProvider({
      providerType: 'ollama',
      prepareInvocation:
        options?.prepareInvocation ??
        ((
          model: ChatModel | undefined,
          reason: 'session-start' | 'model-change',
        ): Promise<ClaudeCompatibleInvocation> =>
          resolveClaudeCompatibleInvocation(model, {
            ensureRunningReason: 'chat',
            assertInstalled:
              reason === 'session-start' || reason === 'model-change',
          })),
    });
  }

  createSession(
    opts: AgentSessionOptions,
    onEvent: (data: unknown) => void | Promise<void>,
    interfacePort: AgentInterfacePort,
  ): AgentSession {
    if (!isOllamaSupportedOnPlatform()) {
      throw new Error(
        claudeRuntimeHostPort().ollama.unsupportedPlatformMessage,
      );
    }

    if (
      !isOllamaModel(opts.model) ||
      !stripOllamaModelPrefix(opts.model).trim()
    ) {
      throw new Error('OllamaProvider requires an Ollama model ID');
    }

    return this.delegate.createSession(
      {
        ...opts,
        providerType: 'ollama',
      },
      onEvent,
      interfacePort,
    );
  }
}
