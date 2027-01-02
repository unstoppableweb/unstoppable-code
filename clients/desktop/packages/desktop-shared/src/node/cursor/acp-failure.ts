import { AcpClientError } from '../acp/errors';

export function isTransientAcpFailure(error: unknown): boolean {
  if (!(error instanceof AcpClientError)) return false;
  return (
    error.code === 'timeout' || error.code === 'closed' || error.code === 'busy'
  );
}

export const CURSOR_LOGIN_EXPIRED_MESSAGE =
  'Cursor login expired. Reconnect Cursor in Settings.';

const CURSOR_LOGIN_REFUSAL_RPC_CODE = -32602;

export function isCursorLoginRefusal(error: unknown): boolean {
  return (
    error instanceof AcpClientError &&
    error.code === 'provider' &&
    error.method === 'authenticate' &&
    error.rpcCode === CURSOR_LOGIN_REFUSAL_RPC_CODE &&
    /\blog ?in\b/i.test(error.providerDetails ?? '')
  );
}
