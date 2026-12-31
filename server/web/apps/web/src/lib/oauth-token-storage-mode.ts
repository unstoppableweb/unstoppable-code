export type OAuthTokenStorageMode = 'legacy' | 'read-encrypted' | 'encrypted';

export function getOAuthTokenStorageMode(
  env: NodeJS.ProcessEnv = process.env,
): OAuthTokenStorageMode {
  const mode = env.OAUTH_TOKEN_STORAGE_MODE;
  if (mode === undefined || mode === '' || mode === 'legacy') return 'legacy';
  if (mode === 'read-encrypted' || mode === 'encrypted') return mode;
  throw new Error('OAUTH_TOKEN_STORAGE_MODE_INVALID');
}
