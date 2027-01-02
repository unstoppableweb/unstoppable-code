import { isEgressGuardedBuild } from './profile';

const mcpHosts = new Set<string>();

export function noteMcpEgressHost(url: string | URL): void {
  if (!isEgressGuardedBuild()) return;
  try {
    mcpHosts.add(
      typeof url === 'string' ? new URL(url).hostname : url.hostname,
    );
  } catch {}
}

export function getNotedMcpEgressHosts(): ReadonlySet<string> {
  return mcpHosts;
}
