import { randomUUID } from 'node:crypto';
import type { AgentProvider } from '@canopy/core-runtime/node/agent/session';
import type {
  ProviderProcessRequest,
  ProviderProcessSpawner,
} from '@canopy/desktop-shared/node/provider-process/spawn';
import {
  OpenCodeProcessOutsideRunError,
  openCodeHostPort,
  type OpenCodeExecutionRuntimeHandle,
  type OpenCodeExecutionRuntimeInput,
  type OpenCodeWorkerRunEntry,
  type OpenCodeWorkerRuntime,
} from '@canopy/core-runtime/node/agent/providers/opencode';

export {
  OpenCodeProcessOutsideRunError,
  type OpenCodeExecutionRuntimeHandle,
  type OpenCodeExecutionRuntimeInput,
  type OpenCodeWorkerRunEntry,
  type OpenCodeWorkerRuntime,
};

export type OpenCodeProcessOwner = ProviderProcessRequest['owner'];

async function providerFor(): Promise<AgentProvider> {
  openCodeHostPort().workerContext.assertAgentWorkerContext(
    'OpenCodeWorkerRuntime.providerFor',
  );
  const { OpenCodeProvider } = await import('./opencode-session');
  return new OpenCodeProvider();
}

const runtime: OpenCodeWorkerRuntime = { harness: 'opencode', providerFor };

export function getOpenCodeWorkerRuntime(): OpenCodeWorkerRuntime {
  return runtime;
}

export async function openOpenCodeExecutionForWorkerRun(
  entry: OpenCodeWorkerRunEntry,
  input: OpenCodeExecutionRuntimeInput,
): Promise<OpenCodeExecutionRuntimeHandle> {
  const host = openCodeHostPort();
  host.workerContext.assertAgentWorkerContext(
    `OpenCodeWorkerRuntime.openExecution:${entry}`,
  );
  return host.connection.openExecutionRuntime(input);
}

export function openCodeProcessOwner(
  executionKind: 'agent' | 'pipeline' | undefined,
): OpenCodeProcessOwner {
  const context = openCodeHostPort().workerContext.currentAgentWorkerContext();
  if (context) return { kind: context.kind, id: context.runId };
  return {
    kind: executionKind === 'pipeline' ? 'pipeline' : 'discovery',
    id: randomUUID(),
  };
}

export const spawnOpenCodeProcessForWorkerRun: ProviderProcessSpawner = (
  request,
) => {
  const host = openCodeHostPort();
  const { owner } = request;
  if (owner.kind === 'turn' || owner.kind === 'subagent') {
    const context = host.workerContext.currentAgentWorkerContext();
    if (context?.kind !== owner.kind || context.runId !== owner.id)
      throw new OpenCodeProcessOutsideRunError(owner);
  }
  return host.workerContext.spawnProviderProcess(request);
};
