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

/**
 * The account MCP sign-in page (`ACCOUNT_MCP_SIGN_IN_PATH`): the desktop
 * opens it through its auth link, so the browser is signed in as the
 * desktop's account before the provider's page, and the callback after it,
 * ever see it. Only the flow's owner is sent on to the provider; a signed-out
 * browser signs in first and comes back here.
 */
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
      // Another account's browser ends the flow, so its starter stops waiting.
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
