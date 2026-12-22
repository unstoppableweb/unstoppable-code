import { setTimeout as delay } from 'node:timers/promises';
import {
  claudeMcpServerSegment,
  resolveClaudeMcpToolName,
  unresolvedMcpToolReason,
} from '../approvals/tool-checks';

/** How long a check waits for Claude's live MCP server list. */
const LIVE_SERVER_LIST_TIMEOUT_MS = 10_000;

interface ClaudeMcpServerStatusReader {
  mcpServerStatus(): Promise<readonly { readonly name: string }[]>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The MCP servers one Claude session can call, which approvals resolve a
 * flattened `mcp__<server>__<tool>` name against (CAN-10319). It joins the
 * servers the app configured for the session with every server Claude
 * reports: each turn's `system/init` list and, for a name that needs it,
 * Claude's live status list. Claude's list covers what the app doesn't
 * configure, such as claude.ai connectors, plugin servers and a project's
 * `.mcp.json`.
 *
 * The set only grows. A server that left still counts, which can only make a
 * name ambiguous and keep it denied, never resolve it to another server.
 */
export class ClaudeSessionMcpServers {
  private readonly reported = new Set<string>();

  constructor(private readonly configured: () => Iterable<string>) {}

  /** Records the servers a root `system/init` message lists. */
  observeInit(event: Record<string, unknown>): void {
    const servers = event.mcp_servers;
    if (!Array.isArray(servers)) return;
    for (const server of servers)
      if (isRecord(server) && typeof server.name === 'string')
        this.reported.add(server.name);
  }

  /**
   * The server list to resolve `toolName` against. A name with one possible
   * split needs no list. Any other name also needs Claude's live list, so a
   * server that joined since the turn started counts; `undefined` when that
   * list can't be read in time or `signal` aborts first, which keeps the
   * call denied.
   */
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

/**
 * Server/tool identity for a call to a provider-gated MCP server, one the
 * managed delegation runner approves itself instead of leaving it to the
 * transport. The flattened `mcp__<server>__<tool>` name is resolved as
 * `approvalCheckForClaudeTool` resolves it, against every server the child
 * can call, so the gated server and tool it reaches are exactly the pair the
 * call runs on (CAN-10319). A name that may belong to a gated server but
 * doesn't resolve to one exact pair is denied with the reason; it never falls
 * back to the transport-gated allow. A name that can't belong to a gated
 * server returns `undefined` and keeps the transport-gated allow.
 */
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
    // Two gated servers whose names Claude flattens alike.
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
