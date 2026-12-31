import { setTimeout as delay } from 'node:timers/promises';
import {
  claudeMcpServerSegment,
  resolveClaudeMcpToolName,
  unresolvedMcpToolReason,
} from '../approvals/tool-checks';

const LIVE_SERVER_LIST_TIMEOUT_MS = 10_000;

interface ClaudeMcpServerStatusReader {
  mcpServerStatus(): Promise<readonly { readonly name: string }[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export class ClaudeSessionMcpServers {
  private readonly reported = new Set<string>();

  constructor(private readonly configured: () => Iterable<string>) {}

  observeInit(event: Record<string, unknown>): void {
    const servers = event.mcp_servers;
    if (!Array.isArray(servers)) return;
    for (const server of servers)
      if (isRecord(server) && typeof server.name === 'string')
        this.reported.add(server.name);
  }

  async forTool(
    toolName: string,
    live: ClaudeMcpServerStatusReader | null | undefined,
    signal?: AbortSignal,
  ): Promise<readonly string[] | undefined> {
    const known = [...this.configured(), ...this.reported];
    if (resolveClaudeMcpToolName(toolName, undefined)?.kind !== 'unknown')
      return known;
    if (!live || signal?.aborted) return undefined;
    const timeout = new AbortController();
    const stop = (): void => timeout.abort();
    signal?.addEventListener('abort', stop, { once: true });
    try {
      const statuses = await Promise.race([
        live.mcpServerStatus(),
        delay(LIVE_SERVER_LIST_TIMEOUT_MS, undefined, {
          signal: timeout.signal,
        }).catch(() => undefined),
      ]);
      if (!statuses) return undefined;
      for (const { name } of statuses) this.reported.add(name);
      return [...known, ...statuses.map(({ name }) => name)];
    } catch {
      return undefined;
    } finally {
      signal?.removeEventListener('abort', stop);
      timeout.abort();
    }
  }
}

export function gatedClaudeMcpTarget(
  name: string,
  gatedServers: readonly string[],
  registeredServers: readonly string[] | undefined,
): { server: string; tool: string } | { denied: string } | undefined {
  if (!gatedServers.length) return undefined;
  const identity = resolveClaudeMcpToolName(name, registeredServers);
  if (!identity) return undefined;
  const gatedBySegment = new Map<string, string[]>();
  for (const server of gatedServers) {
    const segment = claudeMcpServerSegment(server);
    gatedBySegment.set(segment, [
      ...(gatedBySegment.get(segment) ?? []),
      server,
    ]);
  }
  if (identity.kind === 'resolved') {
    const gated = gatedBySegment.get(identity.server);
    if (!gated) return undefined;
    const [server, ...others] = gated;
    if (server && !others.length) return { server, tool: identity.tool };
    return {
      denied: unresolvedMcpToolReason(name, {
        kind: 'collision',
        split: identity,
        servers: gated,
      }),
    };
  }
  const splits =
    identity.kind === 'ambiguous'
      ? identity.candidates
      : identity.kind === 'collision'
        ? [identity.split]
        : identity.splits;
  return splits.some(({ server }) => gatedBySegment.has(server))
    ? { denied: unresolvedMcpToolReason(name, identity) }
    : undefined;
}
