import { randomBytes } from 'node:crypto';
import {
  MCP_AUTHORIZATION_TTL_MS,
  McpAuthorizationUnavailableError,
  type McpAuthorizationOutcome,
  type McpAuthorizationRequest,
  type McpConnectionCredentials,
  type McpCredentialRef,
  type McpUpstreamAuthorization,
} from '@canopy/core-runtime/node/mcp-auth';

export interface OwnerMcpAuthorizeAnswer {
  readonly grantId: string | null;
  readonly authorization?: string;
  readonly refused?: string;
}

export interface OwnerMcpRequests {
  authorize(
    routeRef: string,
    signal: AbortSignal | undefined,
  ): Promise<OwnerMcpAuthorizeAnswer>;
  rejected(grantId: string): Promise<void>;
}

export type OwnerMcpRebind = (staleRef: string) => Promise<string | null>;

export interface OwnerMcpCredentials extends McpConnectionCredentials {
  register(routeRef: string, rebind: OwnerMcpRebind): McpCredentialRef;
}

interface RegisteredRoute {
  routeRef: string;
  readonly rebind: OwnerMcpRebind;
  rebinding?: Promise<string | null>;
}

export function createOwnerMcpCredentials(
  requests: OwnerMcpRequests,
): OwnerMcpCredentials {
  const routes = new Map<string, RegisteredRoute>();

  const rebound = async (
    credentialId: string,
    route: RegisteredRoute,
    staleRef: string,
  ): Promise<string | null> => {
    if (route.routeRef !== staleRef) return route.routeRef;
    route.rebinding ??= route
      .rebind(staleRef)
      .then((routeRef) => {
        if (routeRef !== null && routes.get(credentialId) === route)
          route.routeRef = routeRef;
        return routeRef;
      })
      .finally(() => {
        route.rebinding = undefined;
      });
    return route.rebinding;
  };

  return {
    register(routeRef, rebind): McpCredentialRef {
      const credentialId = `mcpc1_${randomBytes(16).toString('base64url')}`;
      routes.set(credentialId, { routeRef, rebind });
      return { credentialId };
    },
    release(credential): void {
      routes.delete(credential.credentialId);
    },
    async authorize(
      request: McpAuthorizationRequest,
    ): Promise<McpAuthorizationOutcome> {
      const credentialId = request.credential.credentialId;
      const route = routes.get(credentialId);
      if (route === undefined) return { status: 'none' };
      const ask = async (
        routeRef: string,
      ): Promise<OwnerMcpAuthorizeAnswer> => {
        try {
          return await requests.authorize(routeRef, request.signal);
        } catch {
          throw new McpAuthorizationUnavailableError();
        }
      };
      const firstRef = route.routeRef;
      let answer = await ask(firstRef);
      if (answer.grantId === null && answer.refused === 'stale_route') {
        let routeRef: string | null;
        try {
          routeRef = await rebound(credentialId, route, firstRef);
        } catch {
          throw new McpAuthorizationUnavailableError();
        }
        if (routeRef === null || !routes.has(credentialId))
          return { status: 'none' };
        answer = await ask(routeRef);
        if (answer.grantId === null && answer.refused === 'stale_route')
          throw new McpAuthorizationUnavailableError();
      }
      const header = answer.authorization;
      if (answer.grantId === null || header === undefined)
        return { status: 'none' };
      const grantId = answer.grantId;
      const issuedAt = Date.now();
      let applied = false;
      let spent = false;
      let invalidated: Promise<void> | undefined;
      const authorization: McpUpstreamAuthorization = {
        apply(headers): 'applied' | 'stale' {
          if (
            spent ||
            !routes.has(credentialId) ||
            Date.now() - issuedAt > MCP_AUTHORIZATION_TTL_MS
          ) {
            spent = true;
            return 'stale';
          }
          spent = true;
          applied = true;
          headers.Authorization = header;
          return 'applied';
        },
        rejected(): Promise<void> {
          if (!applied) return Promise.resolve();
          invalidated ??= requests.rejected(grantId).catch(() => undefined);
          return invalidated;
        },
      };
      return { status: 'authorized', authorization };
    },
  };
}
