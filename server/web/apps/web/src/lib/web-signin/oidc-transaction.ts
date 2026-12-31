export const OIDC_TRANSACTION_NONCE_FIELD = 'idTokenNonce';

export async function expectedOidcTransactionNonce(): Promise<string> {
  const { getOAuthState } = await import('better-auth/api');
  const state: unknown = await getOAuthState();
  if (typeof state !== 'object' || state === null) {
    throw new Error('OIDC transaction state is unavailable');
  }
  const nonce = Reflect.get(state, OIDC_TRANSACTION_NONCE_FIELD);
  if (typeof nonce !== 'string' || !/^[A-Za-z0-9_-]{32}$/.test(nonce)) {
    throw new Error('OIDC transaction nonce is unavailable');
  }
  return nonce;
}
