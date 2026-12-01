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
        // The provider answered with `error` instead of a code (consent
        // denied, a misconfigured client). The flow is still verified as the
        // caller's so the failure returns to where it started, naming the
        // server; the provider's string is mapped to a safe code, never
        // echoed. `error_description` is prose for the provider's own UI and
        // is not read.
        const providerError = params.get('error');
        if (!providerError || providerError.length > 256)
          throw new McpConnectionError('invalid_callback');
        // A provider that rejects the account chooser another account's
        // sign-in asked for gets the request once more without it (CAN-7198).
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
        // An empty code is not a response to exchange: refusing it here
        // keeps the single-use flow unclaimed instead of spending it on an
        // exchange that cannot succeed.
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
    // The sign-in tab reports back to the tab that started it and closes;
    // one it may not close (the same-tab fallback, a tab the user opened)
    // goes to `destination` with the same outcome params as before.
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
