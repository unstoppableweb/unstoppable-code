import { randomBytes } from 'node:crypto';
import type {
  McpAuthorizationOutcome,
  McpAuthorizationRequest,
  McpCredentialRef,
  McpUpstreamAuthorization,
} from '@canopy/core-runtime/node/mcp-auth';
import type { McpOAuthSubject } from '../mcp/oauth-credentials';
import type { PluginMcpOAuthRoute } from '../plugins/plugin-resolver';
import type { WorkerPipelineMcpRefusal } from '@canopy/protocol/canopy-core';

export const PIPELINE_OWNER_MCP_ROUTES_MAX = 64;
export const PIPELINE_OWNER_MCP_GRANTS_MAX = 256;

export interface PipelineOwnerMcpBroker {
  bind(subject: McpOAuthSubject): McpCredentialRef;
  release(credential: McpCredentialRef): void;
  authorize(request: McpAuthorizationRequest): Promise<McpAuthorizationOutcome>;
}

export interface PipelineOwnerMcpDeps {
  readonly broker: () => PipelineOwnerMcpBroker;
  readonly generation: () => number;
  readonly resolve: (request: {
    marketplaceId: string;
    pluginName: string;
    serverName: string;
    contentHash: string;
  }) => Promise<PluginMcpOAuthRoute | null>;
}

interface BoundRoute {
  readonly credential: McpCredentialRef;
  readonly upstreamUrl: string;
  readonly generation: number;
}

function mint(prefix: 'mcpr1_' | 'mcpg1_'): string {
  return `${prefix}${randomBytes(16).toString('base64url')}`;
}

export class PipelineOwnerMcpCredentials {
  private readonly routes = new Map<string, BoundRoute>();
  private readonly grants = new Map<string, McpUpstreamAuthorization>();
  private pending = 0;
  private closed = false;

  constructor(private readonly deps: PipelineOwnerMcpDeps) {}

  async bind(request: {
    marketplaceId: string;
    pluginName: string;
    serverName: string;
    contentHash: string;
  }): Promise<string | null> {
    if (this.routes.size + this.pending >= PIPELINE_OWNER_MCP_ROUTES_MAX)
      return null;
    const generation = this.deps.generation();
    this.pending += 1;
    let route: PluginMcpOAuthRoute | null;
    try {
      route = await this.deps.resolve(request);
    } finally {
      this.pending -= 1;
    }
    if (route === null || this.closed || generation !== this.deps.generation())
      return null;
    const broker = this.deps.broker();
    let credential: McpCredentialRef;
    try {
      credential = broker.bind(route.subject);
    } catch {
      return null;
    }
    const routeRef = mint('mcpr1_');
    this.routes.set(routeRef, {
      credential,
      upstreamUrl: route.upstreamUrl,
      generation,
    });
    return routeRef;
  }

  async authorize(
    routeRef: string,
    signal: AbortSignal,
  ): Promise<
    | { grantId: string; authorization: string }
    | { refused: WorkerPipelineMcpRefusal }
  > {
    if (this.closed) return { refused: 'no_credential' };
    const route = this.routes.get(routeRef);
    if (route === undefined || this.expired(routeRef, route))
      return { refused: 'stale_route' };
    const outcome = await this.deps.broker().authorize({
      credential: route.credential,
      purpose: 'mcp.upstream.forward',
      upstreamUrl: route.upstreamUrl,
      signal,
    });
    if (this.closed) return { refused: 'no_credential' };
    if (this.expired(routeRef, route)) return { refused: 'stale_route' };
    if (outcome.status !== 'authorized') return { refused: 'no_credential' };
    const headers: Record<string, string> = {};
    if (outcome.authorization.apply(headers) !== 'applied')
      return { refused: 'no_credential' };
    const authorization = headers.Authorization;
    if (authorization === undefined || authorization === '')
      return { refused: 'no_credential' };
    if (this.grants.size >= PIPELINE_OWNER_MCP_GRANTS_MAX) {
      const oldest = this.grants.keys().next();
      if (!oldest.done) this.grants.delete(oldest.value);
    }
    const grantId = mint('mcpg1_');
    this.grants.set(grantId, outcome.authorization);
    return { grantId, authorization };
  }

  private expired(routeRef: string, route: BoundRoute): boolean {
    if (route.generation === this.deps.generation()) return false;
    if (this.routes.get(routeRef) === route) {
      this.routes.delete(routeRef);
      this.deps.broker().release(route.credential);
    }
    return true;
  }

  async rejected(grantId: string): Promise<void> {
    const grant = this.grants.get(grantId);
    if (grant === undefined) return;
    this.grants.delete(grantId);
    await grant.rejected();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const broker = this.routes.size > 0 ? this.deps.broker() : null;
    for (const route of this.routes.values()) broker?.release(route.credential);
    this.routes.clear();
    this.grants.clear();
  }
}
