import { getCurrentSessionUser } from '@/lib/session-user';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  McpConnectionError,
  pendingAuthorizationUrl,
} from '@/lib/mcp-connections/service';
import {
  mcpConnectionFailureResponse,
  mcpConnectionRedirect,
  mcpConnectionRefusedSessionResponse,
  mcpConnectionSignInRedirect,
} from '@/lib/mcp-connections/flow-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const GET = publicRoute(
  'api/mcp-connections/authorize',
  async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const origin = await getRequestOrigin();
    const auth = await getCurrentSessionUser(request, {
      disableCookieCache: true,
    });
    if (!auth.ok) {
      if (auth.reason === 'inactive' || auth.reason === 'two_factor')
        return mcpConnectionRefusedSessionResponse({
          request: url,
          origin,
          reason: auth.reason,
        });
      if (auth.response.status !== 401) return auth.response;
      return mcpConnectionSignInRedirect(url, origin);
    }
    try {
      const state = url.searchParams.get('state');
      if (!state || state.length > 256)
        throw new McpConnectionError('invalid_callback');
      return mcpConnectionRedirect(
        await pendingAuthorizationUrl({ user: auth.user, state }),
      );
    } catch (error) {
      if (
        error instanceof McpConnectionError &&
        error.code === 'account_mismatch'
      )
        return mcpConnectionRefusedSessionResponse({
          request: url,
          origin,
          reason: 'account_mismatch',
        });
      return mcpConnectionFailureResponse(error, origin);
    }
  },
);
