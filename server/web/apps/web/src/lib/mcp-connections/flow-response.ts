import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { mcpConnectionCompletionResponse } from './completion-page';
import type { McpConnectionCompletion } from './completion-message';
import type { SessionUserRefusal } from '@/lib/session-user';
import { mcpConnectErrorMessage } from '@canopy/ui-shared/lib';
import { McpConnectionError, refusePendingFlow, safeReturnTo } from './service';

export function clearMcpConnectionOutcome(destination: URL): void {
  for (const name of ['mcp_connected', 'mcp_error', 'mcp_error_server'])
    destination.searchParams.delete(name);
}

export function mcpConnectionFailureResponse(
  error: unknown,
  origin: URL,
): Response {
  const failure = error instanceof McpConnectionError ? error : null;
  const code = failure?.code ?? 'callback_failed';
  let destination = new URL('/portal/plugins', origin);
  let serverName: string | undefined;
  if (failure?.flow) {
    destination = new URL(safeReturnTo(failure.flow.returnTo), origin);
    clearMcpConnectionOutcome(destination);
    destination.searchParams.set('mcp_error_server', failure.flow.serverKey);
    serverName = failure.flow.displayName;
  }
  destination.searchParams.set('mcp_error', code);
  const unknownFlow = code === 'invalid_state' && failure?.flow === undefined;
  const attemptId = failure?.flow?.attemptId;
  const completion: McpConnectionCompletion = {
    outcome: 'error',
    server: failure?.flow?.serverKey ?? null,
    code,
    ...(attemptId === undefined ? {} : { attemptId }),
  };
  return mcpConnectionCompletionResponse({
    next: destination.toString(),
    completion,
    ...(unknownFlow
      ? { broadcast: false, detail: mcpConnectErrorMessage(code) }
      : {}),
    ...(serverName === undefined ? {} : { serverName }),
  });
}

export type McpConnectionSessionRefusal =
  | Exclude<SessionUserRefusal, 'signed_out'>
  | 'account_mismatch';

const REFUSAL_CODES: Readonly<Record<McpConnectionSessionRefusal, string>> = {
  inactive: 'account_inactive',
  two_factor: 'two_factor_required',
  account_mismatch: 'account_mismatch',
};

export async function mcpConnectionRefusedSessionResponse({
  request,
  origin,
  reason,
}: {
  request: URL;
  origin: URL;
  reason: McpConnectionSessionRefusal;
}): Promise<Response> {
  const code = REFUSAL_CODES[reason];
  const state = request.searchParams.get('state');
  const recorded =
    reason === 'account_mismatch' ? code : 'browser_account_refused';
  const refused =
    state && state.length <= 256
      ? await refusePendingFlow({ state, code: recorded })
      : null;
  const destination = new URL('/portal/plugins', origin);
  destination.searchParams.set('mcp_error', code);
  if (refused)
    destination.searchParams.set('mcp_error_server', refused.serverKey);
  return mcpConnectionCompletionResponse({
    next: destination.toString(),
    completion: {
      outcome: 'error',
      server: refused?.serverKey ?? null,
      code: recorded,
      ...(refused?.attemptId === undefined
        ? {}
        : { attemptId: refused.attemptId }),
    },
    broadcast: refused?.attemptId !== undefined,
    detail: mcpConnectErrorMessage(code),
  });
}

export function mcpConnectionSignInRedirect(
  request: URL,
  origin: URL,
): Response {
  const destination = new URL('/login', origin);
  destination.searchParams.set(
    CALLBACK_URL_PARAM,
    `${request.pathname}${request.search}`,
  );
  return mcpConnectionRedirect(destination);
}

export function mcpConnectionRedirect(destination: URL | string): Response {
  return new Response(null, {
    status: 302,
    headers: {
      Location: destination.toString(),
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
    },
  });
}
