export type DomainCutoverFactory<T> = () => T | null;

const registry = new Map<string, DomainCutoverFactory<unknown>>();

export function registerDaemonDomainCutover<T>(
  domainId: string,
  factory: DomainCutoverFactory<T>,
): () => void {
  if (registry.has(domainId))
    throw new Error(`CAN-9913: daemon domain '${domainId}' already registered`);
  const stored: DomainCutoverFactory<unknown> = factory;
  registry.set(domainId, stored);
  return () => {
    if (registry.get(domainId) === stored) registry.delete(domainId);
  };
}

export function getDaemonDomainRoute<T>(domainId: string): T | null {
  const result = registry.get(domainId)?.();
  if (result == null) return null;
  return result as T;
}

export function requireDaemonDomainRoute<T>(domainId: string): T | null {
  if (!registry.has(domainId))
    throw new Error(
      `CAN-9913: daemon domain '${domainId}' not registered — ` +
        `ensure its cutover module is imported as a side effect`,
    );
  return getDaemonDomainRoute<T>(domainId);
}

export const DAEMON_DOMAIN_IDS = {
  operations: 'core.operations',
  cloudAccount: 'core.integration.cloudAccount',
  chat: 'core.chat',
  agents: 'core.agents',
  pipelines: 'core.pipelines',
  pipelineReads: 'core.pipelines.reads',
  catalog: 'core.catalog',
  workspaces: 'core.workspaces',
  codeGraph: 'code.graph',
  terminal: 'core.terminal',
  integrationCredential: 'core.integration.credential',
} as const;
