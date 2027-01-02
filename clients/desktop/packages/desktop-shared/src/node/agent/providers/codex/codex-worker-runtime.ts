import type { CodexRuntimeService } from '@canopy/execution-engine/node/codex-runtime';
import {
  createCodexRuntimeService,
  resetCanonicalCodexHomeForTests,
} from '@canopy/execution-engine/node/codex-runtime';
import {
  type AgentProviderType,
  type ChatIngestionLagEventData,
  type ChatModel,
} from '@canopy/desktop-shared/types';
import {
  CodexRuntimeOutsideWorkerError,
  codexProviderHostPort,
  type CodexCompatibleInvocation,
  type CodexWorkerRunEntry,
  type CodexWorkerRuntime,
} from '@canopy/core-runtime/node/agent/providers/codex';
import type {
  AgentProvider,
  AgentSessionHostInterfacePort,
} from '@canopy/core-runtime/node/agent/session';
import { getDesktopCodexCapabilityStore } from './capability-store';
import { resolveDesktopCodexMcpLauncher } from './mcp-launcher-command';

export { CodexRuntimeOutsideWorkerError };
export type { CodexWorkerRunEntry, CodexWorkerRuntime };

let runtimeService: CodexRuntimeService | null = null;
let shutdownPromise: Promise<void> | null = null;
const replacementListeners = new Set<() => void>();

export function onCodexWorkerRuntimeReplaced(listener: () => void): () => void {
  replacementListeners.add(listener);
  return (): void => {
    replacementListeners.delete(listener);
  };
}

function notifyRuntimeReplaced(): void {
  for (const listener of Array.from(replacementListeners)) {
    try {
      listener();
    } catch {}
  }
}

export function acquireCodexWorkerRuntime(): CodexRuntimeService {
  if (!runtimeService) {
    codexProviderHostPort().ensureRuntimeHostHooksConfigured();
    runtimeService = createCodexRuntimeService({
      capabilityStore: getDesktopCodexCapabilityStore(),
      mcpLauncher: resolveDesktopCodexMcpLauncher(),
    });
    shutdownPromise = null;
  }
  return runtimeService;
}

export function shutdownCodexWorkerRuntime(): Promise<void> {
  if (shutdownPromise) {
    return shutdownPromise;
  }
  const service = runtimeService;
  runtimeService = null;
  shutdownPromise = service?.shutdown() ?? Promise.resolve();
  if (service) notifyRuntimeReplaced();
  return shutdownPromise;
}

export async function resetCodexWorkerRuntimeForTests(): Promise<void> {
  await shutdownCodexWorkerRuntime();
  resetCanonicalCodexHomeForTests();
  shutdownPromise = null;
}

export function codexRuntimeForWorkerRun(
  entry: CodexWorkerRunEntry,
): CodexRuntimeService {
  if (!codexProviderHostPort().workerContext.hasWorkerContext())
    throw new CodexRuntimeOutsideWorkerError(entry);
  return acquireCodexWorkerRuntime();
}

class DesktopCodexWorkerRuntime implements CodexWorkerRuntime {
  readonly harness = 'codex' as const;

  async providerFor(
    providerType: AgentProviderType,
    interfacePort: AgentSessionHostInterfacePort,
  ): Promise<AgentProvider> {
    codexProviderHostPort().workerContext.assertAgentWorkerContext(
      'CodexWorkerRuntime.providerFor',
    );
    const { CodexProvider } = await import('./codex-session');
    const emitIngestionLag = (
      target: { projectId: string; worktreeId: string; chatId: string },
      data: ChatIngestionLagEventData,
    ): void => {
      interfacePort.publishIngestionLag(target, data);
    };
    if (providerType === 'ollama') {
      return new CodexProvider({
        providerType: 'ollama',
        emitIngestionLag,
        prepareInvocation: async (
          model: ChatModel | undefined,
        ): Promise<CodexCompatibleInvocation> => {
          const invocation =
            await codexProviderHostPort().ollama.resolveCodexCompatibleOllamaInvocation(
              model,
              {
                ensureRunningReason: 'chat',
                assertInstalled: true,
              },
            );
          return {
            runtimeModel: invocation.runtimeModel,
            envOverride: invocation.envOverride ?? {},
            codexConfig: invocation.codexConfig ?? {},
          };
        },
      });
    }
    return new CodexProvider({ emitIngestionLag });
  }
}

const codexWorkerRuntime = new DesktopCodexWorkerRuntime();

export function getCodexWorkerRuntime(): CodexWorkerRuntime {
  return codexWorkerRuntime;
}
