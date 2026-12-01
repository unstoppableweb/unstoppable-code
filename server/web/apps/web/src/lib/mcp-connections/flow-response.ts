import { CALLBACK_URL_PARAM } from '@/lib/callback-url';
import { mcpConnectionCompletionResponse } from './completion-page';
import type { McpConnectionCompletion } from './completion-message';
import type { SessionUserRefusal } from '@/lib/session-user';
import { mcpConnectErrorMessage } from '@canopy/ui-shared/lib';
import { McpConnectionError, refusePendingFlow, safeReturnTo } from './service';

/** Drop the outcome of any earlier sign-in the return target still carries. */
export function clearMcpConnectionOutcome(destination: URL): void {
  for (const name of ['mcp_connected', 'mcp_error', 'mcp_error_server'])
    destination.searchParams.delete(name);
}

/**
 * The sign-in tab's answer to a failed sign-in step (the sign-in page or the
 * callback). A failure inside a verified flow returns to where the flow
 * started, naming the server, so the surface that started it can show the
 * code; any other failure goes to the Marketplace plugins page.
 */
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
  // A retry can replace the old flow. Its invalid state belongs to the
  // callback tab, where it cannot be mistaken for the new attempt's failure.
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

/** Why a signed-in browser can't run a sign-in step. */
export type McpConnectionSessionRefusal =
  | Exclude<SessionUserRefusal, 'signed_out'>
  | 'account_mismatch';

const REFUSAL_CODES: Readonly<Record<McpConnectionSessionRefusal, string>> = {
  inactive: 'account_inactive',
  two_factor: 'two_factor_required',
  account_mismatch: 'account_mismatch',
};

/**
 * The sign-in tab's answer when its browser is signed in to an account that
 * can't run a sign-in step (the sign-in page or the callback): one that isn't
 * active, that still owes two-factor verification, or that didn't start the
 * flow. It ends the flow its `state` names, so the surface waiting on it
 * reports the failure at once, and shows the usual failure page rather than
 * the session check's JSON. The page reports to the starting tab by its
 * attempt and server only, never by where the flow returns to or the
 * connection's name, since this browser isn't the flow's owner. A refusal with no attempt to name (one that
 * ended no flow, or a desktop's flow) is shown without being posted, so it
 * can't fail another tab's sign-in.
 */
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
  // The flow's owner reads what is recorded, so it learns only that this
  // browser's account couldn't continue (or was another account), never
  // whether that account is inactive or owes two-factor verification; the
  // specific reason stays on this browser's page.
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
    // What reaches other tabs matches what the owner's connection records;
    // only this page's own URL carries the specific reason.
    completion: {
      outcome: 'error',
      server: refused?.serverKey ?? null,
      code: recorded,
      ...(refused?.attemptId === undefined
        ? {}
        : { attemptId: refused.attemptId }),
    },
    // Only the tab that started the flow hears it; a desktop's flow carries
    // no attempt and learns of the failure from the connection it polls.
    broadcast: refused?.attemptId !== undefined,
    // This browser's person learns why here, on a page that stays open: the
    // page it would go back to may itself turn this session away.
    detail: mcpConnectErrorMessage(code),
  });
}

/** A signed-out sign-in step goes through `/login` and resumes where it was. */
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
