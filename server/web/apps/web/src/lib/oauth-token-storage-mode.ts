/** Token migration is an explicit deployment operation, independent of Cloud Git. */
export type OAuthTokenStorageMode = 'legacy' | 'read-encrypted' | 'encrypted';

/**
 * Unconfigured deployments retain pre-migration auth behavior. Reject an
 * explicit typo: silently falling back after ciphertext exists would make
 * credentials unreadable. Never include configuration values in the error.
 */
export function getOAuthTokenStorageMode(
  env: NodeJS.ProcessEnv = process.env,
): OAuthTokenStorageMode {
  const mode = env.OAUTH_TOKEN_STORAGE_MODE;
  if (mode === undefined || mode === '' || mode === 'legacy') return 'legacy';
  if (mode === 'read-encrypted' || mode === 'encrypted') return mode;
  throw new Error('OAUTH_TOKEN_STORAGE_MODE_INVALID');
}
