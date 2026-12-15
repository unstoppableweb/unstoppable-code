import type { DeferredToolsReloadScopeKey } from '@canopy/desktop-shared/types';
import type { CopilotRecipientHandle } from '@canopy/desktop-shared/node/copilot/recipient-handle';
import type { AgentProvider } from '@canopy/core-runtime/node/agent/session';
import {
  copilotHostPort,
  type CopilotSessionRuntimeOptions,
  type CopilotWorkerRuntime,
} from '@canopy/core-runtime/node/agent/providers/copilot';

export type { CopilotSessionRuntimeOptions, CopilotWorkerRuntime };

const runtime: CopilotWorkerRuntime = {
  harness: 'copilot',
  async providerFor(): Promise<AgentProvider> {
    copilotHostPort().workerContext.assertAgentWorkerContext(
      'CopilotWorkerRuntime.providerFor',
    );
    const { CopilotProvider } = await import('./copilot-session');
    return new CopilotProvider();
  },
  openSessionRuntime(
    entry: string,
    options: CopilotSessionRuntimeOptions,
  ): Promise<CopilotRecipientHandle> {
    const host = copilotHostPort();
    const context = host.workerContext.assertAgentWorkerContext(entry);
    return host.connection.openManagedCopilotRuntime({
      ...options,
      purpose: 'session',
      owner: { kind: context.kind, id: context.runId },
    });
  },
  acknowledgeToolResult(
    scope: DeferredToolsReloadScopeKey,
    toolUseId: string,
  ): boolean {
    return copilotHostPort().approvals.deferredToolsReloadCoordinator.markToolResultDelivered(
      scope,
      toolUseId,
    );
  },
};

export function getCopilotWorkerRuntime(): CopilotWorkerRuntime {
  return runtime;
}
