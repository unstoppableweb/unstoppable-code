import {
  createCloudAccountAuthorizationPort,
  type CloudAccountAuthority,
  type CloudAccountAuthorizationPort,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { McpAccountProbeSend } from '@canopy/core-runtime/node/catalog/mcp-servers';

/** The Cloud's MCP proxy routes, `/api/v1/mcp-proxy/<routeId>[/…]`. */
export const ACCOUNT_MCP_PROXY_PATH = '/api/v1/mcp-proxy/';

/** The account and credential generation a probe resolved its route under. */
export interface AccountMcpProxyBinding {
  readonly credentialGeneration: number;
  /** The account the caller expects; null accepts the custody account. */
  readonly accountId: string | null;
}

export interface AccountMcpProxyTransport {
  /** A sender for one resolved proxy route, bound to `binding`. */
  sender(
    routeUrl: string,
    binding: AccountMcpProxyBinding,
  ): McpAccountProbeSend;
}

/**
 * The daemon's credentialed transport to its own Cloud MCP proxy
 * (CAN-10372). Each request leases the custody credential for one header and
 * releases it in `finally`; the lease refuses another account or a replaced
 * credential. Redirects are refused, and only the resolved route's own path
 * is sent to.
 *
 * Unlike the `requests` port, a 401 here never records a credential
 * rejection, so it never signs the daemon out (Mike's D-custody ruling,
 * q-20 1a, an exception to CAN-6997's rule). The proxy passes a third-party
 * upstream's own 401 body back, so no 401 here proves the key was refused;
 * the account refresh still catches a revoked key.
 */
export function createAccountMcpProxyTransport(options: {
  readonly authority: CloudAccountAuthority;
  readonly fetch?: (
    input: string | URL | Request,
    init?: RequestInit,
  ) => Promise<Response>;
}): AccountMcpProxyTransport {
  const send = options.fetch ?? fetch;
  let port: CloudAccountAuthorizationPort | undefined;
  return {
    sender: (routeUrl, binding) => {
      const route = new URL(routeUrl);
      return async (url, init) => {
        if (
          url.origin !== route.origin ||
          (url.pathname !== route.pathname &&
            !url.pathname.startsWith(`${route.pathname}/`)) ||
          url.username !== '' ||
          url.password !== ''
        )
          throw new Error('MCP request left its account proxy route.');
        port ??= createCloudAccountAuthorizationPort(options.authority);
        // The lease takes no signal: a cancelled probe never leases.
        init.signal.throwIfAborted();
        const lease = await port.lease(
          binding.credentialGeneration,
          (read) =>
            read.kind === 'ok' &&
            (binding.accountId === null ||
              read.accountId === binding.accountId),
        );
        const headers = new Headers(init.headers);
        // Only the lease presents a credential.
        headers.delete('authorization');
        try {
          // Cancelled while the lease read custody: nothing is sent.
          init.signal.throwIfAborted();
          lease.apply(headers);
          return await send(url, {
            method: init.method,
            headers,
            ...(init.body !== undefined ? { body: init.body } : {}),
            redirect: 'error',
            signal: init.signal,
          });
        } finally {
          lease.release();
        }
      };
    },
  };
}
