import {
  createCloudAccountAuthorizationPort,
  type CloudAccountAuthority,
  type CloudAccountAuthorizationPort,
} from '@canopy/core-runtime/node/cloud-account/daemon';
import type { McpAccountProbeSend } from '@canopy/core-runtime/node/catalog/mcp-servers';

export const ACCOUNT_MCP_PROXY_PATH = '/api/v1/mcp-proxy/';

export interface AccountMcpProxyBinding {
  readonly credentialGeneration: number;
  readonly accountId: string | null;
  readonly observeReauth?: (required: boolean) => Promise<void>;
}

const REAUTH_ANSWER_MAX_BYTES = 64 * 1024;

async function answersReauth(response: Response): Promise<boolean> {
  try {
    const reader = response.clone().body?.getReader();
    if (!reader) return false;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > REAUTH_ANSWER_MAX_BYTES) {
        void reader.cancel().catch(() => undefined);
        return false;
      }
      chunks.push(value);
    }
    const body: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return (
      typeof body === 'object' &&
      body !== null &&
      'error' in body &&
      body.error === 'mcp_reauth_required'
    );
  } catch {
    return false;
  }
}

export interface AccountMcpProxyTransport {
  sender(
    routeUrl: string,
    binding: AccountMcpProxyBinding,
  ): McpAccountProbeSend;
}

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
        init.signal.throwIfAborted();
        const lease = await port.lease(
          binding.credentialGeneration,
          (read) =>
            read.kind === 'ok' &&
            (binding.accountId === null ||
              read.accountId === binding.accountId),
        );
        const headers = new Headers(init.headers);
        headers.delete('authorization');
        try {
          init.signal.throwIfAborted();
          lease.apply(headers);
          const response = await send(url, {
            method: init.method,
            headers,
            ...(init.body !== undefined ? { body: init.body } : {}),
            redirect: 'error',
            signal: init.signal,
          });
          if (response.ok) await binding.observeReauth?.(false);
          else if (response.status === 401 && (await answersReauth(response)))
            await binding.observeReauth?.(true);
          return response;
        } finally {
          lease.release();
        }
      };
    },
  };
}
