import { getCurrentSessionUser } from '@/lib/session-user';
import { publicRoute } from '@/lib/observability/api-route';
import { getRequestOrigin } from '@/lib/request-origin';
import {
  completeCallback,
  failCallback,
  McpConnectionError,
  retryWithoutAccountChooser,
  safeReturnTo,
  type CompleteCallbackResult,
} from '@/lib/mcp-connections/service';
import { mcpConnectionCompletionResponse } from '@/lib/mcp-connections/completion-page';
import {
  clearMcpConnectionOutcome,
  mcpConnectionFailureResponse,
  mcpConnectionRedirect,
  mcpConnectionRefusedSessionResponse,
  mcpConnectionSignInRedirect,
} from '@/lib/mcp-connections/flow-response';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const GET = publicRoute(
  'api/mcp-connections/callback',
  async (request: Request): Promise<Response> => {
    const callbackUrl = new URL(request.url);
    const params = callbackUrl.searchParams;
    const origin = await getRequestOrigin();
    const auth = await getCurrentSessionUser(request);
    if (!auth.ok) {
      if (auth.reason === 'inactive' || auth.reason === 'two_factor')
        return mcpConnectionRefusedSessionResponse({
          request: callbackUrl,
          origin,
          reason: auth.reason,
        });
      if (auth.response.status !== 401) return auth.response;
      return mcpConnectionSignInRedirect(callbackUrl, origin);
    }
    let result: CompleteCallbackResult;
    try {
      const state = params.get('state');
      if (!state || state.length > 256)
        throw new McpConnectionError('invalid_callback');
      const code = params.get('code');
      if (code === null) {
        const providerError = params.get('error');
        if (!providerError || providerError.length > 256)
          throw new McpConnectionError('invalid_callback');
        const retry = await retryWithoutAccountChooser({
          user: auth.user,
          state,
          error: providerError,
        });
        if (retry) return mcpConnectionRedirect(retry);
        result = await failCallback({
          user: auth.user,
          state,
          error: providerError,
        });
      } else {
        if (!code || code.length > 16384)
          throw new McpConnectionError('invalid_callback');
        const iss = params.get('iss') ?? undefined;
        const issuerKey =
          /^\/api\/mcp-connections\/callback\/([A-Za-z0-9_-]+)\/?$/.exec(
            callbackUrl.pathname,
          )?.[1];
        result = await completeCallback({
          user: auth.user,
          code,
          state,
          iss,
          issuerKey,
        });
      }
    } catch (error) {
      return mcpConnectionFailureResponse(error, origin);
    }
    const destination = new URL(safeReturnTo(result.returnTo), origin);
    clearMcpConnectionOutcome(destination);
    destination.searchParams.set('mcp_connected', result.serverKey);
    return mcpConnectionCompletionResponse({
      next: destination.toString(),
      completion: {
        outcome: 'connected',
        server: result.serverKey,
        ...(result.attemptId === undefined
          ? {}
          : { attemptId: result.attemptId }),
      },
      ...(result.displayName === undefined
        ? {}
        : { serverName: result.displayName }),
    });
  },
);
