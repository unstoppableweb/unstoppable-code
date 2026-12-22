import { AcpClientError } from '../acp/errors';

/**
 * True when an ACP failure is a TRANSIENT transport fault rather than
 * evidence that a session's saved context is gone.
 *
 * The distinction matters because a resume-only caller reports "its saved
 * context is no longer available" when this is false, and that sentence must
 * not be said about a 30-second network hiccup. Treating every `loadSession`
 * rejection as proof of context loss — including the ACP client's own
 * fixed-window RPC timeout — both misdiagnoses a retryable blip and hides its
 * real cause.
 *
 * Only the codes that describe the CONNECTION rather than the session qualify:
 *
 * - `timeout` — the client's own fixed 15s/30s window elapsed (`bounded()`).
 * - `closed` — the connection went away underneath the call.
 * - `busy` — the session is mid-attach/close, so this call was simply early.
 *
 * Everything else stays context loss, deliberately. In particular an
 * agent-side rejection of `session/load` does NOT surface as
 * `invalid-session` — that code is only the client's own check that a session
 * is attached to this connection — so an allowlist of "real context loss"
 * codes would wrongly reclassify the ordinary orphaned-profile case that this
 * whole path exists to handle. A non-ACP error is likewise left as context
 * loss, matching the behaviour this driver was extracted from.
 */
export function isTransientAcpFailure(error: unknown): boolean {
  if (!(error instanceof AcpClientError)) return false;
  return (
    error.code === 'timeout' || error.code === 'closed' || error.code === 'busy'
  );
}

/** The copy for an expired Cursor login, shared by chats and the picker. */
export const CURSOR_LOGIN_EXPIRED_MESSAGE =
  'Cursor login expired. Reconnect Cursor in Settings.';

/** JSON-RPC invalid params: how the pinned CLI refuses a stored login. */
const CURSOR_LOGIN_REFUSAL_RPC_CODE = -32602;

/**
 * True when the Cursor agent itself refused ACP `authenticate` (CAN-9418).
 * The pinned CLI answers a stored login it can't use by trying to open a
 * browser, which managed launches forbid, and rejects with `Invalid params`
 * and a login message. Only that signature qualifies: a timeout, a closed
 * connection or the SDK's own error for a malformed reply says nothing about
 * the sign-in, and must not revoke state every chat shares.
 */
export function isCursorLoginRefusal(error: unknown): boolean {
  return (
    error instanceof AcpClientError &&
    error.code === 'provider' &&
    error.method === 'authenticate' &&
    error.rpcCode === CURSOR_LOGIN_REFUSAL_RPC_CODE &&
    /\blog ?in\b/i.test(error.providerDetails ?? '')
  );
}
